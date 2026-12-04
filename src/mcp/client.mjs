// MORPHEUS MCP client.
//
// src/mcp/server.mjs exposes MORPHEUS *as* an MCP server. This is the other direction: it starts
// an imported MCP server, performs the handshake, lists its tools and calls them — with the
// permission engine in front of every call.
//
// What the audit required and this implements:
//   - transport: stdio, newline-delimited JSON-RPC 2.0 (the transport every migrated server uses)
//   - lifecycle: spawn, initialize, list, call, close; a server that exits rejects in-flight calls
//   - environment: only an allowlist of host variables is inherited plus the server's declared
//     {env:VAR} references. A third-party server does not receive MORPHEUS's entire environment.
//   - connection errors: a missing executable, an early exit and a handshake timeout are distinct,
//     actionable errors
//   - disabled servers: refused here as well as in the loader, so no path can start one
//   - permission: `callTool` evaluates the compiled ruleset; a non-allow decision without an
//     explicit approval throws instead of running the tool
//   - filesystem reach: a server with `roots` cannot be asked about a path outside them
import { spawn as nodeSpawn } from "node:child_process";
import { existsSync } from "node:fs";
import { isAbsolute, resolve as resolvePath } from "node:path";
import { evaluate } from "../policy/engine.mjs";

export class McpClientError extends Error {
  constructor(message, options = {}) {
    super(message);
    this.name = "McpClientError";
    this.code = options.code ?? "mcp-error";
  }
}

export class McpConnectionError extends McpClientError {
  constructor(message, options) {
    super(message, { ...options, code: "mcp-connection" });
    this.name = "McpConnectionError";
  }
}

export class McpTimeoutError extends McpClientError {
  constructor(message, options) {
    super(message, { ...options, code: "mcp-timeout" });
    this.name = "McpTimeoutError";
  }
}

export class McpApprovalRequired extends McpClientError {
  constructor(message, { effect, tool } = {}) {
    super(message, { code: "mcp-approval-required" });
    this.name = "McpApprovalRequired";
    this.effect = effect;
    this.tool = tool;
  }
}

export const PROTOCOL_VERSION = "2025-06-18";

// Variables a child process needs to run at all. Deliberately NOT process.env wholesale: an
// imported server must not receive every credential the shell happens to export.
const BASE_ENV = [
  "PATH", "Path", "HOME", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "TMPDIR", "TEMP", "TMP",
  "SystemRoot", "windir", "COMSPEC", "PATHEXT", "LANG", "LC_ALL", "LC_CTYPE", "TERM",
  "APPDATA", "LOCALAPPDATA", "PROGRAMFILES", "PROGRAMFILES(X86)", "PROGRAMDATA",
];

const ENV_REF_RE = /^\{env:([A-Z][A-Z0-9_]*)\}$/;
const ABSOLUTE_PATH_RE = /^([A-Za-z]:[\\/]|\/|~[\\/])/;

/** Build the child environment: host basics plus resolved declared references. */
export function resolveChildEnvironment(declared = {}, env = process.env) {
  const child = {};
  for (const key of BASE_ENV) if (env[key] !== undefined) child[key] = env[key];
  const resolved = {};
  const missing = [];
  for (const [key, value] of Object.entries(declared ?? {})) {
    const match = ENV_REF_RE.exec(String(value));
    if (!match) throw new McpClientError(`environment.${key}: expected an {env:VAR} reference`);
    const found = env[match[1]];
    if (typeof found !== "string" || found === "") {
      missing.push(match[1]);
      continue;
    }
    resolved[key] = found;
  }
  if (missing.length) {
    throw new McpConnectionError(`missing credential variable(s): ${[...new Set(missing)].join(", ")}; the server was not started`);
  }
  return { ...child, ...resolved };
}

/**
 * Reject a path that leaves a declared allowlist.
 * Used for the filesystem server so its tools cannot wander out of the workspace roots.
 */
export function assertInsideRoots(roots, candidate, { cwd } = {}) {
  if (!Array.isArray(roots) || roots.length === 0) return candidate;
  if (typeof candidate !== "string" || !candidate.trim()) return candidate;
  const absolute = isAbsolute(candidate) ? candidate : resolvePath(cwd ?? process.cwd(), candidate);
  const normalized = absolute.replaceAll("\\", "/").toLowerCase();
  const inside = roots.some((root) => {
    const r = String(root).replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();
    return normalized === r || normalized.startsWith(`${r}/`);
  });
  if (!inside) {
    throw new McpClientError(`path "${candidate}" is outside the server's allowlist (${roots.join(", ")})`, { code: "mcp-path-denied" });
  }
  return absolute;
}

