// Loads the MORPHEUS configuration sources from disk and validates them.
//
// Sources (all optional, so a checkout without them still builds the original config):
//   config/providers/*.jsonc    provider + model definitions (files starting with "_" are skipped)
//   config/mcp/servers.jsonc    imported MCP servers, merged beside MORPHEUS's own
//   config/platform.jsonc       portable runtime settings
//   config/commands.jsonc       custom commands
//   config/imported-agents/*.md additional agents (opt-in: `--imported`)
//
// Every file is .jsonc so it can carry provenance comments; comments are stripped by
// src/config/jsonc.mjs. Nothing here reads a secret value or spawns a process.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseJsonc } from "./jsonc.mjs";
import { validateRegistry, parseModelRef } from "../providers/registry.mjs";
import { loadServers } from "../mcp/config.mjs";
import { parseAgent } from "../agents/load.mjs";

export class SourceError extends Error {
  constructor(message) {
    super(message);
    this.name = "SourceError";
  }
}

const PLATFORM_KEYS = ["model", "update", "share", "formatter", "lsp", "snapshots", "compaction", "watcher", "tool_output", "media", "experimental", "plugins"];
const COMMAND_KEYS = ["description", "agent", "template", "model", "subtask"];
const NAME_RE = /^[a-z][a-z0-9-]*$/;

function readJsonc(path) {
  if (!existsSync(path)) return null;
  return parseJsonc(readFileSync(path, "utf8"), path);
}

/** Provider definitions, validated as a registry. Returns null when the folder is absent/empty. */
export function loadProviders(root) {
  const dir = join(root, "config", "providers");
  if (!existsSync(dir)) return null;
  const files = readdirSync(dir)
    .filter((f) => f.endsWith(".jsonc") && !f.startsWith("_"))
    .sort();
  const providers = files.map((file) => {
    const doc = readJsonc(join(dir, file));
    if (!doc) throw new SourceError(`${file}: empty provider file`);
    return doc;
  });
  if (providers.length === 0) return null;
  validateRegistry(providers);
  return providers;
}

/** Imported MCP servers, validated. Returns null when the file is absent. */
export function loadMcpServers(root) {
  const doc = readJsonc(join(root, "config", "mcp", "servers.jsonc"));
  if (!doc) return null;
  return loadServers(doc, { reserved: ["morpheus"] });
}

/** Portable runtime settings, validated. Returns null when the file is absent. */
export function loadPlatform(root) {
  const doc = readJsonc(join(root, "config", "platform.jsonc"));
  if (!doc) return null;
  for (const key of Object.keys(doc)) {
    if (!PLATFORM_KEYS.includes(key)) throw new SourceError(`config/platform.jsonc: unknown key "${key}"`);
  }
  if (doc.model !== undefined) {
    parseModelRef(doc.model); // throws with a clear message when malformed
    if (doc.model.length > 200) throw new SourceError("config/platform.jsonc: model reference is too long");
  }
  for (const key of ["formatter", "lsp", "snapshots"]) {
    if (doc[key] !== undefined && typeof doc[key] !== "boolean") throw new SourceError(`config/platform.jsonc: ${key} must be a boolean`);
  }
  for (const key of ["compaction", "watcher", "tool_output", "media", "experimental"]) {
    if (doc[key] !== undefined && (typeof doc[key] !== "object" || doc[key] === null || Array.isArray(doc[key]))) {
      throw new SourceError(`config/platform.jsonc: ${key} must be an object`);
    }
  }
  // Entries themselves are validated by validatePlugins when the config is built; here a scalar is
  // refused so it cannot be spread into one declaration per character.
  if (doc.plugins !== undefined && !Array.isArray(doc.plugins)) {
    throw new SourceError("config/platform.jsonc: plugins must be an array");
  }
  return doc;
}

/** Custom commands, validated. Returns null when the file is absent. */
export function loadCommands(root) {
  const doc = readJsonc(join(root, "config", "commands.jsonc"));
  if (!doc) return null;
  for (const [name, command] of Object.entries(doc)) {
    if (!NAME_RE.test(name)) throw new SourceError(`config/commands.jsonc: invalid command name "${name}"`);
    if (typeof command !== "object" || command === null) throw new SourceError(`config/commands.jsonc: ${name} must be an object`);
    for (const key of Object.keys(command)) {
      if (!COMMAND_KEYS.includes(key)) throw new SourceError(`config/commands.jsonc: ${name}: unknown key "${key}"`);
    }
    if (typeof command.template !== "string" || !command.template.trim()) {
      throw new SourceError(`config/commands.jsonc: ${name}: template is required`);
    }
    if (command.agent !== undefined && typeof command.agent !== "string") {
      throw new SourceError(`config/commands.jsonc: ${name}: agent must be a string`);
    }
  }
  return doc;
}

/**
 * Extra agent definitions imported from OpenCode. Opt-in: they are loaded only when the caller
 * asks for them (`--imported`), so the five Ultimates stay the shipped default.
 */
export function loadImportedAgents(root) {
  const dir = join(root, "config", "imported-agents");
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".md"))
    .sort()
    .map((file) => parseAgent(readFileSync(join(dir, file), "utf8"), `config/imported-agents/${file}`));
}

/** Load everything at once. */
export function loadAllSources(root, { imported = false } = {}) {
  return {
    providers: loadProviders(root),
    mcpServers: loadMcpServers(root),
    platform: loadPlatform(root),
    commands: loadCommands(root),
    importedAgents: imported ? loadImportedAgents(root) : [],
  };
}

/** Drop a command's `agent` field when that agent is not present, instead of leaving a dangling ref. */
export function resolveCommands(commands, agentIds) {
  if (!commands) return { commands: null, unresolved: [] };
  const unresolved = [];
  const resolved = {};
  for (const [name, command] of Object.entries(commands)) {
    const entry = { ...command };
    if (entry.agent && !agentIds.includes(entry.agent)) {
      unresolved.push({ command: name, agent: entry.agent });
      delete entry.agent; // the template still runs, under the session's default agent
    }
    resolved[name] = entry;
  }
  return { commands: resolved, unresolved };
}
