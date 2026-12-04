// Where MORPHEUS's permission decisions are actually enforced.
//
// Audit finding C-8 asked a precision question that the previous revision answered with "unknown":
// MORPHEUS's evaluator splits compound shell lines (`ls && sudo rm`), but OpenCode has its own
// scanner, so which rules bind where? This module makes the boundary explicit data instead of prose:
//
//   SURFACES   - per surface: who decides, what that decision covers, and what is NOT covered.
//   FAIL_OPEN_GUARDS - rules appended to every compiled ruleset for shell constructs whose
//                      permission decision depends on an external scanner *parsing them at all*.
//
// Why guards are narrowly scoped instead of "deny every compound line":
//   OpenCode v2 documents that its shell scanner extracts subcommands and that rules apply to
//   every extracted subcommand (https://opencode.ai/docs/permissions, "Actions" and "Scanner").
//   A blanket `*&&*` deny would therefore add nothing there, while blocking legitimate work such
//   as searching a codebase for `&&` (the rule cannot see quoting). The constructs below are the
//   ones that are known to parse to *zero* commands, which skips the permission check entirely
//   rather than splitting it: a single `> victim.txt` truncates a file with no prompt in the
//   affected releases (OpenCode issue #49948). Those are denied here, because a redirect-only
//   command is not something an agent needs and a fail-open is worse than a false deny.
//
// This module is pure data and pure string inspection: no I/O, no process spawning.

export const SURFACES = [
  {
    id: "pipeline",
    label: "MORPHEUS pipeline (createRuntime)",
    decidedBy: "MORPHEUS",
    enforced: [
      "every tool call is evaluated before execution (deny > ask > allow, strictest of all resources)",
      "compound shell lines are split, each stage and command substitution evaluated",
      "paths are normalized (`..` resolved) and case-folded before matching",
      "a path outside the workspace is judged as external_directory",
      "approval relaxes `ask` only; a denied call never executes",
    ],
    notEnforced: [
      "what an allowed binary does with files it opens (C-7)",
      "that an answer is factually correct (verification is evidence-based, not truth-based)",
    ],
  },
  {
    id: "config",
    label: "Generated OpenCode configuration",
    decidedBy: "OpenCode (MORPHEUS only supplies rules)",
    enforced: [
      "the ruleset is ordered default -> L1 -> L2 -> guards -> profile -> L3, last match wins",
      "L3 is appended last in every agent's ruleset, so no profile can override it",
      "guards for parse-dependent constructs are present in every ruleset",
    ],
    notEnforced: [
      "a configuration file grants nothing until a runtime loads it",
      "OpenCode can merge, ignore or reinterpret rules; the build validates shape, not behaviour",
    ],
  },
  {
    id: "session",
    label: "Live OpenCode session",
    decidedBy: "OpenCode",
    enforced: [
      "OpenCode v2's shell scanner extracts subcommands and applies rules to each one",
      "path actions are canonicalized and matched case-insensitively on Windows",
      "a command its scanner cannot analyse fails closed (scanner error / approval), not open",
    ],
    notEnforced: [
      "MORPHEUS cannot intercept this path: no approval prompt, no audit, no override",
      "scanner behaviour is version-specific and was NOT executed in this environment",
      "documented public fail-open cases in some releases (zero-command parses, e.g. a bare `>` redirect)",
    ],
  },
  {
    id: "mcp",
    label: "MCP tool execution",
    decidedBy: "MORPHEUS",
    enforced: [
      "every `tools/call` is evaluated with the calling agent's ruleset before it is sent",
      "unknown MCP action -> ask; deny has no approval path",
      "a server with `roots` refuses any path argument outside them, after approval",
      "the child process receives an allowlisted environment plus declared {env:VAR} references",
    ],
    notEnforced: [
      "what the third-party server does internally with the arguments it is given",
      "remote (HTTP) MCP servers: the client is stdio only",
    ],
  },
];

/**
 * Shell resources whose permission decision depends on a scanner parsing the construct.
 * Denied in every ruleset: each parses to no command in the affected releases, so the check is
 * skipped rather than applied to a subcommand.
 */
export const FAIL_OPEN_GUARDS = [
  { action: "shell", resource: "> *", effect: "deny" },
  { action: "shell", resource: ">> *", effect: "deny" },
  { action: "shell", resource: "< *", effect: "deny" },
  { action: "shell", resource: "| *", effect: "deny" },
];

/** Shell text with quoted spans removed, so a quoted `;` is not reported as a separator. */
function unquoted(line) {
  let out = "";
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === quote && line[i - 1] !== "\\") quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    out += ch;
  }
  return out;
}

/**
 * True when this line's decision depends on a shell scanner splitting it.
 * Reporting only: permission decisions use `splitShellSegments` in the engine, which is
 * quote-aware and authoritative.
 */
export function dependsOnScanner(line) {
  const text = unquoted(String(line));
  return /[;&|]|\$\(|`/.test(text);
}

/** A short, honest statement of the boundary for `morpheus doctor` and the docs. */
export function describeBoundary() {
  return SURFACES.map((surface) => ({
    surface: surface.label,
    decidedBy: surface.decidedBy,
    enforced: surface.enforced.length,
    notEnforced: surface.notEnforced.length,
  }));
}
