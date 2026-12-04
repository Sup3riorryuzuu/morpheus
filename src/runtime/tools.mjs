// MORPHEUS's own local tools, for the `morpheus run` entry point.
//
// These are the tools a task can actually act with when MORPHEUS is the runtime: read a file,
// write a file, run a command. They are deliberately small, and the shell tool is deliberately
// not a shell:
//
//   - no shell interpreter is spawned (`shell: false`). A command line is tokenized into argv,
//     and shell metacharacters are rejected. There is no `&&`, no `;`, no `$(...)`, no backtick,
//     no redirect, no glob. Audit finding C-1 (an allowed prefix carrying an L3 command) cannot
//     exist on this path, because there is no compound command to smuggle.
//   - the working directory is pinned to the workspace and file paths are resolved inside it.
//   - the child environment is the same allowlist the MCP client uses, not the whole host env.
//
// The permission engine still runs in front of every call (the pipeline authorizes by tool name:
// `read`, `edit`, `shell`). These checks are the second line, not a replacement: a tool that only
// trusted the policy would be one matcher bug away from arbitrary execution.
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { spawn as nodeSpawn } from "node:child_process";
import { splitShellSegments } from "../policy/engine.mjs";
import { resolveChildEnvironment } from "../mcp/client.mjs";

export class ToolError extends Error {
  constructor(message, options = {}) {
    super(message);
    this.name = "ToolError";
    this.code = options.code ?? "tool-error";
  }
}

const SHELL_METACHARACTERS = ";&|<>()`$\n\r";

/** Resolve a path inside the workspace, or refuse. Lexical: it never touches the filesystem. */
export function confinePath(workspace, candidate) {
  if (typeof candidate !== "string" || !candidate.trim()) throw new ToolError("path is required", { code: "invalid-path" });
  const root = resolve(workspace ?? process.cwd());
  const absolute = resolve(root, candidate);
  const rel = relative(root, absolute);
  const escapes = rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel);
  // Windows paths are case-insensitive; compare folded so a drive-letter difference cannot pass.
  if (escapes || relative(root.toLowerCase(), absolute.toLowerCase()).startsWith("..")) {
    throw new ToolError(`path "${candidate}" is outside the workspace`, { code: "path-outside-workspace" });
  }
  return { absolute, relative: rel.split(sep).join("/") || "." };
}

/**
 * Split one command line into argv without a shell.
 * Quotes group arguments; every character the shell would interpret is refused rather than
 * passed to a program that would then receive it literally and silently do the wrong thing.
 */
export function tokenizeCommand(command) {
  const text = String(command ?? "");
  if (!text.trim()) throw new ToolError("command is required", { code: "invalid-command" });
  // A compound line is refused by name before tokenizing, so the error says what the problem is.
  if (splitShellSegments(text).length > 1) {
    throw new ToolError(
      "compound commands are not supported: MORPHEUS runs one command without a shell (run the steps separately)",
      { code: "compound-command-refused" },
    );
  }
  const argv = [];
  let current = "";
  let quote = null;
  let started = false;
  for (const ch of text) {
    if (quote) {
      if (ch === quote) {
        quote = null;
        continue;
      }
      if (quote === '"' && (ch === "$" || ch === "`")) {
        throw new ToolError("variable expansion is not supported inside double quotes", { code: "shell-expansion-refused" });
      }
      current += ch;
      started = true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      started = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (started) {
        argv.push(current);
        current = "";
        started = false;
      }
      continue;
    }
    if (ch === "\\") throw new ToolError("backslash escapes are not supported", { code: "shell-escape-refused" });
    if (SHELL_METACHARACTERS.includes(ch)) {
      throw new ToolError(
        `shell metacharacter "${ch}" is not supported: MORPHEUS runs commands without a shell`,
        { code: "shell-metacharacter" },
      );
    }
    current += ch;
    started = true;
  }
  if (quote) throw new ToolError("unterminated quote", { code: "invalid-command" });
  if (started) argv.push(current);
  if (argv.length === 0) throw new ToolError("command is required", { code: "invalid-command" });
  return argv;
}

/**
 * @param {object} options
 * @param {string} options.workspace  the directory file tools and commands are confined to
 * @param {number} [options.maxBytes] cap on a single read / captured output
 * @param {number} [options.timeoutMs] wall-clock budget for one command
 */
