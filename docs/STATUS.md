# Project status

Last updated: 2026-12-04, after GitHub source-preparation checks. Version 0.2.0.
The standalone MORPHEUS CLI/runtime is the primary execution path; generated OpenCode configuration
is an optional compatibility path. The OpenCode ecosystem migration is recorded in
`docs/OPENCODE_MIGRATION_REPORT.md`; the post-migration audit is `docs/POST_MIGRATION_AUDIT.md`;
the shell security boundary is `docs/C8_SHELL_BOUNDARY.md`; the CLI is `docs/CLI.md`; the latest
repair pass is `docs/AUDIT_REPORT_2026-12-03.md`.
The public source package omits generated `dist/` output, local backups, machine-specific model
preferences and machine-specific plugin paths. GitHub publishing instructions are in
`docs/GITHUB_PUBLISHING.md`.

## Verified (automated, `npm test`: 272 tests, 0 failures)

| Area | What is tested |
|---|---|
| Permission engine | wildcard semantics; L1 allow / L2 ask / L3 deny; unknown -> ask; strictest-of-many; **compound shell lines are split** so an allowed prefix cannot carry an L2/L3 command; command substitution is evaluated; quotes are respected; **path normalization** resolves `..` and case before matching; **workspace escape** becomes `external_directory`; profile tightening; **invariants**: L3 intact in every compiled ruleset, profiles cannot elevate, unknown keys rejected |
| Config generation | the five agents load; OpenCode v2 key names; no hardcoded models; per-agent overrides; per-agent permissions; more than five agents supported; shared report contract in every prompt; no dangling command-to-agent reference; MCP roots resolved, `{workspace}` never emitted unexpanded; `plugins` emitted only when a declaration exists and validated against the schema's `string \| { package, options }` entry shape; plugins are opt-in and omitted from the default build |
| Provider registry | validation; environment-variable credential references only; credential-free access restricted to HTTP loopback; inline keys, `{file:}` and all-caps key values rejected; HTTPS/loopback endpoint rules; duplicate and reserved ids; model-reference parsing with `:` and extra `/`; resolution; no invented metadata; OpenRouter's OpenAI-compatible endpoint is available to the standalone client |
| Provider transport | request construction (URL, optional bearer header, body, tools); missing remote credential refused before any call; unauthenticated loopback requests omit Authorization; builtin providers reported as runtime-served; **streaming** over SSE with tool-call assembly across chunk boundaries; 401/403 not retried and never echoed; 400 not retried; 429 and 5xx retried with backoff; timeout aborts; retries bounded and counted — all against a local mock server |
| MCP configuration | local/remote separation; Windows shell shims adapted away; V1 `enabled` rejected; `{env:VAR}`-only credentials; reserved `morpheus` name; disabled servers stay inactive; `{home}`/`{workspace}` expansion; **filesystem servers must declare a `roots` allowlist and a bare `{home}` root is refused** |
| MCP client | spawn + handshake against a real child process; tool discovery and namespacing; tool execution and `isError` pass-through; **undeclared host secrets are not forwarded**; missing declared variable refuses to start; disabled servers refused; remote transport reported as unsupported; early exit, handshake timeout and post-close calls are distinct errors; **permission gate**: unreviewed tool -> ask, deny cannot be overridden by approval; **roots enforcement** after approval |
| Skills engine | frontmatter parsing and validation; name/directory agreement; license requirement for imported skills; credential refusal; evidence-based risk; discovery; manifest provenance; task matching; usage tracking; **supporting-resource resolution** (missing and escaping references) |
| Skills audit | all eight migrated skills: provenance, licence, metadata, instruction body, zero broken/escaping references, dependency and executable records, approval requirement for every script-bearing skill, and one realistic matching request per installed skill, with the table asserting that no skill is left uncovered. The three skills added later (`design-md`, `napkin`, `ponytail`) go through the same discovery, licence and reference checks and are reported as `low` risk because they ship no scripts |
| Migrated ecosystem | all three providers and 37 models match the source; seven MCP servers with their disabled states; all eight skills present, complete and selectable; permission translations behave as intended; the source's allow-all rule was not adopted; operating rules reached the contract; no credential file or credential-shaped string in the repository; licences and attribution intact |
| End-to-end pipeline | route -> agent -> profile -> skill selection -> provider request -> authorized tool -> result feedback -> verification -> report; denial, approval, traversal, provider failure, unverified claim, delegation, dependent blocking and replan — plus adversarial permission tests (chaining, substitution, casing, profile escalation, MCP tool defaults) |
| Command line | `morpheus run` end to end with a real provider client against a local endpoint: configuration load, model resolution, agent selection, skill discovery, authenticated request (bearer from env, never printed), tool execution through the engine, denial, approval with `--yes`, provider failure, JSON report, exit codes; plus `doctor` and `provider check` (credential present/absent, generation, streaming, auth failure) |
| Shell boundary (C-8) | the guarantee per surface is data (`SURFACES`); fail-open guards are `deny` in every compiled ruleset, cannot be outranked by a profile, and do not fire on quoted metacharacters; a relative path is resolved against the workspace before the boundary check; the CLI's `shell` tool spawns no shell and refuses every metacharacter and compound line |
| Streaming | `collectStream` returns the same shape as `chat`; streaming runs through the identical authorization and verification path; per-delta progress; tool calls assembled by the transport; cancellation reported as `aborted` (exit 130), not failure or completion; an interrupted connection keeps its partial text; non-streaming stays the default and a streamless client falls back to it; **delegated steps (`runPlan`) receive the same streaming flag and abort signal**, an aborted step cancels the plan instead of being retried, and an aborted plan stops before the next step |
| Real MCP server | `scripts/mcp-smoke.mjs`: 13/13 against `@modelcontextprotocol/server-filesystem` 2.4.0 — handshake, 16 tools discovered, real `read_file`, ask/deny/approval, roots confinement, clean shutdown, missing executable, crash during handshake |

