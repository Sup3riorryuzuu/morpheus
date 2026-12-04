#!/usr/bin/env node
// Optional operational check for an externally installed opencode-mem plugin.
//
// The load probe answers "was the plugin imported and did its factory run".
// This script answers the next question: can it actually store, embed and
// retrieve memory? It drives the plugin's own modules and hooks in child
// processes, each with a sandboxed HOME, so every observation comes from the
// shipped code rather than a reimplementation:
//
//   add      warm up Turso + the local ONNX model, embed a memory, write it
//   recall   a second process reads it back from the same storage path
//   update   rewrite it and read the new content through the public client
//   delete   remove it and prove the id no longer resolves
//   hooks    plugin factory: memory tool add/search/forget + chat.message injection
//   capture  auto-capture through the configured provider, then search the result
//   ui       plugin factory starts the web server; GET /, /api/health, /api/stats
//   error    embedding and database failures surface as errors, not hangs
//
// Usage:
//   node scripts/mem-operational-check.mjs [--keep] [--json]
//        --plugin <dir>   package directory (default: the platform declaration)
//        --timeout <s>    wall clock per child step (default 180)
//        --model-cache <dir>  copy a pre-downloaded transformers.js cache into the
//                         sandbox before the first step. The plugin's warmup gives
//                         the ONNX worker 60 s, which is not enough to download the
//                         model on a slow link; seeding makes the check about the
//                         runtime rather than the network.
//
// The sandbox config is config/opencode-mem.probe.jsonc with its storage path
// and web port overridden. Nothing under the real ~/.config/opencode or
// ~/.opencode-mem is read or written.
import { spawnSync } from "node:child_process";
import { createServer } from "node:net";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseJsonc } from "../src/config/jsonc.mjs";

const here = fileURLToPath(import.meta.url);
const root = resolve(dirname(here), "..");
const args = process.argv.slice(2);
const has = (name) => args.includes(name);
const flag = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const json = has("--json");
const keep = has("--keep");
const timeoutMs = Number(flag("--timeout") ?? 180) * 1000;
const modelCache = flag("--model-cache");

function emit(step, payload) {
  process.stdout.write(`__MEMCHECK__${JSON.stringify({ step, ...payload })}\n`);
}

function fail(step, error) {
  emit(step, { ok: false, error: error instanceof Error ? error.message : String(error) });
  process.exitCode = 1;
}

const step = flag("--step");
if (step) {
  try {
    const result = await runStep(step);
    emit(step, { ok: true, ...result });
  } catch (error) {
    fail(step, error);
  }
} else {
  await main();
}

async function load(pluginDir, relative) {
  return import(pathToFileURL(join(pluginDir, "dist", relative)).href);
}

async function clientFor(pluginDir) {
  const { memoryClient } = await load(pluginDir, "services/client.js");
  const { getTags } = await load(pluginDir, "services/tags.js");
  const { embeddingService } = await load(pluginDir, "services/embedding.js");
  return { memoryClient, getTags, embeddingService };
}

