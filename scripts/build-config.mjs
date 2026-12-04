#!/usr/bin/env node
// Usage: node scripts/build-config.mjs [--out dist/opencode.jsonc] [--home ~/.config/morpheus]
//        [--model agent-id=provider/model ...] [--imported] [--no-sources]
//        [--plugin <spec>]             optional OpenCode plugin, repeatable (per-build; see docs/EXTERNAL_SOURCES.md);
//                                       the OpenCode host loads it, `morpheus run` never does
//        [--workspace <project root>]   expands {workspace} in MCP server roots
//                                       (default: $MORPHEUS_WORKSPACE, else this repository)
//
// --imported     also include the two agents migrated from the OpenCode configuration
//                (code-reviewer, web-researcher). Off by default: the five Ultimates are the
//                shipped set.
// --no-sources   build the pre-migration config only (no providers, MCP servers, settings,
//                commands). Useful for comparing or bisecting a failure.
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, resolve, join } from "node:path";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";
import { loadAgents, loadContract } from "../src/agents/load.mjs";
import { buildConfig } from "../src/config/build-config.mjs";
import { loadAllSources, resolveCommands } from "../src/config/sources.mjs";
import { discoverSkills, summarize, skillPaths } from "../src/skills/registry.mjs";
import { parseJsonc } from "../src/config/jsonc.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const has = (name) => args.includes(name);
const flag = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const models = {};
const plugins = [];
args.forEach((a, i) => {
  if (a === "--model") {
    const [id, ...rest] = (args[i + 1] ?? "").split("=");
    if (!id || rest.length === 0) throw new Error("--model expects agent-id=provider/model");
    models[id] = rest.join("=");
  }
  if (a === "--plugin") {
    const spec = args[i + 1];
    if (!spec) throw new Error("--plugin expects a package spec (e.g. opencode-mem@latest) or a {morpheusHome}/... plugin directory");
    plugins.push(spec);
  }
});

const out = resolve(flag("--out") ?? join(root, "dist", "opencode.jsonc"));
const home = resolve(flag("--home") ?? join(homedir(), ".config", "morpheus"));
const workspace = resolve(flag("--workspace") ?? process.env.MORPHEUS_WORKSPACE ?? root);
const policy = JSON.parse(readFileSync(join(root, "policy", "permissions.json"), "utf8"));
const coreAgents = loadAgents(join(root, "agents"));
const sources = has("--no-sources") ? { providers: null, mcpServers: null, platform: null, commands: null, importedAgents: [] } : loadAllSources(root, { imported: has("--imported") });

const agents = [...coreAgents, ...sources.importedAgents];
const ids = new Set(agents.map((a) => a.id));
if (ids.size !== agents.length) throw new Error("duplicate agent id among core and imported agents");

const config = buildConfig({
  policy,
  agents,
  contract: loadContract(join(root, "agents")),
  mcpCommand: ["node", "--no-warnings=ExperimentalWarning", join(root, "src", "mcp", "server.mjs")],
  skillsPaths: skillPaths({ root, home }),
  modelOverrides: models,
  home,
  userHome: homedir(),
  workspace,
  providers: sources.providers,
  mcpServers: sources.mcpServers,
  platform: sources.platform,
  commands: sources.commands,
  plugins,
});

// Validate the skill tree as part of every build, so a broken skill fails the build rather than
// failing silently at task time.
const manifest = parseJsonc(readFileSync(join(root, "skills", "manifest.json"), "utf8"), "skills/manifest.json");
const { skills } = discoverSkills(join(root, "skills"), { manifest });

mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, JSON.stringify(config, null, 2) + "\n");

const serverNames = Object.keys(config.mcp.servers);
const providerNames = Object.keys(config.providers ?? {});
const { unresolved } = resolveCommands(sources.commands, [...ids]);
console.log(`wrote ${out}`);
console.log(`  agents:     ${agents.length}${sources.importedAgents.length ? ` (${sources.importedAgents.length} imported)` : ""}`);
console.log(`  rules:      ${config.permissions.length} global`);
console.log(`  providers:  ${providerNames.length ? providerNames.join(", ") : "none (runtime built-ins only)"}`);
console.log(`  mcp:        ${serverNames.length} server(s): ${serverNames.join(", ")}`);
console.log(`  skills:     ${skills.length} discovered (${summarize(skills).filter((s) => s.origin === "imported").length} imported)`);
console.log(`  plugins:    ${(config.plugins ?? []).map((entry) => (typeof entry === "string" ? entry : entry.package)).join(", ") || "none (not declared)"}`);
for (const s of summarize(skills)) {
  if (s.missingReferences.length) console.log(`  warning:    skill "${s.name}" references missing resource(s): ${s.missingReferences.join(", ")}`);
}
for (const u of unresolved) console.log(`  note:       command "${u.command}" targets agent "${u.agent}", which is not built; it will run under the default agent`);
