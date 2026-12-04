// Builds an OpenCode configuration document for MORPHEUS.
//
// Key names follow OpenCode's v2 config schema (packages/schema/src/config.ts):
//   model, default_agent, permissions, agents, mcp.servers, skills, providers, commands
// Agents get no hardcoded model: they inherit OpenCode's selected model unless a model is
// supplied through `modelOverrides` (agent id -> "provider/model"). Providers are never
// hardcoded either; they come from config/providers/*.jsonc (see docs/PROVIDERS.md).
//
// Everything added by the OpenCode migration is optional. Called with only the original inputs
// this function produces exactly the config it produced before the migration.
import { compileRuleset, assertL3Intact, validatePolicy } from "../policy/engine.mjs";
import { toRuntimeProviders, validateRegistry } from "../providers/registry.mjs";
import { toRuntimeServers, loadServers } from "../mcp/config.mjs";
import { resolveCommands } from "./sources.mjs";
import { PLUGIN_KEY, validatePlugins, expandPluginList } from "./plugins.mjs";

const PLATFORM_PASSTHROUGH = ["update", "share", "formatter", "lsp", "snapshots", "compaction", "watcher", "tool_output", "media", "experimental"];

export function buildConfig({
  policy,
  agents,
  contract,
  mcpCommand,
  skillsPaths = [],
  modelOverrides = {},
  home,
  userHome = home,       // OS user home, used to expand {home} in imported MCP server paths
  workspace = null,      // project root, used to expand {workspace} in MCP server roots
  defaultAgent = "supreme-leader",
  // Migration additions, all optional:
  providers = null,      // provider definitions (array) from config/providers/*.jsonc
  mcpServers = null,     // { all, enabled, disabled } from src/mcp/config.mjs, or a raw { servers } doc
  platform = null,       // config/platform.jsonc contents
  commands = null,       // config/commands.jsonc contents
  plugins = null,        // per-build plugins from --plugin (opt-in: only added when passed); the runtime never reads them
}) {
  validatePolicy(policy);
  if (!agents.some((a) => a.id === defaultAgent)) throw new Error(`default agent "${defaultAgent}" is not defined`);

  const globalRules = compileRuleset(policy, null);
  assertL3Intact(policy, globalRules, "global");

  const agentConfig = {};
  for (const agent of agents) {
    const permissions = compileRuleset(policy, agent.profile);
    assertL3Intact(policy, permissions, `agent ${agent.id}`);
    const model = modelOverrides[agent.id] ?? agent.model;
    agentConfig[agent.id] = {
      description: agent.description,
      mode: agent.mode,
      ...(agent.steps ? { steps: agent.steps } : {}),
      ...(agent.color ? { color: agent.color } : {}),
      ...(model ? { model } : {}),
      system: contract ? `${agent.prompt}\n\n${contract}` : agent.prompt,
      permissions,
    };
  }

  const morpheusServer = { type: "local", command: mcpCommand, environment: { MORPHEUS_HOME: home } };
  // MORPHEUS_HOME locates MORPHEUS state; `{home}` in an imported server means the OS user home.
  // They are different directories and must not be conflated: the filesystem server in the
  // source reached the user's home, not a MORPHEUS data directory.
  const servers = mcpServers
    ? toRuntimeServers("all" in mcpServers ? mcpServers : loadServers(mcpServers, { reserved: ["morpheus"] }), { home: userHome, workspace, morpheus: morpheusServer })
    : { morpheus: morpheusServer };
  // An unexpanded {workspace} would hand the filesystem server a literal "{workspace}" root.
  for (const [name, server] of Object.entries(servers)) {
    if (server.command?.some((part) => part.includes("{workspace}"))) {
      throw new Error(`mcp server "${name}": {workspace} is not configured; pass workspace to buildConfig`);
    }
  }

  // Plugins are declared in platform.jsonc or per build, and only reach the OpenCode host. Each
  // source is validated on its own, so a scalar there is an error rather than a spread of
  // characters; a declaration present in both places is emitted once.
  const declaredPlugins = [
    ...new Set([...expandPluginList(validatePlugins(platform?.[PLUGIN_KEY] ?? []), home), ...expandPluginList(validatePlugins(plugins ?? []), home)]),
  ];
  const pluginBlock = declaredPlugins.length ? { [PLUGIN_KEY]: declaredPlugins } : {};

  const providerBlock = providers ? toRuntimeProviders(validateRegistry(providers)) : null;
  const { commands: resolvedCommands } = resolveCommands(commands, Object.keys(agentConfig));
  const settings = {};
  for (const key of PLATFORM_PASSTHROUGH) {
    if (platform?.[key] !== undefined) settings[key] = platform[key];
  }

  return {
    // The default model is a user preference from the source configuration, not a MORPHEUS
    // invention, and per-agent models remain unset unless overridden at build time.
    ...(platform?.model ? { model: platform.model } : {}),
    default_agent: defaultAgent,
    permissions: globalRules,
    agents: agentConfig,
    mcp: { servers },
    skills: skillsPaths,
    ...(providerBlock && Object.keys(providerBlock).length ? { providers: providerBlock } : {}),
    ...pluginBlock,
    ...(resolvedCommands ? { commands: resolvedCommands } : {}),
    ...settings,
  };
}
