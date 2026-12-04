#!/usr/bin/env node
// Plugin load probe: was a declared OpenCode plugin imported, and did it initialise?
//
// Usage: node scripts/check-plugin-load.mjs [--plugin <npm-spec|/abs/plugin-dir>]
//        node scripts/check-plugin-load.mjs --plugin opencode-mem@latest --json
//        node scripts/check-plugin-load.mjs --plugin C:/path/to/opencode-mem --keep
//
//        --opencode <path>   CLI to probe (default: opencode on PATH, else %APPDATA%\npm\opencode.cmd)
//        --timeout <seconds> wall clock for the probe run (default 180)
//        --init-marker <path> file a plugin creates when its factory runs; counts as initialisation
//        --mem-config <path> copy an opencode-mem JSONC config into the sandbox global config
//        --model-cache <dir> copy a pre-downloaded transformers.js cache into
//                            <home>/.opencode-mem/data/.cache before booting. The
//                            plugin gives its ONNX worker 60 s to warm up, which
//                            is not enough to download the model on a slow link.
//        --json              machine-readable report on stdout
//        --keep              keep the sandbox (project, HOME and log) and print its path
//
// The probe is read-only against the user's setup: it builds the config into a temporary project,
// points HOME/USERPROFILE at a temporary directory, and runs a command that boots OpenCode's server
// in standalone mode, so no background service is left behind and the real ~/.config/opencode and
// ~/.local/share/opencode are never read or written.
//
// The stages are distinguished from evidence in OpenCode's own log, checked against 2.4.2:
//   imported       `msg="loading plugin" id=… entrypoint=…` — the module was resolved and imported
//   load error     `message="failed to load plugin" cause=…` — imported, then rejected
//   initialised    the plugin's own effects: state under the sandbox HOME, a listening port, or an
//                  explicit --init-marker. OpenCode logs no "setup called" line, so absence here is
//                  reported as "not observed", never as "did not run".
//
// For an npm spec OpenCode installs the package under the sandbox cache before importing it; if that
// install does not finish, the report says so instead of claiming the import failed.
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { connect } from "node:net";
import { parseJsonc } from "../src/config/jsonc.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const has = (name) => args.includes(name);
const flag = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};

const plugin = flag("--plugin") ?? "opencode-mem@latest";
const timeoutMs = Number(flag("--timeout") ?? 180) * 1000;
const initMarker = flag("--init-marker");
const memConfigPath = flag("--mem-config");
const modelCachePath = flag("--model-cache");
const json = has("--json");

const fail = (message) => {
  console.error(`check-plugin-load: ${message}`);
  process.exit(2);
};

// Windows cannot spawn npm's .cmd shim directly (EINVAL), so a .cmd is run through cmd.exe /c while
// an .exe is spawned as-is. The same wrapper is used for every call, so a resolved shim stays usable.
const isCmd = (file) => process.platform === "win32" && /\.cmd$/i.test(file);
function runOpencode(file, args, opts = {}) {
  return isCmd(file)
    ? spawnSync(process.env.ComSpec ?? "cmd.exe", ["/c", file, ...args], { ...opts, windowsHide: true })
    : spawnSync(file, args, { ...opts, windowsHide: true });
}

function resolveOpencode() {
  const explicit = flag("--opencode") ?? process.env.OPENCODE_BIN;
  if (explicit) return resolve(explicit);
  const candidates = process.platform === "win32"
    ? ["opencode.exe", join(process.env.APPDATA ?? "", "npm", "opencode.cmd")]
    : ["opencode"];
  for (const candidate of candidates) {
    const probe = runOpencode(candidate, ["--version"], { encoding: "utf8", timeout: 60000 });
    if (!probe.error && probe.status === 0) return candidate;
  }
  return null;
}

const opencode = resolveOpencode();
if (!opencode) fail(`no working \`opencode\` found; pass --opencode <path> (tried: PATH, %APPDATA%\\npm\\opencode.cmd)`);

const version = runOpencode(opencode, ["--version"], { encoding: "utf8", timeout: 60000 });
if (version.error || version.status !== 0) fail(`\`${opencode} --version\` failed: ${version.error?.message ?? version.stderr}`);
const opencodeVersion = `${version.stdout}${version.stderr}`.trim();

// A fresh sandbox per run: the plugin cannot see, or be confused by, state from an earlier attempt.
const sandbox = join(tmpdir(), `morpheus-plugin-load-${process.pid}-${Date.now().toString(36)}`);
const home = join(sandbox, "home");
const project = join(sandbox, "project");
mkdirSync(home, { recursive: true });
mkdirSync(project, { recursive: true });

