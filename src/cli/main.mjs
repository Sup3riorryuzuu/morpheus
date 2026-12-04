// MORPHEUS command line.
//
// The point of this file is `morpheus run "<task>"`: one entry point that loads the platform,
// composes it through `createRuntime` and reports what happened. It contains no routing, no
// authorization and no tool dispatch of its own — those live in the pipeline, which the
// integration suite already exercises. Everything here is argument parsing and rendering.
//
// Exit codes (also documented in docs/CLI.md):
//   0 completed | 1 failed | 2 configuration or usage | 3 unverified | 4 awaiting approval
//
// Secrets: a provider credential is read from the environment by the provider client. This file
// never prints a key, a header value, or a request body; `provider check` prints the variable NAME.
import { createInterface } from "node:readline";
import { accessSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { createTools as createMcpTools } from "../mcp/handler.mjs";
import { CliError, MORPHEUS_ROOT, createSession, loadConfiguration, readVersion, selectModel } from "./session.mjs";
import { FAIL_OPEN_GUARDS, SURFACES, describeBoundary } from "../policy/boundary.mjs";
import { compileRuleset } from "../policy/engine.mjs";
import { createProviderClient, ProviderAuthError, ProviderRequestError } from "../providers/client.mjs";
import { validateRegistry } from "../providers/registry.mjs";

export const EXIT = { ok: 0, failed: 1, usage: 2, unverified: 3, awaiting: 4, aborted: 130 };

const VALUE_FLAGS = new Set(["--root", "--workspace", "--home", "--agent", "--model", "--max-steps"]);

const USAGE = `MORPHEUS — multi-agent platform

usage:
  morpheus run "<task>" [options]      run one task through the MORPHEUS runtime
  morpheus doctor [--json]             load and validate everything, report the security boundary
  morpheus provider check [--model <provider/model>] [--probe-error]
                                       smoke-test one configured provider (needs its credential)

run options:
  --agent <id>        start with this agent instead of routing the task
  --model <ref>       provider/model for this run (default: $MORPHEUS_MODEL, platform default,
                      then the first configured model)
  --workspace <dir>   directory the task works in (default: current directory)
  --home <dir>        MORPHEUS state directory (default: $MORPHEUS_HOME or ~/.config/morpheus)
  --stream            print assistant text as it arrives (default: one answer at the end)
  --yes               approve every "ask" decision (never overrides a deny)
  --mcp               start enabled imported MCP servers (npx downloads / network)
  --max-steps <n>     tool-call budget for the run (default 20)
  --json              print one JSON report on stdout, no progress (implies no streaming)
  --imported          also load the two imported agents
  -h, --help          this text
  -v, --version       version

interrupting a run with Ctrl+C aborts the current provider call and still prints what happened
(exit 130). A second Ctrl+C exits immediately. Resources are closed either way.

examples:
  morpheus run "summarise src/cli/main.mjs"
  morpheus run "compute the EV of a 25% shot at 100 vs a 20 loss" --agent ultimate-gambler
  morpheus run "fix the failing test" --model oneai/auto:best --yes
  morpheus doctor
`;

function parseArgs(argv) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      const name = eq >= 0 ? arg.slice(0, eq) : arg;
      const inline = eq >= 0 ? arg.slice(eq + 1) : undefined;
      if (VALUE_FLAGS.has(name)) {
        const value = inline ?? argv[++i];
        if (value === undefined) throw new CliError(`${name} needs a value`);
        flags[name.slice(2)] = value;
      } else {
        flags[name.slice(2)] = inline === undefined ? true : inline;
      }
      continue;
    }
    if (arg.startsWith("-") && arg.length > 1) throw new CliError(`unknown option "${arg}"`);
    positional.push(arg);
  }
  return { flags, positional };
}

function askYesNo(output, input, prompt) {
  return new Promise((resolveAnswer) => {
    const rl = createInterface({ input: input ?? process.stdin, output });
    rl.question(prompt, (answer) => {
      rl.close();
      resolveAnswer(/^y(es)?$/i.test(String(answer).trim()));
    });
  });
}

