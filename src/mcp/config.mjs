// MORPHEUS MCP configuration.
//
// The generated config previously contained exactly one server (MORPHEUS's own). This module
// makes imported MCP servers first-class: validated definitions, local and remote transports,
// environment-variable references only, `disabled` respected, and Windows spawn shims adapted to
// a portable form instead of copied.
//
// Pure logic, no I/O, no process spawning: nothing here executes an imported command. Activation
// is the runtime's job and stays subject to the permission engine.

export class McpConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = "McpConfigError";
  }
}

const NAME_RE = /^[a-z][a-z0-9-]*$/;
const ENV_KEY_RE = /^[A-Z][A-Z0-9_]*$/;
const ENV_REF_RE = /^\{env:([A-Z][A-Z0-9_]*)\}$/;
const SERVER_KEYS = ["type", "url", "command", "environment", "disabled", "description", "timeout", "headers", "roots", "provenance"];
const TYPES = ["local", "remote"];

// The filesystem server is the one imported server whose arguments widen the agent's reach
// beyond the workspace. It is recognised by package name so the allowlist rule cannot be
// bypassed by renaming the server key.
const FILESYSTEM_SERVER_RE = /@modelcontextprotocol\/server-filesystem/;
const ROOT_TEMPLATES = ["{workspace}", "{home}"];

// Shell wrappers that make a spawn command host-specific. The runtime resolves the executable
// itself, so these are adapted away rather than executed through a second shell.
const SHELL_WRAPPERS = ["cmd", "cmd.exe", "sh", "bash", "zsh", "powershell", "powershell.exe", "pwsh"];

const SECRET_SHAPES = [
  /sk-[A-Za-z0-9_-]{16,}/,
  /sk-or-v1-[A-Za-z0-9]{16,}/,
  /Bearer\s+[A-Za-z0-9._-]{16,}/,
  /AKIA[0-9A-Z]{16}/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
];

function assertKeys(obj, allowed, where) {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) throw new McpConfigError(`${where}: unknown key "${key}"`);
  }
}

/** Path templates used by migrated configs; each expands per machine. */
export function expandPath(value, home, { workspace } = {}) {
  if (typeof value !== "string") return value;
  return value.replaceAll("{home}", home).replaceAll("{workspace}", workspace ?? "{workspace}");
}

/**
 * Validate the roots allowlist of a filesystem server.
 * `{home}` on its own is refused: it reproduces the source configuration's behaviour of exposing
 * the entire home directory, which the audit brief explicitly forbids as a default.
 */
function validateRoots(roots, where) {
  if (!Array.isArray(roots) || roots.length === 0) {
    throw new McpConfigError(`${where}: a filesystem server needs an explicit roots allowlist (e.g. ["{workspace}"])`);
  }
  for (const root of roots) {
    if (typeof root !== "string" || !root.trim()) throw new McpConfigError(`${where}: every root must be a non-empty string`);
    if (root === "{home}" || root === "{home}/" || root === "~" || root === "/" || /^[A-Za-z]:\\?$/.test(root)) {
      throw new McpConfigError(`${where}: root "${root}" exposes an entire home/filesystem; list the specific workspace or subdirectory instead`);
    }
    if (root.includes("PLACEHOLDER")) throw new McpConfigError(`${where}: root "${root}" is an unresolved placeholder`);
    const templated = ROOT_TEMPLATES.some((t) => root.startsWith(t));
    if (!templated && !root.startsWith("/") && !/^[A-Za-z]:[\\/]/.test(root)) {
      throw new McpConfigError(`${where}: root "${root}" must be absolute or start with {workspace}/{home}`);
    }
  }
  return [...roots];
}

/**
 * Strip a Windows/POSIX shell wrapper from a spawn command.
 * ["cmd","/c","npx","-y","x"] -> ["npx","-y","x"]; a wrapper without a target is an error.
 */
export function adaptCommand(command, where = "command") {
  if (!Array.isArray(command) || command.length === 0) throw new McpConfigError(`${where}: command must be a non-empty array`);
  for (const part of command) {
    if (typeof part !== "string" || !part.trim()) throw new McpConfigError(`${where}: every command entry must be a non-empty string`);
  }
  const first = command[0].toLowerCase();
  if (SHELL_WRAPPERS.includes(first)) {
    // cmd /c <argv...> ; sh -c "<line>"
    const rest = command.slice(1);
    const flagIndex = rest.findIndex((p) => /^\/c$/i.test(p) || p === "-c");
    if (flagIndex < 0) {
      throw new McpConfigError(`${where}: "${command[0]}" must be followed by /c or -c, or be replaced by the direct executable`);
    }
    const target = rest.slice(flagIndex + 1);
    if (target.length === 0) throw new McpConfigError(`${where}: shell wrapper has no command to run`);
    if (target.length === 1 && /\s/.test(target[0])) {
      throw new McpConfigError(`${where}: "${command[0]} -c" takes a shell line, which cannot be adapted safely; use the direct argv form`);
    }
    return target;
  }
  return [...command];
}

function assertNoSecret(value, where) {
  for (const re of SECRET_SHAPES) {
    if (re.test(String(value))) throw new McpConfigError(`${where}: looks like an inline credential; use an {env:VAR} reference`);
  }
}