// The plugin reads its own config from $HOME/.config/opencode, not from the
// OpenCode config file. Copying a probe config here keeps provider/model,
// storage and web-server settings inside the sandbox.
let memConfig = null;
if (memConfigPath) {
  const source = resolve(memConfigPath);
  if (!existsSync(source)) fail(`--mem-config not found: ${source}`);
  memConfig = parseJsonc(readFileSync(source, "utf8"), source);
  const memDir = join(home, ".config", "opencode");
  mkdirSync(memDir, { recursive: true });
  writeFileSync(join(memDir, "opencode-mem.jsonc"), readFileSync(source));
}

// Seed the embedding cache where the plugin will look for it. The plugin
// expands a leading `~` in storagePath against the sandbox HOME, so the default
// `~/.opencode-mem/data` lands inside the sandbox.
if (modelCachePath) {
  const source = resolve(modelCachePath);
  if (!existsSync(source)) fail(`--model-cache not found: ${source}`);
  const declared = memConfig?.storagePath ?? "~/.opencode-mem/data";
  const storageDir = declared.startsWith("~")
    ? join(home, declared.replace(/^~[\\/]?/, ""))
    : resolve(declared);
  cpSync(source, join(storageDir, ".cache"), { recursive: true, force: true });
  console.error(`check-plugin-load: seeded model cache into ${join(storageDir, ".cache")}`);
}

// 1. Declare the plugin through the same builder the product uses, so the probe tests the emitted
//    config and the runtime, not a hand-written JSON file.
const build = spawnSync(
  process.execPath,
  [join(root, "scripts", "build-config.mjs"), "--plugin", plugin, "--out", join(project, "opencode.json")],
  { cwd: root, encoding: "utf8", timeout: 120000, windowsHide: true },
);
const buildOutput = `${build.stdout ?? ""}${build.stderr ?? ""}`.trim();
let declared = null;
if (build.status === 0) {
  try {
    const config = JSON.parse(readFileSync(join(project, "opencode.json"), "utf8"));
    declared = (config.plugins ?? []).find((entry) => (typeof entry === "string" ? entry : entry.package) === plugin) ?? null;
  } catch (err) {
    fail(`the generated config is not readable JSON: ${err.message}`);
  }
}
if (declared === null) {
  fail(
    build.status === 0
      ? `the builder did not emit the declaration for "${plugin}"\n${buildOutput}`
      : `\`build-config.mjs --plugin ${plugin}\` failed (exit ${build.status})\n${buildOutput}`,
  );
}

// 2. Boot the server in standalone mode. `debug agents` is read-only, needs no model or credentials,
//    and reaches the stage where plugins are loaded; `debug config` only merges files and never loads.
const probeArgs = ["--standalone", "--print-logs", "--log-level", "debug", "debug", "agents"];
const probe = runOpencode(opencode, probeArgs, {
  cwd: project,
  encoding: "utf8",
  timeout: timeoutMs,
  env: {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    NO_COLOR: "1",
    // Never let a real OPENCODE_CONFIG or plugin cache leak into the sandbox.
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_DATA_HOME: join(home, ".local", "share"),
    XDG_CACHE_HOME: join(home, ".cache"),
    XDG_STATE_HOME: join(home, ".local", "state"),
  },
});
const timedOut = probe.error?.code === "ETIMEDOUT" || probe.signal === "SIGTERM";

const logPath = join(home, ".local", "share", "opencode", "log", "opencode.log");
const log = existsSync(logPath) ? readFileSync(logPath, "utf8") : "";
// Only the lines that carry a verdict: the load line and any plugin warning/error. Every other
// "plugin" mention in this log is a config watcher on the generated files.
const logLines = log
  .split(/\r?\n/)
  .filter((line) => /loading plugin|failed to load plugin/.test(line) || (/plugin/i.test(line) && /level=(WARN|ERROR)/.test(line)));

const field = (line, name) => {
  const match = line.match(new RegExp(`${name}=(?:"([^"]*)"|([^\\s]+))`));
  return match ? (match[1] ?? match[2]) : undefined;
};
const loaded = logLines.find((line) => /msg="loading plugin"|message="loading plugin"/.test(line));
const loadError = logLines.find((line) => /failed to load plugin/.test(line));