/** Human-readable progress. One line per meaningful event, on stderr, never mixed into stdout. */
function progressWriter(write, options = {}) {
  return (event) => {
    switch (event.event) {
      case "route":
        write(`→ agent ${event.agent} (${event.via}, ${event.complexity})\n`);
        break;
      case "skills":
        if (event.selected.length) write(`→ skills ${event.selected.map((s) => `${s.name}(${s.score})`).join(", ")}\n`);
        else write("→ skills none matched\n");
        break;
      case "tool":
        write(`→ tool ${event.tool} ${event.decision} (${event.resource})\n`);
        break;
      case "tool-result":
        write(`  ${event.status}${event.error ? `: ${event.error}` : ""}\n`);
        break;
      case "model":
        write(`→ model call ${event.apiCalls} (${event.toolCalls} tool call(s))\n`);
        break;
      case "text-delta":
        // Only when --stream: the text is the answer, so it goes to stdout, not to diagnostics.
        if (options.stream && options.text) options.text(event.text);
        break;
      case "aborted":
        write("\n! aborted\n");
        break;
      default:
        break;
    }
  };
}

function renderReport(report, session, write, { streamed = false } = {}) {
  // Streamed text ends without a newline, so it needs the extra blank line before the summary.
  const lines = streamed ? ["", ""] : [""];
  if (report.status === "completed") lines.push("✓ completed");
  else if (report.status === "awaiting-approval") lines.push("⏸ awaiting approval");
  else if (report.status === "unverified") lines.push("⚠ unverified");
  else lines.push(`✗ ${report.status}`);
  if (report.verification?.reasons?.length) {
    for (const reason of report.verification.reasons) lines.push(`  · ${reason}`);
  }
  if (report.verification?.notes?.length) {
    for (const note of report.verification.notes) lines.push(`  · ${note}`);
  }
  const executed = report.toolCalls?.filter((t) => t.ok).length ?? 0;
  lines.push(
    `  ${report.apiCalls ?? 0} model call(s), ${executed}/${report.toolCalls?.length ?? 0} tool call(s) executed, ` +
      `agent ${report.agent ?? "?"}, model ${session.model}`,
  );
  if (report.error) lines.push(`  error: ${report.error.message}`);
  lines.push("");
  // With --stream the answer already went to stdout; printing it again would duplicate it.
  if (!streamed && report.text?.trim()) lines.push(report.text.trim(), "");
  write(lines.join("\n") + "\n");
}

function exitFor(status) {
  switch (status) {
    case "completed":
      return EXIT.ok;
    case "awaiting-approval":
      return EXIT.awaiting;
    case "unverified":
      return EXIT.unverified;
    case "aborted":
      return EXIT.aborted;
    default:
      return EXIT.failed;
  }
}

async function commandRun({ flags, positional, out, err, options }) {
  const task = positional.slice(1).join(" ").trim();
  if (!task) {
    err.write('morpheus: run needs a task, e.g. morpheus run "summarise src/index.mjs"\n');
    return EXIT.usage;
  }
  const json = flags.json === true;
  // Streaming is presentation, so it is incompatible with a single JSON document on stdout.
  const stream = flags.stream === true && !json;
  const workspace = resolve(options.cwd ?? process.cwd(), flags.workspace ?? ".");
  const home = flags.home ? resolve(options.cwd ?? process.cwd(), flags.home) : undefined;
  const interactive = !json && (options.interactive ?? Boolean(process.stdin.isTTY));
  const onEvent = json
    ? null
    : progressWriter((line) => err.write(line), { stream, text: (chunk) => out.write(chunk) });

  const session = await createSession({
    root: flags.root ? resolve(flags.root) : MORPHEUS_ROOT,
    env: options.env ?? process.env,
    home,
    workspace,
    model: flags.model ?? null,
    agentId: flags.agent ?? null,
    withMcp: flags.mcp === true && flags["no-mcp"] !== true,
    imported: flags.imported === true,
    streaming: stream,
    providerClientFactory: options.providerClientFactory,
    // Seam for embedding and tests: a caller may supply the registry instead of the on-disk one.
    providers: options.providers ?? null,
    onEvent,
  });

  // One controller for the whole run: an interrupt aborts the in-flight call through the transport,
  // the pipeline reports `aborted`, and the session still closes in the finally block.
  const controller = new AbortController();
  const handleSignals = options.handleSignals ?? true;
  const onSigint = () => {
    if (controller.signal.aborted) processes.exit("morpheus: interrupted\n", EXIT.aborted);
    err.write("\n! interrupt — aborting the current call (Ctrl+C again to exit immediately)\n");
    controller.abort();
  };
  if (handleSignals) process.on("SIGINT", onSigint);

  try {
    for (const warning of session.warnings) err.write(`! ${warning}\n`);
    if (!json) {
      if (session.modelSource === "first-configured") {
        err.write(`! no --model given; using the first configured model ${session.model}\n`);
      }
      err.write(
        `morpheus ${readVersion()} · workspace ${session.workspace} · model ${session.model}` +
          `${stream ? " · streaming" : ""}\n`,
      );
    }
    const report = await session.runtime.runTask(task, {
      agentId: flags.agent ?? null,
      approve: async ({ tool, resource }) => {
        // `--yes` grants an `ask`. It cannot grant a `deny`: that decision never reaches here.
        if (flags.yes === true) return true;
        if (!interactive) return false;
        return askYesNo(err, options.stdin, `\nallow ${tool} on ${resource}? [y/N] `);
      },
      maxSteps: flags["max-steps"] ? Number(flags["max-steps"]) : undefined,
      signal: controller.signal,
      streaming: stream,
    });

    if (json) {
      out.write(
        JSON.stringify({ ...report, model: session.model, workspace: session.workspace, mcp: session.mcpStarted }, null, 2) + "\n",
      );
    } else {
      // "streamed" means the answer already reached stdout. A run that failed before any delta did
      // not print anything, so the summary must still show what there is.
      renderReport(report, session, (text) => out.write(text), {
        streamed: stream && report.streamed === true && Boolean(report.text?.trim()),
      });
    }
    return exitFor(report.status);
  } finally {
    if (handleSignals) process.off("SIGINT", onSigint);
    session.close();
  }
}

