// MORPHEUS session composition for the `morpheus run` entry point.
//
// The audit's sharpest finding was that `src/runtime/pipeline.mjs` had no caller: 14 tests proved a
// composition nothing could use. This module is that caller, and it exists so the CLI does not
// grow a second copy of the wiring.
//
// What it does, in the order the brief asks for:
//   1. load + validate configuration (policy, agents, contract, skills, providers, MCP, platform)
//   2. resolve a provider/model against the registry
//   3. build the provider client (credential read from the environment at call time)
//   4. build the tool surface: MORPHEUS's own MCP tools, in-process, plus the local read/edit/shell
//   5. optionally start enabled imported MCP servers (opt-in: they need npx downloads/network)
//   6. call `createRuntime` — the same composition layer the integration suite exercises
//
// Nothing here re-implements routing, authorization, verification or tool dispatch. If a behaviour
// is wrong, it is wrong in the pipeline, once.
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadAgents, loadContract } from "../agents/load.mjs";
import { parseJsonc } from "../config/jsonc.mjs";
import { loadAllSources } from "../config/sources.mjs";
import { createMcpClient } from "../mcp/client.mjs";
import { expandPath } from "../mcp/config.mjs";
import { createTools as createMcpTools } from "../mcp/handler.mjs";
import { MemoryStore } from "../mcp/tools/memory.mjs";
import { compileRuleset } from "../policy/engine.mjs";
import { createProviderClient } from "../providers/client.mjs";
import { listModels, resolveModel, validateRegistry } from "../providers/registry.mjs";
import { createRuntime } from "../runtime/pipeline.mjs";
import { createLocalTools } from "../runtime/tools.mjs";
import { discoverSkills } from "../skills/registry.mjs";

/** A configuration problem the user can fix. `morpheus` exits 2 for these, not 1. */
export class CliError extends Error {
  constructor(message) {
    super(message);
    this.name = "CliError";
    this.code = "cli-usage";
  }
}

/** The repository that contains this module, so the CLI works from any cwd. */
export const MORPHEUS_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

export function defaultHome(env = process.env) {
  return env.MORPHEUS_HOME ?? join(homedir(), ".config", "morpheus");
}