function pathArguments(args) {
  const out = [];
  for (const [key, value] of Object.entries(args ?? {})) {
    if (typeof value === "string") {
      if (/path|file|dir|root|folder/i.test(key) || ABSOLUTE_PATH_RE.test(value)) out.push(value);
    } else if (Array.isArray(value)) {
      for (const item of value) if (typeof item === "string" && ABSOLUTE_PATH_RE.test(item)) out.push(item);
    }
  }
  return out;
}

/**
 * Start an MCP server and return a client.
 * @param {object} options
 * @param {object} options.server  a validated server definition ({type, command|url, environment, roots})
 * @param {string} options.name    the server key, used for tool namespacing and the policy action
 */
export function createMcpClient({
  server,
  name,
  env = process.env,
  cwd,
  workspace,
  rules = null,
  timeoutMs = 15000,
  maxBufferBytes = 4 * 1024 * 1024,
  spawnImpl = nodeSpawn,
  commandExists = existsSync,
} = {}) {
  if (!server || typeof server !== "object") throw new McpClientError("createMcpClient needs a server definition");
  if (!name) throw new McpClientError("createMcpClient needs the server name");
  if (server.disabled) throw new McpClientError(`MCP server "${name}" is disabled; enable it explicitly before starting it`);
  if (server.type !== "local") {
    throw new McpClientError(`MCP server "${name}" is remote; only stdio transport is implemented by this client`);
  }
  const command = server.command ?? [];
  if (!Array.isArray(command) || command.length === 0) throw new McpClientError(`MCP server "${name}" has no command`);
  const childEnv = resolveChildEnvironment(server.environment, env);

  let child = null;
  let buffer = "";
  let nextId = 1;
  let stderrTail = "";
  const pending = new Map();
  const notifications = [];
  let toolsCache = null;
  let closed = false;
  let state = "idle";

  const failPending = (error) => {
    for (const [, entry] of pending) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    pending.clear();
  };

  const onLine = (line) => {
    if (!line.trim()) return;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      // A server that writes non-protocol text to stdout is broken but not fatal.
      stderrTail = (stderrTail + `\n[stdout] ${line}`).slice(-2000);
      return;
    }
    if (message.id !== undefined && pending.has(message.id)) {
      const entry = pending.get(message.id);
      pending.delete(message.id);
      clearTimeout(entry.timer);
      if (message.error) entry.reject(new McpClientError(`${entry.method}: ${message.error.message ?? "error"}`, { code: String(message.error.code ?? "mcp-error") }));
      else entry.resolve(message.result);
      return;
    }
    notifications.push(message);
    if (notifications.length > 50) notifications.shift();
  };

  const request = (method, params) => {
    if (closed) return Promise.reject(new McpConnectionError(`MCP server "${name}" is closed`));
    const id = nextId++;
    const payload = JSON.stringify({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new McpTimeoutError(`MCP server "${name}": ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer, method });
      child.stdin.write(payload + "\n", (err) => {
        if (!err) return;
        pending.delete(id);
        clearTimeout(timer);
        reject(new McpConnectionError(`MCP server "${name}": cannot write to stdin (${err.message})`));
      });
    });
  };

  const notify = (method, params) => {
    if (closed || !child) return;
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, ...(params === undefined ? {} : { params }) }) + "\n");
  };

  async function start() {
    if (state !== "idle") throw new McpClientError(`MCP server "${name}" was already started (state ${state})`);
    state = "starting";
    // A missing executable is the most common failure; name it before spawn throws ENOENT.
    const executable = command[0];
    if (executable.includes("/") || executable.includes("\\") || /^[A-Za-z]:/.test(executable)) {
      if (!commandExists(executable)) throw new McpConnectionError(`MCP server "${name}": executable "${executable}" not found`);
    }
    try {
      child = spawnImpl(executable, command.slice(1), {
        stdio: ["pipe", "pipe", "pipe"],
        env: childEnv,
        cwd: cwd ?? workspace ?? process.cwd(),
        shell: false,
        windowsHide: true,
      });
    } catch (err) {
      state = "failed";
      throw new McpConnectionError(`MCP server "${name}" could not start: ${err.message}`, { cause: err });
    }

    child.on("error", (err) => {
      state = "failed";
      failPending(new McpConnectionError(`MCP server "${name}" failed: ${err.message}`, { cause: err }));
    });
    child.on("exit", (code, signal) => {
      const wasClosed = closed;
      closed = true;
      state = wasClosed ? "closed" : "exited";
      const detail = stderrTail.trim().split("\n").slice(-3).join(" | ");
      failPending(
        new McpConnectionError(
          `MCP server "${name}" exited (code ${code}${signal ? `, signal ${signal}` : ""})` +
            `${detail ? `; stderr: ${detail}` : ""}`,
          { code: "mcp-exited" },
        ),
      );
    });
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      buffer += chunk;
      if (buffer.length > maxBufferBytes) {
        buffer = "";
        failPending(new McpConnectionError(`MCP server "${name}": output exceeded ${maxBufferBytes} bytes`));
        return;
      }
      let index;
      while ((index = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        onLine(line);
      }
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      stderrTail = (stderrTail + chunk).slice(-2000);
    });
    child.stdin.on("error", () => {
      // EPIPE after an exit is reported through the exit handler.
    });

    const result = await request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "morpheus", version: "0.2.0" },
    });
    notify("notifications/initialized");
    state = "ready";
    return result;
  }

  async function listTools({ refresh = false } = {}) {
    if (toolsCache && !refresh) return toolsCache;
    if (state !== "ready") throw new McpConnectionError(`MCP server "${name}" is not ready (state ${state})`);
    const result = await request("tools/list", {});
    toolsCache = (result?.tools ?? []).map((tool) => ({
      // Namespaced so two servers cannot shadow each other, and so the policy can name them.
      name: `${name}_${tool.name}`,
      rawName: tool.name,
      server: name,
      description: tool.description ?? "",
      inputSchema: tool.inputSchema ?? { type: "object", properties: {} },
    }));
    return toolsCache;
  }

  /** Permission decision for one tool call, using the same engine as everything else. */
  function decide(toolName, args) {
    if (!rules) return { effect: "ask", reason: "no ruleset supplied" };
    const firstPath = pathArguments(args)[0];
    const resource = firstPath ?? "*";
    const result = evaluate(rules, {
      action: `${name}_${toolName}`,
      resource,
      workspace,
    });
    return { effect: result.effect, decisions: result.decisions };
  }

  async function callTool(toolName, args = {}, { approved = false, signal } = {}) {
    if (state !== "ready") throw new McpConnectionError(`MCP server "${name}" is not ready (state ${state})`);
    const tools = await listTools();
    const tool = tools.find((t) => t.name === toolName || t.rawName === toolName);
    if (!tool) throw new McpClientError(`MCP server "${name}" has no tool "${toolName}"`);

    const decision = decide(tool.rawName, args);
    // Approval relaxes "ask". It must never relax "deny": that is the difference between a
    // prompt and a policy.
    if (decision.effect === "deny") {
      throw new McpClientError(`tool "${tool.name}" is denied by policy`, { code: "mcp-denied" });
    }
    if (decision.effect === "ask" && !approved) {
      throw new McpApprovalRequired(
        `tool "${tool.name}" requires approval (ask${decision.reason ? `: ${decision.reason}` : ""})`,
        { effect: decision.effect, tool: tool.name },
      );
    }
    // Reach control is applied after approval: approval does not widen the allowlist.
    if (server.roots) {
      for (const value of pathArguments(args)) assertInsideRoots(server.roots, value, { cwd });
    }
    if (signal?.aborted) throw new McpClientError(`MCP server "${name}": call aborted`);

    const result = await request("tools/call", { name: tool.rawName, arguments: args });
    return {
      tool: tool.name,
      isError: result?.isError === true,
      content: result?.content ?? [],
      text: (result?.content ?? [])
        .filter((part) => part?.type === "text")
        .map((part) => part.text)
        .join("\n"),
      structured: result?.structuredContent ?? null,
      decision: decision.effect,
    };
  }

  function close() {
    if (closed) return;
    closed = true;
    state = "closed";
    failPending(new McpConnectionError(`MCP server "${name}" was closed`));
    try {
      child?.stdin.end();
    } catch {
      // already gone
    }
    // Give in-flight output a moment, then terminate. Never leave an orphan server.
    setTimeout(() => {
      try {
        if (child && !child.killed && child.exitCode === null) child.kill();
      } catch {
        // ignore
      }
    }, 50).unref?.();
  }

  return {
    name,
    start,
    listTools,
    callTool,
    decide,
    close,
    get state() {
      return state;
    },
    get stderr() {
      return stderrTail;
    },
    get notifications() {
      return [...notifications];
    },
  };
}