// 3. Initialisation evidence. OpenCode's log says nothing when a plugin's setup runs, so the probe
//    looks for what the plugin itself leaves behind inside the sandbox.
const newState = existsSync(home) ? readdirSync(home).filter((name) => !name.startsWith(".")) : [];
const evidence = [];
if (initMarker && existsSync(resolve(initMarker))) evidence.push(`marker ${resolve(initMarker)}`);
for (const name of newState) evidence.push(`created ${join(home, name)}`);
const memDir = join(home, ".opencode-mem");
if (existsSync(memDir) && !evidence.some((e) => e.includes(".opencode-mem"))) evidence.push(`created ${memDir}`);

const portOpen = await new Promise((resolvePort) => {
  const socket = connect({ host: "127.0.0.1", port: 4747 });
  const done = (open) => {
    socket.destroy();
    resolvePort(open);
  };
  socket.setTimeout(800);
  socket.once("connect", () => done(true));
  socket.once("timeout", () => done(false));
  socket.once("error", () => done(false));
});
// 4747 is opencode-mem's port. With a sandboxed HOME a real instance cannot have written the state
// above, so the port alone is reported as supporting evidence, not as proof.
if (portOpen) evidence.push("127.0.0.1:4747 accepts connections (shared port; not proof on its own)");

// 3b. Runtime evidence, when the probe was given a config that lets the plugin warm up. The load
//     line proves import; these files prove the plugin actually reached its database and embedding
//     model. Their absence is reported as "not observed", never as "does not work".
const dataDir = join(home, ".opencode-mem", "data");
const walk = (dir) => {
  if (!existsSync(dir)) return [];
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== ".cache") files.push(...walk(path));
    } else {
      try {
        const size = statSync(path).size;
        if (size > 0) files.push({ path, size });
      } catch {
        /* unreadable file is not evidence */
      }
    }
  }
  return files;
};
const dbFiles = walk(dataDir);
const cacheDir = join(dataDir, ".cache");
const cacheFiles = existsSync(cacheDir)
  ? (() => {
      const found = [];
      const visit = (dir) => {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          const path = join(dir, entry.name);
          if (entry.isDirectory()) visit(path);
          else {
            try {
              const size = statSync(path).size;
              if (size > 0) found.push({ path, size });
            } catch {
              /* ignore */
            }
          }
        }
      };
      visit(cacheDir);
      return found;
    })()
  : [];
const webPort = Number(memConfig?.webServerPort ?? 4747);
const webHost = String(memConfig?.webServerHost ?? "127.0.0.1");
const webUrl = `http://${webHost}:${webPort}`;
let webUi = null;
try {
  const response = await fetch(`${webUrl}/api/health`, { signal: AbortSignal.timeout(2000) });
  webUi = { url: webUrl, status: response.status, body: (await response.text()).slice(0, 200) };
} catch {
  webUi = { url: webUrl, status: null };
}
const runtime = {
  dataDir,
  database: dbFiles.map((file) => ({ name: file.path.slice(dataDir.length + 1), bytes: file.size })),
  embeddingCache: {
    dir: cacheDir,
    files: cacheFiles.length,
    bytes: cacheFiles.reduce((sum, file) => sum + file.size, 0),
  },
  webUi,
};
if (runtime.database.length > 0) evidence.push(`memory database: ${runtime.database.map((file) => file.name).join(", ")}`);
if (runtime.embeddingCache.bytes > 0) evidence.push(`embedding cache: ${runtime.embeddingCache.files} file(s), ${runtime.embeddingCache.bytes} B`);
if (webUi.status === 200) evidence.push(`web UI answered ${webUrl}/api/health (${webUi.status})`);