/** A second Ctrl+C has to end the process; the first one only aborts the call. */
const processes = {
  exit(message, code) {
    process.stderr.write(message);
    process.exit(code);
  },
};

function commandDoctor({ flags, out }) {
  const root = flags.root ? resolve(flags.root) : MORPHEUS_ROOT;
  const workspace = resolve(process.cwd(), flags.workspace ?? ".");
  const config = loadConfiguration({ root, workspace, imported: flags.imported === true });
  const globalRules = config.policy.levels;
  const servers = config.mcpServers;
  let modelLine;
  let modelOk = true;
  try {
    const chosen = selectModel({ providers: config.providers, platform: config.platform, requested: flags.model ?? null });
    modelLine = `${chosen.model} (${chosen.source})`;
  } catch (err) {
    modelOk = false;
    modelLine = `unresolved — ${err.message}`;
  }
  const skillsHighRisk = config.skills.filter((skill) => skill.requiresApproval).length;
  // The tool count is read from the same factory the session uses, so doctor cannot claim a surface
  // the runtime does not have. Memory is not opened: doctor is read-only.
  const ownTools = createMcpTools(() => {
    throw new Error("doctor does not open the memory store");
  });
  const writable = (dir) => {
    try {
      mkdirSync(dir, { recursive: true });
      accessSync(dir, 6); // W_OK
      return true;
    } catch {
      return false;
    }
  };
  const runtimeFacts = {
    streaming: "available (--stream, off by default)",
    approvals: "--yes grants ask; deny is never granted",
    tools: { own: ownTools.length, local: ["read", "edit", "shell"], total: ownTools.length + 3 },
    homeWritable: writable(config.home),
    workspaceWritable: writable(config.workspace),
    reachability: "not tested here — run `morpheus provider check`",
    mcp: "enabled imported servers start only with --mcp; remote servers are not supported by this client",
  };
  const report = {
    version: readVersion(root),
    root,
    workspace,
    home: config.home,
    policy: {
      // What OpenCode is actually handed: default + L1 + L2 + guards + L3 (no profile for global).
      compiled: compileRuleset(config.policy, null).length,
      rules: globalRules.L1.rules.length + globalRules.L2.rules.length + globalRules.L3.rules.length,
      guards: FAIL_OPEN_GUARDS.length,
      levels: Object.fromEntries(Object.entries(globalRules).map(([k, v]) => [k, `${v.rules.length} ${v.effect}`])),
      profiles: Object.keys(config.policy.profiles ?? {}).length,
    },
    agents: config.agents.map((agent) => agent.id),
    providers: (config.providers ?? []).map((provider) => ({
      id: provider.id,
      endpoint: provider.baseURL ?? "(runtime built-in)",
      credential: provider.credentials?.env ? `env:${provider.credentials.env}` : "(none; loopback only)",
      credentialSet: provider.credentials?.env ? Boolean((process.env[provider.credentials.env] ?? "").trim()) : true,
      models: Object.keys(provider.models ?? {}).length,
    })),
    mcp: servers
      ? {
          enabled: Object.keys(servers.enabled),
          disabled: Object.keys(servers.disabled),
          remote: Object.entries(servers.all)
            .filter(([, server]) => server.type === "remote")
            .map(([name]) => name),
        }
      : { enabled: [], disabled: [], remote: [] },
    skills: { total: config.skills.length, highRisk: skillsHighRisk },
    model: modelLine,
    modelOk,
    runtime: runtimeFacts,
    boundary: describeBoundary(),
    // The full statement, so --json documents the boundary rather than only counting it.
    surfaces: SURFACES.map((surface) => ({
      id: surface.id,
      surface: surface.label,
      decidedBy: surface.decidedBy,
      enforced: surface.enforced,
      notEnforced: surface.notEnforced,
    })),
  };

  if (flags.json === true) {
    out.write(JSON.stringify(report, null, 2) + "\n");
    return modelOk ? EXIT.ok : EXIT.usage;
  }
  const lines = [
    `MORPHEUS ${report.version}`,
    `  root        ${report.root}`,
    `  workspace   ${report.workspace}`,
    `  home        ${report.home}`,
    "",
    `  policy      ${report.policy.compiled} compiled rules (${report.policy.rules} policy + ${report.policy.guards} guards + default), ${Object.entries(report.policy.levels).map(([k, v]) => `${k} ${v}`).join(", ")}, ${report.policy.profiles} profiles`,
    `  agents      ${report.agents.length}: ${report.agents.join(", ")}`,
    `  providers   ${report.providers.length ? report.providers.map((p) => `${p.id} ${p.models} models ${p.credential}${p.credentialSet ? " (set)" : " (unset)"}`).join(" | ") : "none configured"}`,
    `  mcp         ${report.mcp.enabled.length} enabled [${report.mcp.enabled.join(", ")}]${report.mcp.disabled.length ? `, ${report.mcp.disabled.length} disabled` : ""}${report.mcp.remote.length ? `, remote (OpenCode only): ${report.mcp.remote.join(", ")}` : ""}`,
    `  skills      ${report.skills.total} discovered, ${report.skills.highRisk} approval-required`,
    `  model       ${report.model}`,
    `  tools       ${runtimeFacts.tools.total}: ${runtimeFacts.tools.own} morpheus_* in-process + ${runtimeFacts.tools.local.join(", ")}`,
    `  runtime     streaming ${runtimeFacts.streaming} · approvals ${runtimeFacts.approvals}`,
    `  writable    home ${runtimeFacts.homeWritable ? "yes" : "NO"} · workspace ${runtimeFacts.workspaceWritable ? "yes" : "NO"}`,
    `  network     ${runtimeFacts.reachability}`,
    "",
    "  security boundary (docs/C8_SHELL_BOUNDARY.md)",
  ];
  for (const surface of report.boundary) {
    lines.push(`    ${surface.surface.padEnd(34)} decided by ${surface.decidedBy}`);
    lines.push(`    ${"".padEnd(34)} ${surface.enforced} guarantee(s), ${surface.notEnforced} limitation(s)`);
  }
  out.write(lines.join("\n") + "\n");
  return modelOk ? EXIT.ok : EXIT.usage;
}

