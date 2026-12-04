import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compileRuleset, evaluate } from "../src/policy/engine.mjs";
import { FAIL_OPEN_GUARDS, SURFACES, dependsOnScanner } from "../src/policy/boundary.mjs";
import { createLocalTools, confinePath, tokenizeCommand, ToolError } from "../src/runtime/tools.mjs";

const policy = JSON.parse(readFileSync(new URL("../policy/permissions.json", import.meta.url), "utf8"));
const decide = (rules, action, resource) => evaluate(rules, { action, resource }).effect;
const builder = compileRuleset(policy, "builder");
const leader = compileRuleset(policy, "leader");

// ------------------------------------------------------------------ C-8: parse-dependent constructs

test("C-8: a shell construct that parses to no command is denied in every ruleset", () => {
  // These are the shapes whose permission check is skipped rather than split when a scanner
  // produces zero subcommands (a bare redirect truncates a file). Denied before any scanner is
  // consulted, so the answer does not depend on which runtime version is installed.
  for (const line of ["> victim.txt", ">> victim.txt", "< input.txt", "| cat"]) {
    assert.equal(decide(builder, "shell", line), "deny", line);
    assert.equal(decide(leader, "shell", line), "deny", line);
  }
});

test("C-8: the guards are deny, sit after the profile and before L3", () => {
  const lastGuard = Math.max(...FAIL_OPEN_GUARDS.map((guard) => builder.findIndex((rule) => rule.resource === guard.resource)));
  const lastProfile = builder.findLastIndex((rule) => rule.effect === "ask" && rule.resource === "*" && rule.action === "shell");
  const firstL3 = builder.findIndex((rule) => rule.action === "shell" && rule.resource === "sudo *");
  assert.equal(lastGuard >= 0, true, "guards are compiled in");
  assert.ok(lastGuard > lastProfile || lastProfile === -1, "a guard cannot be outranked by a profile");
  assert.ok(lastGuard < firstL3, "guards precede L3, which must stay last");
});

test("C-8: a profile's ask cannot turn a guard into an approval", () => {
  const p = structuredClone(policy);
  p.profiles.builder.rules.push({ action: "shell", resource: "*", effect: "ask" });
  const rules = compileRuleset(p, "builder");
  assert.equal(decide(rules, "shell", "> victim.txt"), "deny");
});

test("C-8: guards do not fire on ordinary commands, including quoted metacharacters", () => {
  // The rules are deliberately narrow: a blanket `*&&*` deny would block searching for `&&` and
  // add nothing where the scanner already splits subcommands.
  for (const line of ["git status", "ls -la src", 'echo "a; b"', "rg 'a|b' src", "node --test test/"]) {
    assert.notEqual(decide(builder, "shell", line), "deny", line);
  }
  assert.equal(decide(builder, "shell", 'echo "a; b"'), "allow");
});

test("C-8: compound lines are still decided per stage by the evaluator", () => {
  assert.equal(decide(builder, "shell", "ls && sudo ls"), "deny");
  assert.equal(decide(builder, "shell", "ls && npm install x"), "ask");
  assert.equal(decide(builder, "shell", "echo $(sudo id)"), "deny");
});

test("C-8: scanner dependence is reported without changing a decision", () => {
  assert.equal(dependsOnScanner("ls && ls"), true);
  assert.equal(dependsOnScanner("git status | wc -l"), true);
  assert.equal(dependsOnScanner("echo $(whoami)"), true);
  assert.equal(dependsOnScanner("echo `id`"), true);
  assert.equal(dependsOnScanner('echo "a && b"'), false, "a quoted separator does not depend on the scanner");
  assert.equal(dependsOnScanner("git status"), false);
});

test("C-8: the boundary is stated per surface, with its limits", () => {
  const ids = SURFACES.map((surface) => surface.id);
  assert.deepEqual(ids, ["pipeline", "config", "session", "mcp"]);
  for (const surface of SURFACES) {
    assert.ok(surface.enforced.length > 0, `${surface.id} states what it enforces`);
    assert.ok(surface.notEnforced.length > 0, `${surface.id} states its limits honestly`);
    assert.ok(surface.decidedBy);
  }
  // The session surface must not claim MORPHEUS enforcement: it is OpenCode's decision.
  const session = SURFACES.find((surface) => surface.id === "session");
  assert.match(session.decidedBy, /OpenCode/);
  assert.ok(session.notEnforced.some((line) => /NOT executed/.test(line)));
});

// ------------------------------------------------------------------ shell tool: no shell at all

test("the shell tool refuses compound commands rather than handing them to a shell", () => {
  for (const command of ["ls && sudo ls", "ls; rm -rf /", "git status | sh", "echo hi\nrm -rf /"]) {
    assert.throws(() => tokenizeCommand(command), (err) => err instanceof ToolError && err.code === "compound-command-refused", command);
  }
});

test("the shell tool tokenizes and refuses every metacharacter", () => {
  assert.deepEqual(tokenizeCommand("node --version"), ["node", "--version"]);
  assert.deepEqual(tokenizeCommand('echo "a;b"'), ["echo", "a;b"]);
  assert.deepEqual(tokenizeCommand("git commit -m 'a message'"), ["git", "commit", "-m", "a message"]);
  for (const command of ["echo $HOME", "echo `id`", "cat < x", "ls > out", "a & b", "echo $(id)"]) {
    assert.throws(() => tokenizeCommand(command), (err) => err instanceof ToolError, command);
  }
  assert.throws(() => tokenizeCommand("echo \\n"), /backslash/);
  assert.throws(() => tokenizeCommand(""), /required/);
  assert.throws(() => tokenizeCommand('echo "unterminated'), /unterminated/);
});

test("file tools refuse paths outside the workspace", () => {
  const dir = mkdtempSync(join(tmpdir(), "morpheus-tools-"));
  try {
    assert.throws(() => confinePath(dir, "../outside.txt"), (err) => err.code === "path-outside-workspace");
    assert.throws(() => confinePath(dir, "a/../../outside.txt"), (err) => err.code === "path-outside-workspace");
    assert.equal(confinePath(dir, "a/b.txt").relative, "a/b.txt");

    const tools = createLocalTools({ workspace: dir });
    const byName = new Map(tools.map((tool) => [tool.name, tool]));
    writeFileSync(join(dir, "notes.txt"), "hello from notes");
    assert.equal(byName.get("read").run({ path: "notes.txt" }).content, "hello from notes");
    assert.equal(byName.get("edit").run({ path: "nested/new.txt", content: "x" }).bytes, 1);
    assert.equal(byName.get("read").run({ path: "nested/new.txt" }).content, "x");
    assert.throws(() => byName.get("read").run({ path: "../notes.txt" }), (err) => err.code === "path-outside-workspace");
    assert.throws(() => byName.get("read").run({ path: "missing.txt" }), (err) => err.code === "not-found");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the shell tool runs one command without a shell, in the workspace", async () => {
  const dir = mkdtempSync(join(tmpdir(), "morpheus-shell-"));
  try {
    const tools = createLocalTools({ workspace: dir, timeoutMs: 30000 });
    const shell = tools.find((tool) => tool.name === "shell");
    const result = await shell.run({ command: "node --version" });
    assert.equal(result.exitCode, 0);
    assert.match(result.stdout.trim(), /^v\d+\./);
    // The argv is exactly what was asked for: no shell parsed or rewrote it.
    assert.deepEqual(result.argv, ["node", "--version"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