`scripts/check-against-opencode.mjs` confirms every key in the generated config exists as a field
name in OpenCode v2.4.1's schema source (textual check, not full validation). It was not run for
this revision: it needs a vendor checkout.

## NOT verified (no Bun, Rust, network or provider credential in the audit environment)

1. **The generated config has not been loaded by a running OpenCode.** Key names come from schema
   source; behavior is untested. This remains the highest-value verification.
2. **No real provider was contacted.** The transport was proven against a local mock server:
   request shape, streaming, retries, error mapping. DNS and TCP to `api.oneaiapikey.com:443` and
   `openrouter.ai:443` are reachable from this machine, but no credential exists here and no request
   was sent. Latency, provider-specific quirks, real `Retry-After` behavior and real model output are
   untested; `oneai`, `openrouter` and `ollama` were never authenticated.
   See `docs/FIRST_REAL_WORLD_EXECUTION.md` §2 and §7.
3. **No imported MCP server was started.** The client was proven against local fixture servers over
   real stdio. The seven configured servers need network access (`npx` downloads) and, for four of
   them, credentials.
4. MCP tool permission names: OpenCode derives them from server and tool name (`tool/mcp.ts`). The
   L1 rule `morpheus_*` and the names in agent prompts assume that format.
5. Skill discovery from the `skills` config path, and whether the runtime surfaces a skill's name
   and description to the model as assumed.
6. That OpenCode's shell-permission scanner produces the resource strings the shell rules expect in
   the build actually installed. Its documented design splits compound lines into subcommands and
   applies rules to each; that is cited, not executed. See `docs/C8_SHELL_BOUNDARY.md` (C-8).
7. That imported skill scripts run. They were inspected statically, never executed; dependencies are
   recorded in `skills/manifest.json`, not installed.

This audit additionally ran the complete local suite (272 tests total; the integration command runs a 123-test subset),
Node syntax checks for all 104 `.mjs` files, `morpheus doctor --json`, the config builder and
`skills validate`. Credential-free loopback provider support is covered by local mock-server tests.
No real external provider credential was available in this audit environment.

Exact steps to verify are in `docs/TESTING.md`.

## Wired: the `morpheus` entry point

`src/cli/main.mjs` + `src/cli/session.mjs` + `bin/morpheus.mjs` call `createRuntime` — the same
composition the integration suite exercises. The CLI holds no routing, authorization or tool
dispatch of its own; it loads configuration, resolves a model, assembles tools (MORPHEUS's ten MCP
tools in-process, plus `read`, `edit`, `shell`), optionally starts enabled MCP servers, runs one
task, renders progress and closes everything.