export function createLocalTools({
  workspace,
  maxBytes = 256 * 1024,
  timeoutMs = 120000,
  spawnImpl = nodeSpawn,
  env = process.env,
} = {}) {
  const root = resolve(workspace ?? process.cwd());

  return [
    {
      name: "read",
      description: "Read a UTF-8 text file inside the workspace. Returns its path and contents; refuses paths outside the workspace.",
      inputSchema: {
        type: "object",
        required: ["path"],
        properties: { path: { type: "string", description: "Workspace-relative path" } },
      },
      run: ({ path }) => {
        const { absolute, relative: rel } = confinePath(root, path);
        const stat = statSync(absolute, { throwIfNoEntry: false });
        if (!stat) throw new ToolError(`no such file: ${rel}`, { code: "not-found" });
        if (!stat.isFile()) throw new ToolError(`not a file: ${rel}`, { code: "not-a-file" });
        if (stat.size > maxBytes) throw new ToolError(`file is ${stat.size} bytes, over the ${maxBytes} byte limit`, { code: "too-large" });
        return { path: rel, bytes: stat.size, content: readFileSync(absolute, "utf8") };
      },
    },
    {
      name: "edit",
      description: "Write a UTF-8 text file inside the workspace, creating parent directories. Returns the path and byte count.",
      inputSchema: {
        type: "object",
        required: ["path", "content"],
        properties: { path: { type: "string" }, content: { type: "string" } },
      },
      run: ({ path, content }) => {
        const { absolute, relative: rel } = confinePath(root, path);
        if (typeof content !== "string") throw new ToolError("content must be a string", { code: "invalid-content" });
        mkdirSync(dirname(absolute), { recursive: true });
        writeFileSync(absolute, content);
        return { path: rel, bytes: Buffer.byteLength(content) };
      },
    },
    {
      name: "shell",
      description:
        "Run exactly one command without a shell. Arguments are passed as argv: `&&`, `;`, `|`, redirects, `$(...)`, backticks and globs are refused, not interpreted. Working directory is the workspace.",
      inputSchema: {
        type: "object",
        required: ["command"],
        properties: {
          command: { type: "string", description: "One command line, e.g. `git status --short`" },
          cwd: { type: "string", description: "Optional subdirectory of the workspace" },
        },
      },
      run: ({ command, cwd }) =>
        new Promise((resolvePromise, rejectPromise) => {
          const argv = tokenizeCommand(command);
          const workingDirectory = cwd ? confinePath(root, cwd).absolute : root;
          let child;
          try {
            child = spawnImpl(argv[0], argv.slice(1), {
              cwd: workingDirectory,
              env: resolveChildEnvironment({}, env),
              shell: false,
              stdio: ["ignore", "pipe", "pipe"],
              windowsHide: true,
            });
          } catch (err) {
            rejectPromise(new ToolError(`could not start "${argv[0]}": ${err.message}`, { code: "spawn-failed" }));
            return;
          }
          let stdout = "";
          let stderr = "";
          let truncated = false;
          let settled = false;
          const finish = (fn, value) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            fn(value);
          };
          const timer = setTimeout(() => {
            try {
              child.kill();
            } catch {
              // already gone
            }
            finish(rejectPromise, new ToolError(`command timed out after ${timeoutMs}ms`, { code: "timeout" }));
          }, timeoutMs);
          child.stdout?.setEncoding("utf8");
          child.stderr?.setEncoding("utf8");
          child.stdout?.on("data", (chunk) => {
            if (stdout.length + chunk.length > maxBytes) {
              stdout += chunk.slice(0, Math.max(0, maxBytes - stdout.length));
              truncated = true;
              return;
            }
            stdout += chunk;
          });
          child.stderr?.on("data", (chunk) => {
            if (stderr.length + chunk.length > maxBytes) {
              stderr += chunk.slice(0, Math.max(0, maxBytes - stderr.length));
              truncated = true;
              return;
            }
            stderr += chunk;
          });
          child.on("error", (err) => {
            // A missing executable is the common case; say which one.
            finish(rejectPromise, new ToolError(`could not run "${argv[0]}": ${err.message}`, { code: "spawn-failed" }));
          });
          child.on("close", (exitCode, signal) => {
            finish(resolvePromise, { command, argv, exitCode, signal: signal ?? null, stdout, stderr, truncated });
          });
        }),
    },
  ];
}