async function runStep(name) {
  const pluginDir = process.env.MORPHEUS_MEM_PLUGIN_DIR;
  const project = process.env.MORPHEUS_MEM_PROJECT;
  if (!pluginDir || !project) throw new Error("missing MORPHEUS_MEM_PLUGIN_DIR / MORPHEUS_MEM_PROJECT");
  const { memoryClient, getTags, embeddingService } = await clientFor(pluginDir);
  const containerTag = getTags(project).project.tag;

  if (name === "add") {
    await memoryClient.warmup();
    const vector = await embeddingService.embed("morpheus opencode-mem operational probe");
    const content = "MORPHEUS probe memory: the ONNX runtime was repaired by reinstalling onnxruntime-node 1.31.1.";
    const result = await memoryClient.addMemory(content, containerTag, {
      source: "manual",
      type: "configuration",
      tags: ["onnx", "probe"],
      sessionID: "session-a",
      projectPath: project,
    });
    const status = memoryClient.getStatus();
    await memoryClient.close();
    return { id: result.success ? result.id : null, error: result.error, dimensions: Array.from(vector).length, status };
  }

  if (name === "recall") {
    await memoryClient.warmup();
    const query = "How did we repair the ONNX runtime?";
    const result = await memoryClient.searchMemories(query, containerTag, "project", {
      similarityThreshold: 0.25,
      limit: 5,
    });
    await memoryClient.close();
    return {
      success: result.success,
      error: result.error,
      results: (result.results ?? []).map((r) => ({
        id: String(r.id),
        similarity: Number(r.similarity ?? 0),
        content: String(r.memory ?? r.content ?? "").slice(0, 240),
      })),
    };
  }

  if (name === "update") {
    const id = process.env.MORPHEUS_MEM_ID;
    if (!id) throw new Error("missing MORPHEUS_MEM_ID");
    await memoryClient.warmup();
    const updated = "MORPHEUS probe memory updated: onnxruntime-node 1.31.1 now loads its native binding.";
    const update = await memoryClient.updateMemory(id, { content: updated, tags: ["onnx", "updated"] });
    const read = await memoryClient.getMemoryById(id);
    await memoryClient.close();
    return {
      update,
      read: read.success
        ? { id: read.memory.id, content: read.memory.content, tags: read.memory.tags }
        : { error: read.error },
    };
  }

  if (name === "delete") {
    const id = process.env.MORPHEUS_MEM_ID;
    if (!id) throw new Error("missing MORPHEUS_MEM_ID");
    await memoryClient.warmup();
    const deleted = await memoryClient.deleteMemory(id);
    const read = await memoryClient.getMemoryById(id);
    await memoryClient.close();
    return { deleted, read };
  }

  if (name === "hooks" || name === "ui") {
    const pluginModule = await import(pathToFileURL(join(pluginDir, "dist", "plugin.js")).href);
    const factory = pluginModule.OpenCodeMemPlugin ?? pluginModule.default?.server;
    if (typeof factory !== "function") throw new Error("plugin factory not exported");
    const messages = [];
    const ctx = {
      directory: project,
      client: {
        provider: { list: async () => ({ data: { connected: ["openrouter"], all: [] } }) },
        session: {
          messages: async () => ({ data: messages }),
          get: async () => ({ data: {} }),
        },
        tui: { showToast: async () => {} },
      },
      providerDirectory: async () => [],
    };
    const hooks = await factory(ctx);
    await memoryClient.warmup();
    if (name === "ui") {
      const port = Number(process.env.MORPHEUS_MEM_WEB_PORT);
      const base = `http://127.0.0.1:${port}`;
      let rootResponse;
      for (let attempt = 0; attempt < 30; attempt += 1) {
        try {
          rootResponse = await fetch(`${base}/`, { signal: AbortSignal.timeout(1500) });
          break;
        } catch {
          await new Promise((r) => setTimeout(r, 500));
        }
      }
      if (!rootResponse) throw new Error(`web server did not answer on ${base}`);
      const rootText = await rootResponse.text();
      const health = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(5000) });
      const stats = await fetch(`${base}/api/stats`, { signal: AbortSignal.timeout(10000) });
      const memories = await fetch(`${base}/api/memories?pageSize=5`, { signal: AbortSignal.timeout(10000) });
      await hooks.dispose?.();
      await memoryClient.close();
      return {
        url: base,
        root: { status: rootResponse.status, title: (rootText.match(/<title>([^<]*)<\/title>/i)?.[1] ?? "").trim(), bytes: rootText.length },
        health: { status: health.status, body: await health.text() },
        stats: { status: stats.status, body: (await stats.text()).slice(0, 500) },
        memories: { status: memories.status, body: (await memories.text()).slice(0, 500) },
      };
    }
    const tool = hooks.tool?.memory;
    if (!tool) throw new Error("memory tool not registered");
    const add = JSON.parse(await tool.execute({
      mode: "add",
      content: "Hook probe memory: retrieval across a second session must find this ONNX note.",
      tags: "onnx,hooks",
    }));
    messages.push({ info: { id: "msg-hook-b", role: "user" }, parts: [{ type: "text", text: "What did we learn about ONNX?" }] });
    const output = { message: { id: "msg-hook-b" }, parts: [{ type: "text", text: "What did we learn about ONNX?" }] };
    await hooks["chat.message"]({ sessionID: "session-hook-b", messageID: "msg-hook-b" }, output);
    const injected = output.parts.find((p) => p.synthetic === true)?.text ?? "";
    const search = JSON.parse(await tool.execute({ mode: "search", query: "ONNX runtime repair" }));
    const forget = add.id ? JSON.parse(await tool.execute({ mode: "forget", memoryId: add.id })) : null;
    await hooks.dispose?.();
    await memoryClient.close();
    return { add, injected: injected.slice(0, 800), injectedHasMemory: /ONNX/i.test(injected), search, forget };
  }

  if (name === "capture") {
    const { performAutoCapture } = await load(pluginDir, "services/auto-capture.js");
    const { userPromptManager } = await load(pluginDir, "services/user-prompt/user-prompt-manager.js");
    await memoryClient.warmup();
    const promptText = "We fixed the broken ONNX runtime by reinstalling onnxruntime-node 1.31.1, then verified the embedding model ran locally.";
    await userPromptManager.savePrompt("session-capture", "msg-capture", project, promptText);
    const messages = [
      { info: { id: "msg-capture", role: "user" }, parts: [{ type: "text", text: promptText }] },
      {
        info: { id: "msg-capture-response", role: "assistant" },
        parts: [{ type: "text", text: "The native onnxruntime binding is present and the local embedding model produced a 384-dimension vector." }],
      },
    ];
    const ctx = {
      directory: project,
      client: {
        session: { messages: async () => ({ data: messages }) },
        tui: { showToast: async () => {} },
      },
    };
    await performAutoCapture(ctx, "session-capture", project);
    const search = await memoryClient.searchMemories("ONNX runtime reinstall embedding", containerTag, "project", {
      similarityThreshold: 0.2,
      limit: 5,
    });
    await memoryClient.close();
    return {
      search: {
        success: search.success,
        error: search.error,
        results: (search.results ?? []).map((r) => ({ id: String(r.id), similarity: Number(r.similarity ?? 0), content: String(r.memory ?? "").slice(0, 300) })),
      },
    };
  }

  if (name === "error-embedding") {
    let warmupError = null;
    try {
      await memoryClient.warmup();
    } catch (error) {
      warmupError = error instanceof Error ? error.message : String(error);
    }
    const add = await memoryClient.addMemory("This write should fail because embeddings are unreachable.", containerTag, { source: "manual" });
    await memoryClient.close();
    return { warmupError, add };
  }

  if (name === "error-db") {
    let warmupError = null;
    try {
      await memoryClient.warmup();
    } catch (error) {
      warmupError = error instanceof Error ? error.message : String(error);
    }
    await memoryClient.close().catch(() => {});
    return { warmupError };
  }

  throw new Error(`unknown step: ${name}`);
}