export function readVersion(root = MORPHEUS_ROOT) {
  try {
    return JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
}

/**
 * Load every configuration source. Pure reads and validation; no process is spawned and no
 * credential value is touched (providers declare the NAME of a variable).
 *
 * @param {object} [options]
 * @param {string[]} [options.providers] replace the on-disk provider definitions (tests, embedding)
 */
export function loadConfiguration({ root = MORPHEUS_ROOT, providers = null, imported = false, workspace = process.cwd(), env = process.env } = {}) {
  const policyPath = join(root, "policy", "permissions.json");
  let policy;
  try {
    policy = JSON.parse(readFileSync(policyPath, "utf8"));
  } catch (err) {
    throw new CliError(`cannot read ${policyPath}: ${err.message}`);
  }
  let agents;
  let contract;
  let skills;
  let sources;
  try {
    agents = loadAgents(join(root, "agents"));
    contract = loadContract(join(root, "agents"));
    const manifest = parseJsonc(readFileSync(join(root, "skills", "manifest.json"), "utf8"), "skills/manifest.json");
    ({ skills } = discoverSkills(join(root, "skills"), { manifest }));
    sources = loadAllSources(root, { imported });
  } catch (err) {
    throw new CliError(`${err.message}`);
  }
  // `--imported` is opt-in: the five Ultimates stay the shipped set, and an id collision is an
  // error rather than a silent override of a core agent.
  const ids = new Set(agents.map((agent) => agent.id));
  for (const importedAgent of sources.importedAgents ?? []) {
    if (ids.has(importedAgent.id)) throw new CliError(`imported agent "${importedAgent.id}" collides with a core agent`);
    ids.add(importedAgent.id);
    agents.push(importedAgent);
  }

  const root2 = resolve(workspace);
  const stat = statSync(root2, { throwIfNoEntry: false });
  if (!stat || !stat.isDirectory()) throw new CliError(`workspace "${workspace}" is not a directory`);

  return {
    root,
    env,
    workspace: root2,
    home: defaultHome(env),
    policy,
    agents,
    contract,
    skills,
    providers: providers ?? sources.providers,
    mcpServers: sources.mcpServers,
    platform: sources.platform,
  };
}

/**
 * Pick the model to run with, and say where the choice came from so the CLI can print it.
 * Explicit > MORPHEUS_MODEL > platform default (only if the registry can serve it) > the first
 * configured model. A registry that cannot serve the reference is an error with the alternatives.
 */
export function selectModel({ providers, platform = null, requested = null, env = {} }) {
  if (!Array.isArray(providers) || providers.length === 0) {
    throw new CliError(
      "no providers are configured: add config/providers/<id>.jsonc with a baseURL and models; remote providers also need credentials.env, while unauthenticated access is limited to HTTP loopback (docs/PROVIDERS.md)",
    );
  }
  const map = validateRegistry(providers);
  const available = listModels(map).map((entry) => entry.ref);
  const asked = requested ?? env.MORPHEUS_MODEL ?? null;
  if (asked) {
    try {
      return { model: asked, resolved: resolveModel(map, asked), source: requested ? "requested" : "environment" };
    } catch (err) {
      throw new CliError(`${err.message}${available.length ? `; available: ${available.join(", ")}` : ""}`);
    }
  }
  if (platform?.model) {
    try {
      return { model: platform.model, resolved: resolveModel(map, platform.model), source: "platform" };
    } catch {
      // The platform default names a provider this checkout does not define (opencode's own).
      // Not an error: fall through to a configured model and report the substitution.
    }
  }
  if (available.length === 0) {
    throw new CliError("the configured providers expose no models: add a models map to config/providers/*.jsonc");
  }
  return { model: available[0], resolved: resolveModel(map, available[0]), source: "first-configured" };
}

/**
 * Build a ready runtime. Returns everything the caller needs to run one task and shut down.
 *
 * @param {object} options
 * @param {boolean} [options.withMcp] start enabled imported MCP servers (opt-in: npx + network)
 * @param {function} [options.onEvent] progress listener passed to the runtime
 * @param {function} [options.providerClientFactory] seam for tests: defaults to the real client
 */
export async function createSession({
  root = MORPHEUS_ROOT,
  env = process.env,
  home = defaultHome(env),
  workspace = process.cwd(),
  model: requestedModel = null,
  agentId = null,
  withMcp = false,
  imported = false,
  streaming = false,
  providers = null,
  client = null,
  providerClientFactory = createProviderClient,
  onEvent = null,
} = {}) {
  const config = loadConfiguration({ root, providers, imported, workspace, env });
  if (agentId && !config.agents.some((agent) => agent.id === agentId)) {
    throw new CliError(`unknown agent "${agentId}"; known: ${config.agents.map((a) => a.id).join(", ")}`);
  }
  const chosen = selectModel({ providers: config.providers, platform: config.platform, requested: requestedModel, env });
  const providerClient = client ?? providerClientFactory({ providers: config.providers, env });

  // MORPHEUS's own tools are the MCP server's tools, called in-process. Namespacing them
  // `morpheus_*` keeps the policy action stable and matches what an OpenCode session sees.
  let memory = null;
  const getMemory = () => (memory ??= new MemoryStore(join(home, "memory", "morpheus.db")));
  const ownTools = createMcpTools(getMemory).map((tool) => ({ ...tool, name: `morpheus_${tool.name}` }));
  const tools = [...ownTools, ...createLocalTools({ workspace: config.workspace, env })];

  const mcp = {};
  const started = [];
  const warnings = [];
  if (withMcp && config.mcpServers) {
    const agent = config.agents.find((a) => a.id === agentId) ?? null;
    const rules = compileRuleset(config.policy, agent?.profile ?? null);
    for (const [name, server] of Object.entries(config.mcpServers.enabled)) {
      if (server.type !== "local") {
        warnings.push(`${name}: remote transport is not implemented by MORPHEUS's client; start it through OpenCode instead`);
        continue;
      }
      const expanded = {
        ...server,
        // Templates are expanded here because the config document is machine-independent.
        command: (server.command ?? []).map((part) => expandPath(part, homedir(), { workspace: config.workspace })),
        ...(server.roots ? { roots: server.roots.map((r) => expandPath(r, homedir(), { workspace: config.workspace })) } : {}),
      };
      try {
        const startedClient = createMcpClient({
          server: expanded,
          name,
          env,
          workspace: config.workspace,
          rules,
        });
        await startedClient.start();
        await startedClient.listTools();
        mcp[name] = startedClient;
        started.push(name);
      } catch (err) {
        warnings.push(`${name}: ${err.message}`);
      }
    }
  }

  const runtime = createRuntime({
    policy: config.policy,
    agents: config.agents,
    contract: config.contract,
    skills: config.skills,
    client: providerClient,
    tools,
    mcp,
    workspace: config.workspace,
    home,
    model: chosen.model,
    streaming,
    onEvent,
  });

  const close = () => {
    for (const each of Object.values(mcp)) {
      try {
        each.close();
      } catch {
        // A server that already exited has nothing to close.
      }
    }
    try {
      memory?.close();
    } catch {
      // Same: shutdown must not throw.
    }
  };

  return {
    runtime,
    client: providerClient,
    model: chosen.model,
    resolvedModel: chosen.resolved,
    modelSource: chosen.source,
    agentId,
    streaming,
    workspace: config.workspace,
    home,
    root: config.root,
    policy: config.policy,
    agents: config.agents,
    skills: config.skills,
    providers: config.providers,
    mcpServers: config.mcpServers,
    platform: config.platform,
    tools: tools.map((tool) => tool.name),
    mcpStarted: started,
    warnings,
    close,
  };
}
