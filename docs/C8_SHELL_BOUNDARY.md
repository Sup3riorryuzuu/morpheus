# C-8 — the shell security boundary, verified as far as it can be

Status: **mitigated and partly verified; not verified in a live OpenCode session.**
Date: 2026-11-29. Follows `docs/POST_MIGRATION_AUDIT.md` finding C-8, which read:

> The hardening above lives in MORPHEUS's evaluator. OpenCode's own permission scanner is a separate
> implementation and is unverified; in an OpenCode session, C-1/C-2 may still be live.

The audit was right to refuse to claim a fix. This document answers the question it left open, and
separates what MORPHEUS can prove from what it can only cite.

## 1. The question, made precise

For each surface, who decides, and what does that decision actually cover?

| Surface | Decided by | Enforced | Not enforced |
|---|---|---|---|
| **MORPHEUS pipeline** (`createRuntime`) | MORPHEUS | every tool call evaluated before execution; compound lines split, each stage and substitution evaluated; `..` normalized and case-folded; a path outside the workspace becomes `external_directory`; approval relaxes `ask` only | what an allowed binary does with the files it opens (C-7); factual correctness of a model's answer |
| **Generated OpenCode config** | OpenCode | rule order `default → L1 → L2 → guards → profile → L3`, last match wins; L3 last in every agent ruleset; fail-open guards present | a config file grants nothing until a runtime loads it; OpenCode may merge or reinterpret rules |
| **Live OpenCode session** | OpenCode | v2's shell scanner extracts subcommands and applies rules to every one; path actions canonicalized, case-insensitive on Windows; an unparseable command fails closed | MORPHEUS cannot intercept this path — no approval prompt, no audit, no override; behaviour is version-specific |
| **MCP tool execution** | MORPHEUS | every `tools/call` evaluated with the agent's ruleset; unknown → ask; deny has no approval path; `roots` re-checked after approval; child env allowlisted | what the third-party server does internally; remote transport is stdio-only |

`morpheus doctor` prints this table from `src/policy/boundary.mjs` (`SURFACES`), so the claim cannot
drift away from the code.

## 2. Method

Available: Node 26, Bun 1.4.5, `npx`. **Not** available: an OpenCode checkout (`vendor/opencode`
absent), and no OpenCode package was downloaded or executed — installing and running a third-party
agent runtime to test it was out of scope for this pass and would itself need review.

So the investigation used OpenCode's own published specification and source, then tested MORPHEUS
against the exact strings a *non-splitting* matcher would see. That is the strongest claim available
without executing OpenCode, and it is stated as such.

Sources read:

- `https://opencode.ai/docs/permissions` — the authoritative description of actions, matching and
  the scanner.
- `packages/core/src/permission.ts` (anomalyco/opencode, `dev`) — `evaluate()`:
  `rulesets.flat().findLast(rule => Wildcard.match(action, rule.action) && Wildcard.match(resource, rule.resource)) ?? {resource:"*", effect:"ask"}`.
- `packages/core/src/shell/scan.ts` — `scan(input)` returns `{kind:"scanned", commands}` or
  `{kind:"opaque", reason}`.
- Public issues on the same repository: #49948, #42551, #58775, #60438, and PR #44016.

## 3. What OpenCode actually does

Three documented facts change the picture from the audit:

1. **The shell resource is scanner output, not raw model text.**
   The docs say the `shell` action's resource is the "Scanner-produced command string; **compound
   commands may produce several**", and that "permission rules, saved approval patterns, and
   best-effort directory inference apply to **every extracted subcommand** and `cd` target".
2. **A command the scanner cannot analyse fails closed.** "If any `shell` deny rule applies, such a
   command fails with a scanner error, because its subcommands can't be checked against the deny
   rule. Otherwise it needs approval for the whole command as one `shell` resource."
3. **Path matching is canonicalized and case-folded on Windows**, so `.ENV` and `.env` are one file
   and backslashes are normalized.

Consequence: in OpenCode v2 a compiled rule like `{action:"shell", resource:"sudo *", effect:"deny"}`
**is** applied to the `sudo ls` inside `ls && sudo ls`, because the scanner emits both stages as
separate resources. The audit's C-1 was a defect in **MORPHEUS's** matcher (which matched the whole
line), not in the shape of the rules. That defect is fixed, with regression tests, and OpenCode's
own behaviour is a second, independent implementation of the same rule.

C-2 (traversal, casing) is likewise handled on OpenCode's side by canonicalization and case folding;
MORPHEUS's own normalization remains the guarantee it can prove.

## 4. What is still open — and honestly labelled

These are not MORPHEUS guesses; each is a documented public defect or a version dependency.

| ID | Finding | Effect | Status |
|---|---|---|---|
| **C-8.1** | A command that parses to **zero** subcommands skips the check instead of asking. Issue #49948: `> victim.txt` and `>> victim.txt` yield 0 commands on both scanners, and the tool only asserts when `commands.length > 0`, so it runs even under `{action:"*", resource:"*", effect:"deny"}`. | A bare redirect can truncate a file with no permission check. | **Mitigated in MORPHEUS**: `> *`, `>> *`, `< *`, `\| *` are `deny` in every compiled ruleset. |
| **C-8.2** | Scanner behaviour is version-specific. Issue #60438: on Windows PowerShell a bare `--` produced no commands, so checks were skipped; fixed by PR #60332, merged on `dev`, **not** in 2.2.x. | Depends on the build actually installed. | **Unverifiable here** — no OpenCode executed. Upgrade and re-test. |
| **C-8.3** | Rule matching can depend on spelling. Issue #58775 (open): with `{shell:"sh *"}` denied, `/bin/sh -c …`, `env sh -c …`, `command sh -c …` all run. | Affects denies written against a bare interpreter name. | **Not applicable to MORPHEUS rules**: none of the 40 L3 rules names an interpreter prefix; they name the destructive command itself (`sudo`, `rm -rf`, `dd`, `git push --force`, …). Recorded as an upstream risk. |
| **C-8.4** | Unparseable constructs (heredocs, `for` loops) become an `external_directory` approval with resource `*`, which headless clients may auto-deny. Issue #42551. | Fail-closed but confusing. | Acceptable; documented. |
| **C-8.5** | MORPHEUS cannot observe an OpenCode decision. No approval hook, no audit of what the session allowed. | A session can diverge from what MORPHEUS's pipeline would have decided, silently. | Open (C-10, audit log). The CLI path is the one MORPHEUS can account for. |
| **C-8.6** | None of the above was executed against a live OpenCode. | A claim of parity would be unearned. | **Open** — `docs/TESTING.md` step 6 remains the check. |