async function commandProviderCheck({ flags, positional, out, err, options }) {
  const action = positional[1] ?? "check";
  if (action !== "check") {
    err.write(`morpheus: unknown provider command "${action}" (only "check")\n`);
    return EXIT.usage;
  }
  const env = options.env ?? process.env;
  const root = flags.root ? resolve(flags.root) : MORPHEUS_ROOT;
  const config = loadConfiguration({ root, env, providers: options.providers ?? null });
  const chosen = selectModel({ providers: config.providers, platform: config.platform, requested: flags.model ?? null });
  const registry = validateRegistry(config.providers);
  const provider = registry.get(chosen.resolved.provider);
  const envName = provider.credentials?.env ?? null;
  const present = envName === null || Boolean((env[envName] ?? "").trim());

  const rows = [];
  const add = (step, ok, detail) => rows.push({ step, ok, detail });
  add("credential", present, envName
    ? (present ? `env:${envName} is set (value not read by this report)` : `env:${envName} is not set`)
    : "no credential required for this loopback endpoint");
  if (!present) {
    out.write(`provider check: ${chosen.model}\n`);
    for (const row of rows) out.write(`  ${row.step.padEnd(12)} ${row.ok ? "ok  " : "FAIL"} ${row.detail}\n`);
    out.write(`\nset ${envName} in your environment, then run this again. Do not paste the key into this chat or into a file in the repository.\n`);
    return EXIT.usage;
  }

  const client = createProviderClient({ providers: config.providers, env });
  const messages = [{ role: "user", content: "Reply with the single word: pong" }];

  let request;
  try {
    request = client.build(chosen.model, { messages });
    add(
      "request",
      true,
      `${request.url} model=${request.body.model} auth=${request.headers.authorization ? "bearer set" : "none"}`,
    );
  } catch (err) {
    add("request", false, err.message);
    out.write(`provider check: ${chosen.model}\n`);
    for (const row of rows) out.write(`  ${row.step.padEnd(12)} ${row.ok ? "ok  " : "FAIL"} ${row.detail}\n`);
    return EXIT.failed;
  }

  let generated = 0;
  try {
    const result = await client.chat(chosen.model, { messages, maxTokens: 32 });
    generated = result.text.length;
    add("generation", true, `${result.text.length} chars, finish=${result.finishReason ?? "?"}, ${result.toolCalls.length} tool call(s)`);
  } catch (err) {
    add("generation", false, `${err.name}: ${err.message}`);
  }

  if (generated > 0) {
    try {
      let deltas = 0;
      let text = "";
      let finish = null;
      for await (const event of client.stream(chosen.model, { messages, maxTokens: 32 })) {
        if (event.type === "text-delta") {
          deltas += 1;
          text += event.text;
        }
        if (event.type === "finish") finish = event.reason;
      }
      add("streaming", deltas > 0, `${deltas} text delta(s), ${text.length} chars, finish=${finish ?? "?"}`);
    } catch (err) {
      add("streaming", false, `${err.name}: ${err.message}`);
    }
  } else {
    add("streaming", false, "skipped: no successful generation to compare against");
  }

  if (flags["probe-error"] === true) {
    try {
      await client.chat(chosen.model, { messages, temperature: 99 });
      add("error-mapping", true, "provider accepted temperature=99; error mapping not exercised (not a failure)");
    } catch (err) {
      const mapped = err instanceof ProviderAuthError || err instanceof ProviderRequestError;
      add("error-mapping", mapped, `${err.name}${err.status ? ` HTTP ${err.status}` : ""}: ${err.message.slice(0, 120)}`);
    }
  } else {
    add("error-mapping", true, "not probed (pass --probe-error to send one deliberately invalid request)");
  }

  out.write(`provider check: ${chosen.model}\n`);
  for (const row of rows) {
    out.write(`  ${row.step.padEnd(12)} ${row.ok ? "ok  " : "FAIL"} ${row.detail}\n`);
  }
  const failed = rows.filter((row) => !row.ok).length;
  out.write(`\n${rows.length - failed}/${rows.length} checks passed against ${request.url}\n`);
  out.write(`this run contacted the provider over the network; nothing was sent to any other service.\n`);
  return failed ? EXIT.failed : EXIT.ok;
}