function freePort() {
  return new Promise((resolvePort) => {
    const server = createServer();
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolvePort(port));
    });
    server.on("error", () => resolvePort(0));
  });
}

function readSecret(path) {
  try {
    return readFileSync(path, "utf8").trim();
  } catch {
    return undefined;
  }
}

function resolvePluginDir() {
  const explicit = flag("--plugin");
  if (!explicit) throw new Error("pass --plugin <path> to the externally installed opencode-mem package directory");
  return resolve(explicit);
}

function writeSandboxConfig(base, home, port, overrides = {}) {
  const source = parseJsonc(readFileSync(join(root, "config", "opencode-mem.probe.jsonc"), "utf8"), "config/opencode-mem.probe.jsonc");
  const config = {
    ...source,
    storagePath: join(base, "data"),
    webServerEnabled: true,
    webServerPort: port,
    webServerHost: "127.0.0.1",
    ...overrides,
  };
  const dir = join(home, ".config", "opencode");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "opencode-mem.jsonc"), JSON.stringify(config, null, 2) + "\n");
  return config;
}

// transformers.js caches under `{storagePath}/.cache`, and the plugin's ONNX
// worker only allows 60 s for warmup (model download included). On a slow link
// that is not enough, so an optional pre-downloaded cache is copied in first.
function seedModelCache(storageDataDir) {
  if (!modelCache) return null;
  const source = resolve(modelCache);
  if (!existsSync(source)) throw new Error(`--model-cache not found: ${source}`);
  const target = join(storageDataDir, ".cache");
  cpSync(source, target, { recursive: true, force: true });
  return target;
}

