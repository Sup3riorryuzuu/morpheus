# Security model

## Trust boundary
The OpenCode server (permission service + tool execution) is the trusted enforcement point. Models, agent
prompts, skills, tool output and web content are untrusted input. The TUI is not a security boundary.

## Permission levels (policy/permissions.json)
| Level | Effect | Examples |
|---|---|---|
| L1 | allow | read, workspace edit, subagent, MORPHEUS tools, `git status/diff/log`, test runners, `ls`, `rg` |
| L2 | ask | package installs, `rm`, `curl`/`wget`, `git push/commit/reset`, web fetch/search, outside-workspace access, unverified skills, unknown commands |
| L3 | deny | secrets (`.env`, keys, `~/.ssh`), `sudo`/`su`/`doas`, `rm -rf`, `dd`, force-push, `curl ... | sh` |

Unknown operations default to **ask**.

## Invariants (each has a failing-if-broken test; see test/policy.test.mjs and test/security.integration.test.mjs)
1. Every compiled ruleset still denies L3, for the global rules and for every agent profile.
2. Profiles may only use `ask`/`deny`; an `allow` is a load-time error.
3. Unknown policy keys are errors, not ignored.
4. The default effect cannot be `allow`.
5. **A compound shell line is split before matching**, into `;`/`&&`/`||`/newline groups and their
   `|` stages, and the strictest segment decides. `ls && sudo …` is denied even though `ls *` is L1.
   Command substitution (`$(…)`, backticks) is evaluated as a command of its own.
6. **Path resources are normalized before matching**: `..` segments are resolved and paths are
   case-folded, so `/work/../.ssh/id_rsa` cannot be read under L1's `read *` and `.ENV` cannot pass
   a `*.env` deny on Windows.
7. **When a workspace is supplied, leaving it is `external_directory`**, which is L2: a traversal
   out of the project asks instead of running silently.
8. **Approval never overrides `deny`.** `ask` can be granted per call; a deny has no grant path.

## Other controls
- Calculator is a fixed-grammar parser: no `eval`, no property access (tested with injection strings), length and nesting limits.
- Memory refuses credential-shaped content (API keys, bearer tokens, private keys, `password=`); project memory is isolated; content is length-capped.
- MCP tool errors never include stack traces or internal messages.
- The config generator never reads or writes secrets; providers name an environment variable instead.
- **Provider definitions** accept only `credentials.env` (an environment variable name). An inline key, a `{file:...}` reference or an all-caps value that is really a key (`AKIA…`) is a load error, and endpoints must be `https` (loopback `http` only, for a local model server).
- **MCP server definitions** accept only `{env:VAR}` for environment values; a literal is a load error. Imported spawn commands are stripped of `cmd`/`powershell`/`sh` wrappers, and a wrapper taking an unparseable shell line is refused rather than guessed at.
- **MCP filesystem servers must declare `roots`.** A bare `{home}` root — the migrated source exposed the whole home directory — is rejected by validation, and a filesystem command without `roots` is a load error. `src/mcp/client.mjs` re-checks every path argument against the roots at call time, after approval.
- **MCP client environment is filtered.** A spawned server inherits a fixed allowlist of host variables plus its own declared references, not the full environment; a declared variable that is unset stops it from starting.
- **MCP tool calls are authorized individually.** The action is the namespaced tool name; unknown tools default to `ask`; a `deny` cannot be overridden by an approval.
- **Provider transport never logs credentials.** The key is read from the environment at call time, placed only in an `Authorization` header, and excluded from `describeRequest`, error messages and reports.
- **Skills** are refused at load if any file contains what looks like a credential, if the frontmatter has an unknown key, or if an imported skill has lost its `LICENSE.txt`. Every skill shipping scripts is flagged approval-required.
- **Repository hygiene:** `.gitignore` blocks `secrets/`, `*.key`, `*.pem`, `service.json`, `*credentials*`, `id_rsa*`, `id_ed25519*`, `.env` and `.env.*`; tests assert that no credential file and no credential-shaped string exists outside the test fixtures.

## Migration provenance (2026-11-29)

An OpenCode configuration archive was migrated into this repository. Two credential files and a
service-password file were present in it. **None was read, printed, logged or migrated**, none was
used to authenticate anything, and none appears in the source repository's git history (scanned for
key shapes and for the `service.json` literal). They were replaced by environment-variable
references. The archive's own `validate-config.ps1` and its allow-all permission rule were not
adopted. Full findings: `docs/OPENCODE_MIGRATION_REPORT.md` §5–§6.

## Known gaps (not yet addressed)
- **Credential storage:** in the OpenCode source I read, provider credentials are stored as JSON in its local SQLite database; I found no encryption in `credential.ts` or `credential/sql.ts`. The spec's "secure credential storage" is therefore **not met yet** (see ROADMAP).
- **No sandbox.** Shell commands run with the user's privileges; protection is the permission policy only. Allowlisted commands such as `grep` can read any file the process can, which is why `read` denials for secrets are an L3 rule but a shell-based read is not separately blocked.
- Secret patterns in memory are heuristic and will miss some formats.
- No audit log of MORPHEUS decisions beyond what OpenCode records.
- Skill risk levels are heuristics: they decide whether approval is required, not whether a script is safe. Once approved, a skill script runs with the user's privileges.
- **Two enforcement points, one policy file.** MORPHEUS enforces the rules itself in the pipeline, the CLI and the MCP client (`src/policy/engine.mjs`). An OpenCode session enforces the same compiled rules with its own scanner, which OpenCode documents as splitting compound lines into subcommands and checking each one; invariants 5–7 therefore hold there by design, not by MORPHEUS's code. Two documented gaps remain: a command that parses to *zero* subcommands skips the check (denied now by the fail-open guards in every ruleset), and scanner behaviour is version-specific. No live session was run here, so parity is cited, not verified. See `docs/C8_SHELL_BOUNDARY.md` and `docs/TESTING.md` step 6.
- MCP servers widen reach. The `filesystem` server is now confined to `{workspace}`, but that is still the whole project, and shell-level reads outside the policy remain possible (see the sandbox gap above).
- The `Always Allow` and `Allow for This Task` semantics are OpenCode's (`once` / `always` / `reject`); a distinct per-task grant is not implemented.