/**
 * @param {string[]} argv
 * @param {object} [options] {env, cwd, stdout, stderr, stdin, interactive, providerClientFactory}
 * @returns {Promise<number>} exit code
 */
export async function main(argv = [], options = {}) {
  const out = options.stdout ?? process.stdout;
  const err = options.stderr ?? process.stderr;

  let parsed;
  try {
    parsed = parseArgs(argv);
  } catch (err2) {
    err.write(`morpheus: ${err2.message}\n\n${USAGE}`);
    return EXIT.usage;
  }
  const { flags, positional } = parsed;
  const command = positional[0] ?? (flags.help ? "help" : "");

  if (flags.version) {
    out.write(`${readVersion()}\n`);
    return EXIT.ok;
  }
  if (command === "" || command === "help" || flags.help) {
    out.write(USAGE);
    return command === "" && !flags.help ? EXIT.usage : EXIT.ok;
  }

  try {
    switch (command) {
      case "run":
        return await commandRun({ flags, positional, out, err, options });
      case "doctor":
        return commandDoctor({ flags, out });
      case "provider":
        return await commandProviderCheck({ flags, positional, out, err, options });
      default:
        err.write(`morpheus: unknown command "${command}"\n\n${USAGE}`);
        return EXIT.usage;
    }
  } catch (err2) {
    if (err2 instanceof CliError) {
      err.write(`morpheus: ${err2.message}\n`);
      return EXIT.usage;
    }
    err.write(`morpheus: ${err2?.name ?? "Error"}: ${err2?.message ?? String(err2)}\n`);
    return EXIT.failed;
  }
}