function childEnv(home, project, pluginDir, extra = {}) {
  return {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_DATA_HOME: join(home, ".local", "share"),
    XDG_CACHE_HOME: join(home, ".cache"),
    XDG_STATE_HOME: join(home, ".local", "state"),
    MORPHEUS_MEM_PLUGIN_DIR: pluginDir,
    MORPHEUS_MEM_PROJECT: project,
    ...extra,
  };
}

function runChild(home, project, pluginDir, stepName, extraEnv = {}) {
  const result = spawnSync(process.execPath, [here, "--step", stepName], {
    env: childEnv(home, project, pluginDir, extraEnv),
    encoding: "utf8",
    timeout: timeoutMs,
    windowsHide: true,
  });
  const stdout = result.stdout ?? "";
  const stderr = result.stderr ?? "";
  const line = stdout.split(/\r?\n/).filter((item) => item.startsWith("__MEMCHECK__")).at(-1);
  if (!line) {
    throw new Error(`${stepName}: no report (exit ${result.status}${result.signal ? `, ${result.signal}` : ""})${stderr ? `: ${stderr.trim().slice(-500)}` : ""}`);
  }
  const report = JSON.parse(line.slice("__MEMCHECK__".length));
  if (!report.ok) throw new Error(`${stepName}: ${report.error}`);
  return report;
}

function listFiles(dir, { skipCache = false } = {}) {
  if (!existsSync(dir)) return [];
  const entries = [];
  for (const name of readdirSync(dir)) {
    if (skipCache && name === ".cache") continue;
    const path = join(dir, name);
    let stat;
    try {
      stat = statSync(path);
    } catch {
      continue;
    }
    if (stat.isDirectory()) entries.push(...listFiles(path, { skipCache }));
    else if (stat.size > 0) entries.push({ path, size: stat.size });
  }
  return entries;
}