What that means, precisely: **MORPHEUS's own path now enforces MORPHEUS's policy.** It is still not
the path OpenCode takes — an OpenCode session orchestrates through the Leader's prompt and enforces
permissions with its own scanner (`docs/C8_SHELL_BOUNDARY.md`). Two runtimes, one policy file; the
CLI is the one whose decisions MORPHEUS can account for.

## Not implemented

- Native full-screen TUI and interactive multi-turn sessions: `morpheus run` executes one task and exits; `--stream` can stream text during that task. Conversation history across runs and plan persistence are not implemented.
- Remote (streamable HTTP) MCP client. The loader validates remote servers; the client is stdio only.
- An `anthropic-compatible` transport. Providers of that protocol validate but are refused by the client.
- Provider failover, model fallback chains, usage/cost dashboards.
- Unit-aware calculation, symbolic math, simulation, data-analysis tools.
- Skill dependency installation, skill versioning and trust levels beyond provenance/risk metadata.
- Memory auto-extraction and automatic retrieval into context (tools exist; agents must call them).
- Persistent task state and crash recovery for plans (plan state is in-memory only).
- Distinct Allow-for-This-Task grants; audit log; encrypted credential storage; OS sandboxing.
- Per-task budgets beyond per-agent `steps`.

## Known problems / risks

- **Provider catalogue limitations.** OpenRouter and Ollama expose provider-owned catalogues; the local registry does not enumerate their live model lists. Select their model slugs explicitly and verify them against the provider.
- **Two enforcement points, one policy file.** The CLI and the MCP client use `src/policy/engine.mjs`
  directly. An OpenCode session uses OpenCode's scanner over the same compiled rules; per OpenCode's
  published documentation it evaluates every extracted subcommand, which is why the compiled rules
  are the right shape. That parity has **not** been executed against a live OpenCode, and OpenCode's
  own fail-open cases (e.g. a command that parses to zero subcommands) are documented in
  `docs/C8_SHELL_BOUNDARY.md`. MORPHEUS denies those constructs at the policy layer regardless.
- Allowlisted shell commands (`grep`, `rg`) can read files that `read` rules deny. Blocking that
  needs OS-level sandboxing, not pattern rules.
- `node:sqlite` is experimental in Node 22.
- Memory search is keyword-based; it will not find paraphrases.
- The router is keyword-based and is only a pre-filter; ambiguous tasks go to the Leader.
- Skill matching is token-based and has false positives: `xlsx` scores 1 on the word "fix" and
  `docx` on "document" for an unrelated PDF task. Candidates are ranked and the score is reported
  (`skillScores`), but the pipeline still injects up to two candidates. Negation ("do NOT use for
  PDFs") is not modelled.
- Skill risk levels are heuristic (pattern-based). They decide whether approval is required; they
  are not a sandbox.
- This source archive does not include Git history or the maintainer's local recovery backups. Initialize
  Git in your own checkout using `docs/GITHUB_PUBLISHING.md`; local backup directories are intentionally
  excluded from the public package.

## Pending decisions

- Adopt OpenCode's v1 or v2 config dialect once the first real run shows which the build reads.
- The primary runtime choice is resolved: MORPHEUS's independent CLI/pipeline is primary; OpenCode config generation is optional compatibility.
- Whether to add a Rust sandboxed command runner (ADR-001 trigger).
- Credential encryption approach (OS keyring vs. encrypted store).
- Memory retention policy and review UX.
- Whether to raise the filesystem MCP roots beyond `{workspace}` for specific projects.

## Next steps

See `docs/ROADMAP.md`. Three things now gate calling MORPHEUS "operational":

1. **Connect one real provider** with `docs/PROVIDER_SMOKE_TEST.md` and record the result. This is the
   only thing standing between MORPHEUS and its first successful real task. The installed
   `@opencode/cli@2.4.3` is also unusable (its postinstall never ran, so `bin/opencode.exe` is a stub);
   `npm rebuild -g @opencode/cli` fixes that before the session checks.
2. **Run the OpenCode session checks** (`docs/TESTING.md` steps 1–8), especially step 6, to settle
   C-8.6. The entry point exists; the session path is still unverified.
3. **Run the memory acceptance test** against the actual MORPHEUS SQLite store, then test the separate `opencode-mem` plugin independently. The two memory systems must not be conflated.