/** Validate one server definition; returns a normalized copy. */
export function validateServer(name, server, { reserved = [] } = {}) {
  const where = `mcp.servers.${name}`;
  if (typeof name !== "string" || !NAME_RE.test(name)) throw new McpConfigError(`invalid MCP server name "${name}" (${NAME_RE})`);
  if (reserved.includes(name)) throw new McpConfigError(`${where}: name is reserved by MORPHEUS`);
  if (typeof server !== "object" || server === null || Array.isArray(server)) throw new McpConfigError(`${where}: definition must be an object`);
  assertKeys(server, SERVER_KEYS, where);
  if (!TYPES.includes(server.type)) throw new McpConfigError(`${where}: type must be one of ${TYPES.join(", ")}`);
  if (server.disabled !== undefined && typeof server.disabled !== "boolean") throw new McpConfigError(`${where}: disabled must be a boolean`);
  if (server.timeout !== undefined && (!Number.isInteger(server.timeout) || server.timeout < 1)) {
    throw new McpConfigError(`${where}: timeout must be a positive integer (ms)`);
  }

  const normalized = { type: server.type, ...(server.description ? { description: server.description } : {}) };
  if (server.type === "local") {
    if (server.url) throw new McpConfigError(`${where}: a local server must not define url`);
    normalized.command = adaptCommand(server.command, `${where}.command`);
  } else {
    if (server.command) throw new McpConfigError(`${where}: a remote server must not define command`);
    let parsed;
    try {
      parsed = new URL(server.url);
    } catch {
      throw new McpConfigError(`${where}: url "${server.url}" is not valid`);
    }
    const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname);
    if (!(parsed.protocol === "https:" || (parsed.protocol === "http:" && loopback))) {
      throw new McpConfigError(`${where}: only https (or http on loopback) urls are allowed`);
    }
    assertNoSecret(server.url, `${where}.url`);
    normalized.url = server.url;
  }

  if (server.environment !== undefined) {
    if (typeof server.environment !== "object" || server.environment === null || Array.isArray(server.environment)) {
      throw new McpConfigError(`${where}: environment must be an object`);
    }
    normalized.environment = {};
    for (const [key, value] of Object.entries(server.environment)) {
      if (!ENV_KEY_RE.test(key)) throw new McpConfigError(`${where}.environment.${key}: invalid variable name`);
      const match = ENV_REF_RE.exec(String(value));
      if (!match) {
        throw new McpConfigError(`${where}.environment.${key}: value must be an {env:VAR} reference, not a literal`);
      }
      normalized.environment[key] = value;
    }
  }
  if (server.headers !== undefined) {
    if (typeof server.headers !== "object" || server.headers === null) throw new McpConfigError(`${where}: headers must be an object`);
    normalized.headers = {};
    for (const [key, value] of Object.entries(server.headers)) {
      if (typeof value !== "string") throw new McpConfigError(`${where}.headers.${key} must be a string`);
      assertNoSecret(value, `${where}.headers.${key}`);
      normalized.headers[key] = value;
    }
  }
  if (server.timeout !== undefined) normalized.timeout = server.timeout;
  if (server.roots !== undefined) {
    if (server.type !== "local") throw new McpConfigError(`${where}: only a local server may define roots`);
    normalized.roots = validateRoots(server.roots, `${where}.roots`);
  }
  // A filesystem server must carry an allowlist. Its roots replace any bare path in the command,
  // so the reachable tree is the one declared here and nothing else.
  if (server.type === "local" && server.command.some((part) => FILESYSTEM_SERVER_RE.test(part))) {
    if (normalized.roots === undefined) {
      throw new McpConfigError(`${where}: the filesystem MCP server must declare roots; it must not inherit the whole home directory`);
    }
    normalized.command = normalized.command.filter((part) => !ROOT_TEMPLATES.some((t) => part === t) && part !== "~");
  }
  normalized.disabled = server.disabled === true;
  return normalized;
}

/**
 * Validate a whole document.
 * Returns { enabled, disabled, all } where `all` keeps every definition (disabled ones included,
 * so the config documents them) and `enabled` holds only what may actually start.
 */
export function loadServers(doc, { reserved = ["morpheus"] } = {}) {
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) throw new McpConfigError("mcp document must be an object");
  for (const key of Object.keys(doc)) {
    if (key !== "servers") throw new McpConfigError(`mcp document: unknown key "${key}"`);
  }
  if (!doc.servers || typeof doc.servers !== "object" || Array.isArray(doc.servers)) {
    throw new McpConfigError("mcp.servers must be an object map");
  }
  const all = {};
  for (const [name, server] of Object.entries(doc.servers)) all[name] = validateServer(name, server, { reserved });
  const enabled = Object.fromEntries(Object.entries(all).filter(([, s]) => !s.disabled));
  const disabled = Object.fromEntries(Object.entries(all).filter(([, s]) => s.disabled));
  return { all, enabled, disabled };
}

/**
 * Compile to the runtime's mcp.servers block. Disabled servers are emitted with disabled:true so
 * they stay documented and inactive; they are never started implicitly.
 */
export function toRuntimeServers({ all }, { home, morpheus, workspace } = {}) {
  const out = {};
  if (morpheus) out.morpheus = morpheus;
  for (const [name, server] of Object.entries(all ?? {})) {
    const entry = { type: server.type };
    if (server.type === "local") {
      const base = server.command.map((part) => expandPath(part, home, { workspace }));
      entry.command = server.roots ? [...base, ...server.roots.map((r) => expandPath(r, home, { workspace }))] : base;
    } else entry.url = server.url;
    if (server.environment) entry.environment = { ...server.environment };
    if (server.headers) entry.headers = { ...server.headers };
    if (server.timeout) entry.timeout = server.timeout;
    if (server.disabled) entry.disabled = true;
    out[name] = entry;
  }
  return out;
}

/** Safe summary for reports: no values, only shapes and credential variable names. */
export function summarizeServers({ all }) {
  return Object.entries(all ?? {}).map(([name, server]) => ({
    name,
    type: server.type,
    target: server.type === "local" ? server.command.join(" ") : server.url,
    roots: server.roots ?? null,
    credentials: Object.keys(server.environment ?? {}),
    enabled: !server.disabled,
  }));
}