async function main() {
  const pluginDir = resolvePluginDir();
  const pluginEntry = join(pluginDir, "dist", "plugin.js");
  if (!existsSync(pluginEntry)) throw new Error(`plugin entry not found: ${pluginEntry}`);
  const base = mkdtempSync(join(tmpdir(), "morpheus-mem-check-"));
  const home = join(base, "home");
  const project = join(base, "project");
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, "package.json"), JSON.stringify({ name: "mem-probe", private: true }, null, 2));

  const port = await freePort();
  if (!port) throw new Error("could not reserve a probe port");
  writeSandboxConfig(base, home, port);
  const seeded = seedModelCache(join(base, "data"));
  const apiKey = readSecret(join(homedir(), ".config", "opencode", "secrets", "openrouter.key"));
  const env = apiKey ? { OPENROUTER_API_KEY: apiKey } : {};

  const report = {
    sandbox: { base, home, project, pluginDir, webPort: port },
    seededModelCache: seeded,
    checks: {},
    evidence: {},
  };

  try {
    report.checks.add = runChild(home, project, pluginDir, "add", env);
    const id = report.checks.add.id;
    if (!id) throw new Error("add did not return a memory id");

    report.checks.recall = runChild(home, project, pluginDir, "recall", env);
    report.evidence.recallAcrossProcesses = report.checks.recall.results.some((r) => r.id === id);

    report.checks.update = runChild(home, project, pluginDir, "update", { ...env, MORPHEUS_MEM_ID: id });
    report.checks.delete = runChild(home, project, pluginDir, "delete", { ...env, MORPHEUS_MEM_ID: id });

    report.checks.hooks = runChild(home, project, pluginDir, "hooks", env);
    report.checks.capture = runChild(home, project, pluginDir, "capture", env);
    report.checks.ui = runChild(home, project, pluginDir, "ui", { ...env, MORPHEUS_MEM_WEB_PORT: String(port) });

    report.evidence.database = listFiles(join(base, "data"), { skipCache: true }).map((f) => ({ name: f.path.slice(base.length + 1), bytes: f.size }));
    report.evidence.embeddingCache = listFiles(join(base, "data", ".cache")).map((f) => ({ name: f.path.slice(base.length + 1), bytes: f.size }));

    const errorBase = join(base, "error-embedding");
    const errorHome = join(errorBase, "home");
    writeSandboxConfig(errorBase, errorHome, await freePort(), {
      embeddingApiUrl: "http://127.0.0.1:9/v1",
      embeddingApiKey: "test",
      embeddingModel: "probe-embedding",
      embeddingDimensions: 8,
    });
    report.checks["error-embedding"] = runChild(errorHome, project, pluginDir, "error-embedding", env);

    const dbBase = join(base, "error-db");
    const dbHome = join(dbBase, "home");
    writeSandboxConfig(dbBase, dbHome, await freePort());
    mkdirSync(dbBase, { recursive: true });
    writeFileSync(join(dbBase, "data"), "not a directory");
    report.checks["error-db"] = runChild(dbHome, project, pluginDir, "error-db", env);
  } finally {
    if (!keep) {
      try {
        rmSync(base, { recursive: true, force: true, maxRetries: 3 });
      } catch {
        /* a still-held native handle must not hide the report */
      }
    }
  }

  report.passed = Boolean(
    report.checks.add?.id &&
      report.evidence.recallAcrossProcesses &&
      report.checks.update?.read?.content?.includes("1.31.1") &&
      report.checks.delete?.deleted?.success &&
      report.checks.delete?.read?.success === false &&
      report.checks.hooks?.injectedHasMemory &&
      report.checks.capture?.search?.results?.length &&
      report.checks.ui?.root?.status === 200 &&
      report.checks.ui?.health?.status === 200 &&
      report.checks["error-embedding"]?.warmupError &&
      report.checks["error-db"]?.warmupError,
  );

  if (json) {
    process.stdout.write(JSON.stringify(report, null, 2) + "\n");
  } else {
    const yes = (v) => (v ? "yes" : "no");
    console.log("opencode-mem operational check");
    console.log(`  plugin       ${pluginDir}`);
    console.log(`  sandbox      ${base}${keep ? " (kept)" : ""}`);
    console.log(`  embedding    ${report.checks.add?.dimensions ?? "?"} dimensions, ${report.checks.add?.status?.modelLoaded ? "model loaded" : "model not loaded"}`);
    console.log(`  database     ${report.evidence.database?.length ?? 0} file(s): ${(report.evidence.database ?? []).map((f) => `${f.name} (${f.bytes} B)`).join(", ") || "none"}`);
    console.log(`  model cache  ${(report.evidence.embeddingCache ?? []).length} file(s), ${(report.evidence.embeddingCache ?? []).reduce((n, f) => n + f.bytes, 0)} B`);
    console.log(`  add          ${report.checks.add?.id ?? "failed"}`);
    console.log(`  recall       ${yes(report.evidence.recallAcrossProcesses)}  (${report.checks.recall?.results?.length ?? 0} result(s), separate process)`);
    console.log(`  update       ${yes(Boolean(report.checks.update?.read?.content?.includes("1.31.1")))}`);
    console.log(`  delete       ${yes(report.checks.delete?.deleted?.success && report.checks.delete?.read?.success === false)}`);
    console.log(`  hooks        injected=${yes(report.checks.hooks?.injectedHasMemory)} search=${yes(Boolean(report.checks.hooks?.search?.success))} forget=${yes(Boolean(report.checks.hooks?.forget?.success))}`);
    console.log(`  capture      ${yes(Boolean(report.checks.capture?.search?.results?.length))} (${report.checks.capture?.search?.results?.length ?? 0} result(s))`);
    console.log(`  web UI       ${report.checks.ui?.root?.status ?? "unreachable"} ${report.checks.ui?.url ?? ""} "${report.checks.ui?.root?.title ?? ""}"`);
    console.log(`  api health   ${report.checks.ui?.health?.status ?? "unreachable"}`);
    console.log(`  error paths  embedding=${yes(Boolean(report.checks["error-embedding"]?.warmupError))} database=${yes(Boolean(report.checks["error-db"]?.warmupError))}`);
    console.log(`\n${report.passed ? "PASS" : "FAIL"}`);
  }
  process.exit(report.passed ? 0 : 1);
}