// 4. Distinguish "the plugin never reached the loader" from "OpenCode never finished installing it".
const npmSpec = !/^([A-Za-z]:[\\/]|\/)/.test(plugin);
const installRoot = join(home, ".cache", "opencode", "npm");
// OpenCode stages inside the spec's own directory: npm/<spec>/.staging-<id>.
const staging = [];
if (existsSync(installRoot)) {
  for (const entry of readdirSync(installRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    staging.push(entry.name);
    for (const inner of readdirSync(join(installRoot, entry.name))) {
      if (inner.startsWith(".staging-")) staging.push(`${entry.name}/${inner}`);
    }
  }
}
const stagingPending = staging.some((name) => name.includes(".staging-"));

// A package spec is installed by OpenCode before it is imported. When only a staging directory is
// left, the install never finished and the plugin was never offered to the loader — a different
// result from a plugin that loaded and was rejected.
let stage;
if (loadError) stage = "load-error";
else if (loaded) stage = "imported";
else if (npmSpec && stagingPending) stage = "install-pending";
else if (timedOut) stage = "not-imported (probe timed out)";
else stage = "not-imported";

const report = {
  opencode: { command: opencode, version: opencodeVersion },
  plugin,
  declaredAt: "plugins",
  sandbox: { project, home, log: existsSync(logPath) ? logPath : null },
  probe: { command: `${opencode} ${probeArgs.join(" ")}`, exit: probe.status, timedOut },
  stage,
  imported: Boolean(loaded),
  entrypoint: loaded ? field(loaded, "entrypoint") : undefined,
  loadError: loadError
    ? { cause: field(loadError, "cause") ?? field(loadError, "error") ?? loadError }
    : undefined,
  initialised: evidence.length > 0,
  evidence,
  memConfig: memConfig
    ? {
        source: resolve(memConfigPath),
        opencodeProvider: memConfig.opencodeProvider ?? null,
        opencodeModel: memConfig.opencodeModel ?? null,
        memoryProvider: memConfig.memoryProvider ?? null,
        memoryModel: memConfig.memoryModel ?? null,
        embeddingModel: memConfig.embeddingModel ?? null,
        webServerPort: webPort,
      }
    : undefined,
  runtime,
  install: npmSpec ? { cache: installRoot, entries: staging, stagingPending } : undefined,
  stageDetail: (() => {
    if (stage === "install-pending") {
      return "OpenCode created a package staging directory and exited before importing the plugin; the install did not complete";
    }
    if (stage.startsWith("not-imported") && timedOut) return `the probe was stopped after ${timeoutMs / 1000}s`;
    return undefined;
  })(),
  logLines,
};

if (json) {
  process.stdout.write(JSON.stringify(report, null, 2) + "\n");
} else {
  const yes = (v) => (v ? "yes" : "no");
  console.log("plugin load probe");
  console.log(`  opencode     ${opencodeVersion}  (${opencode})`);
  console.log(`  plugin       ${plugin}`);
  console.log(`  declared     plugins: ${JSON.stringify(declared)}`);
  console.log(`  probe        ${probeArgs.join(" ")} (exit ${probe.status}${timedOut ? ", timed out" : ""})`);
  console.log(`  imported     ${yes(report.imported)}${report.entrypoint ? `  ${report.entrypoint}` : ""}`);
  if (report.loadError) console.log(`  load error   ${report.loadError.cause}`);
  console.log(`  initialised  ${yes(report.initialised)}${evidence.length ? `  (${evidence.join("; ")})` : ""}`);
  if (report.memConfig) {
    console.log(`  mem config   ${report.memConfig.source}`);
    console.log(`               ${report.memConfig.opencodeProvider ?? "?"}/${report.memConfig.opencodeModel ?? "?"} + ${report.memConfig.memoryProvider ?? "no"} fallback; embedding ${report.memConfig.embeddingModel ?? "?"}`);
  }
  console.log(`  database     ${report.runtime.database.length ? report.runtime.database.map((file) => `${file.name} (${file.bytes} B)`).join(", ") : "not observed"}`);
  console.log(`  embeddings   ${report.runtime.embeddingCache.bytes > 0 ? `${report.runtime.embeddingCache.files} cache file(s), ${report.runtime.embeddingCache.bytes} B` : "not observed"}`);
  console.log(`  web UI       ${report.runtime.webUi.status ? `${report.runtime.webUi.url} -> HTTP ${report.runtime.webUi.status}` : `${report.runtime.webUi.url} not reachable`}`);
  if (npmSpec) {
    console.log(`  install      ${staging.length ? staging.join(", ") : "no cache entry"} under ${installRoot}`);
  }
  if (report.stageDetail) console.log(`  detail       ${report.stageDetail}`);
  if (logLines.length) {
    console.log("  log");
    for (const line of logLines.slice(-6)) console.log(`    ${line}`);
  }
  console.log(`\n${stage}`);
  if (report.sandbox.log) console.log(`log: ${report.sandbox.log}`);
}

// OpenCode starts MCP servers from the probe's project directory and they can outlive it briefly,
// which makes Windows refuse to delete the tree. That is a cleanup detail, not a result: retry, then
// report the surviving path instead of throwing after the report has already been printed.
function removeSandbox() {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      rmSync(sandbox, { recursive: true, force: true, maxRetries: 2 });
      return true;
    } catch {
      spawnSync(process.execPath, ["-e", "setTimeout(()=>{},0)"], { timeout: 2000 });
    }
  }
  return false;
}

if (has("--keep")) {
  console.log(`\nsandbox kept at ${sandbox}`);
} else if (!removeSandbox()) {
  console.log(`\nsandbox left behind (still held by a child process): ${sandbox}`);
}

// Import is the property this script can decide; initialisation is reported, not enforced.
process.exit(report.imported && !report.loadError ? 0 : 1);