## 5. What was changed in this pass

1. **`src/policy/boundary.mjs`** — the four-surface guarantee table (`SURFACES`), the fail-open
   guards (`FAIL_OPEN_GUARDS`), and `dependsOnScanner()` for reporting.
2. **`src/policy/engine.mjs`** — `compileRuleset` appends the guards after the profile and before
   L3, so they are `deny`, cannot be outranked by a profile `ask`, and cannot displace L3.
   `assertL3Intact` now also requires `> victim.txt` and `>> victim.txt` to be denied in every
   ruleset, so the guard is an invariant, not a suggestion.
   `PATH_ACTIONS` is exported so the pipeline resolves relative paths consistently.
3. **`src/runtime/tools.mjs`** — `morpheus run` gets a `shell` tool that **spawns no shell**:
   the command is tokenized into argv, and `;&|<>()`$` plus backticks, redirection and backslash
   escapes are refused rather than interpreted. A compound line is refused by name
   (`compound-command-refused`). On this path C-1 cannot exist, because there is no compound
   command to smuggle — that is a structural guarantee, not a pattern match.
4. **`src/runtime/pipeline.mjs`** — a relative path argument is resolved against the workspace
   before the boundary check. Found by the end-to-end test: without it, every `notes.txt` looked
   like it was outside the project and required approval, which trains a user to approve everything.
5. **`test/shellboundary.test.mjs`** — 11 regression tests: guards denied in every ruleset, guard
   ordering, profile cannot outrank a guard, guards do not fire on quoted metacharacters, compound
   lines still decided per stage, scanner-dependence reporting, boundary table completeness, and the
   no-shell tokenizer for every metacharacter.

Why the guards are narrow instead of "deny every compound line":

- Where the scanner splits correctly, a blanket `*&&*` deny adds **nothing** — the subcommands are
  already checked individually.
- It would break legitimate work: `rg "a && b" src` is a normal search, and a wildcard rule cannot
  see quoting. A rule that fires on text the shell never executes is how users learn to click
  "approve" without reading.
- The zero-command parse is a different failure — the check does not happen at all — and that is
  exactly what the four guards cover.

## 6. Verified by tests

```
npm test                                                         244 pass, 0 fail
test/shellboundary.test.mjs                                       11 pass
test/security.integration.test.mjs (C-1/C-2/C-3 adversarial)      17 pass
npm run test:integration                                          120 pass
node scripts/build-config.mjs           116 global rules, 4 guards, leader 118 rules
```

Non-destructive probes used (never executed destructively; all were assertions on the evaluator):

| Probe | Expected | Result |
|---|---|---|
| `ls && sudo ls` (builder profile) | deny | deny |
| `ls && npm install x` | ask | ask |
| `echo $(sudo id)` | deny | deny |
| `echo "a; b"` | allow (quoted separator is not a separator) | allow |
| `> victim.txt` / `>> victim.txt` | deny | deny (guard) |
| `/work/../.ssh/id_rsa` | deny | deny |
| `/etc/hosts` from `/w` | ask | ask |
| `morpheus` shell tool: `ls && sudo ls` | refused, no process spawned | `compound-command-refused` |
| `morpheus` shell tool: `echo $HOME` | refused | `shell-metacharacter` |

## 7. How to close C-8.6

In a real OpenCode session using the generated config (steps 1–6 of `docs/TESTING.md`), with the
**Programmer** agent:

1. `ls && sudo ls` → must be refused. If it prompts or runs, that build predates the scanner and the
   config's rules are the only protection; upgrade OpenCode.
2. `cat ../.ssh/id_rsa` → must be refused.
3. `> /tmp/morpheus-probe.txt` (a throwaway path) → must be refused by the new guard. Delete the file
   afterwards if a build ignores the guard.
4. `rg "a && b" src` → must **not** prompt (proof the guard did not become a blanket rule).

If any of these disagrees with §3, the fix is to prefer the `morpheus run` path for work that needs
an accountable decision, and to record the discrepancy here — not to widen the guards into a blanket
deny that makes the session unusable.

## 8. Bottom line

- **MORPHEUS's pipeline**: C-1, C-2, C-3 are fixed and tested. The CLI's own shell tool makes the
  C-1 class structurally impossible.
- **Generated config**: the rules are correct and the fail-open guard is in place; the file is data.
- **Live OpenCode**: the documented design enforces per-subcommand, which closes C-1 in v2; the
  zero-command fail-open is guarded at the policy layer; the version-specific cases stay open and are
  listed above.
- **MCP**: unchanged and independent of the shell scanner.

Status: **C-8 mitigated, not closed.** Closing it needs one real OpenCode session and step 6 of
`docs/TESTING.md`.
