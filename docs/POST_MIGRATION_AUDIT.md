# Post-migration integration audit

> **Update, later on 2026-11-29:** the entry point and the C-8 investigation landed after this
> audit. See §16 for what changed, `docs/CLI.md` and `docs/C8_SHELL_BOUNDARY.md`. §0–§15 are the
> state of the repository at audit time and are kept as written.

Date: 2026-11-29. Scope: the MORPHEUS repository at `morpheus/`, after the OpenCode migration
(`docs/OPENCODE_MIGRATION_REPORT.md`). This audit asked one question:

> Is MORPHEUS becoming a coherent platform, or is it several disconnected modules that each pass
> their own tests?

## 0. Verdict

**A coherent core with a composition layer that is not yet the production runtime.**

- The **permission engine is genuinely shared**. One policy file compiles to every agent's ruleset,
  and the same `evaluate()` is used by the config generator, the new pipeline and the new MCP
  client. That is the strongest evidence of coherence: there is one decision procedure, not four.
- A **composition layer now exists** (`src/runtime/pipeline.mjs`) that takes a task through routing,
  agent selection, skill loading, a provider request, per-tool authorization, execution, result
  feedback and evidence-based verification. It is exercised by 14 end-to-end tests.
- **It is not the path OpenCode takes.** In production, OpenCode orchestrates through the Leader's
  prompt and enforces permissions with its own scanner. The pipeline is a library and a verification
  harness, not an entry point. Nothing calls `createRuntime` outside the tests.
- Two security controls in the policy engine were **broken**, and are now fixed in MORPHEUS's own
  evaluator: an allowed command prefix could carry an L3 command (`ls && sudo …`), and `..`
  traversal bypassed the secret-file denies. Whether the *runtime* has the same holes is unverified,
  and is finding C-8.

So: **coherent, partially integrated, not yet operational.** Details and severity below; nothing is
downgraded to make the migration look successful.

## 1. Method and checkpoint

| Item | Value |
|---|---|
| Baseline before this audit | 141 tests, 141 pass, 0 fail |
| After this audit | **220 tests, 220 pass, 0 fail** |
| Tests added | 79 across 5 new suites |
| Recoverable checkpoint | `backups/2026-11-29-pre-integration-audit/` in the local audit workspace (not redistributed in the public source package) |
| Provider verification | local mock HTTP server on `127.0.0.1`; **no real provider contacted** |
| MCP verification | local fixture servers spawned over real stdio; **no `npx` server contacted** |
| Skill scripts | inspected statically; **none executed** |
| Credentials | none read, requested, printed or invented |
| OpenCode runtime | not available (no vendor checkout, no Bun) |

Constraints honoured: the migration was not restarted, no working functionality was removed, the
141-test baseline is preserved (all original tests still pass, two of them updated to assert the
corrected filesystem confinement rather than the previous home-wide root).

## 2. Exact test results

```
npm test
ℹ tests 220   ℹ pass 220   ℹ fail 0   ℹ cancelled 0   ℹ skipped 0
```

| Suite | Tests | Status |
|---|---|---|
| `test/policy.test.mjs` | 14 | pass |
| `test/security.integration.test.mjs` | 17 | pass (new) |
| `test/config.test.mjs` | 9 | pass |
| `test/calculator.test.mjs` | 6 | pass |
| `test/gambler.test.mjs` | 8 | pass |
| `test/memory.test.mjs` | 9 | pass |
| `test/mcp.test.mjs` | 8 | pass |
| `test/mcpclient.test.mjs` | 18 | pass (new) |
| `test/orchestrator.test.mjs` | 10 | pass |
| `test/jsonc.test.mjs` | 6 | pass |
| `test/providers.test.mjs` | 15 | pass |
| `test/providerclient.test.mjs` | 19 | pass (new) |
| `test/mcpservers.test.mjs` | 12 | pass |
| `test/skills.test.mjs` | 15 | pass |
| `test/skillsaudit.test.mjs` | 11 | pass (new) |
| `test/integration.test.mjs` | 14 | pass (new) |
| `test/migration.test.mjs` | 29 | pass (2 assertions updated) |

Also green: `node scripts/build-config.mjs` (5 agents, 112 global rules, 3 providers, 8 MCP servers,
11 skills) and `node scripts/skills.mjs validate` (11 skills, 7 high-risk).

## 3. Provider system

**What existed before:** a registry that validates definitions and compiles them into the runtime
config. No code in MORPHEUS had ever built a request, opened a stream, sent a tool definition or
retried a failure. Every claim about provider behaviour was untested.

**What exists now:** `src/providers/client.mjs` — an OpenAI chat-completions transport.

| Requirement | Status | Evidence |
|---|---|---|
| Provider registration and discovery | **Verified** (mocked) | registry validation, duplicate/reserved ids, `listModels`, `resolveModel`; `oneai` (37 models), `openrouter`, `ollama` load from `config/providers/` |
| Environment-variable authentication | **Verified** (mocked) | key read from `env[credentials.env]`; missing variable throws before any network call; header is `Bearer <key>` |
| Model selection and switching | **Verified** (mocked) | `provider/model` parsing with `:` and extra `/`; per-agent override reaches the request body |
| API request construction | **Verified** (mocked) | URL, headers, `model`, `messages`, `tools`/`tool_choice`, `temperature`, `max_tokens` asserted against the received request |
| Streaming | **Verified** (mocked) | SSE parsed across chunk boundaries; text deltas, tool-call assembly by index, `finish` reason, usage |
| Tool calling | **Verified** (mocked) | tool schema conversion, tool-call response parsing, malformed arguments rejected |
| Error handling and retries | **Verified** (mocked) | 401/403 → auth error, no retry, key not echoed; 400 → request error, no retry; 429/5xx → bounded retry with `Retry-After`; timeout aborts; attempt count reported |
| Custom endpoint support | **Verified** (mocked) | arbitrary `baseURL`, `https` or loopback `http` only, `/v1` → `/v1/chat/completions` |
| Real connectivity (OneAI / OpenRouter / Ollama) | **NOT verified** | no credential, no network in the audit environment |

Provider findings:

- **P-1 (medium).** Builtin providers (`openrouter`, `ollama`) declare no endpoint, so MORPHEUS's
  own client refuses them with a clear error. Their transport lives in OpenCode and is unverified
  here. A provider that "validates" is not a provider that works.
- **P-2 (medium).** Only `openai-compatible` framing is implemented. An `anthropic-compatible`
  provider validates but the client refuses it rather than guessing — honest, still a gap.
- **P-3 (low).** No failover or model fallback chain; a 429 at the end of the retry budget fails the
  task.
- **P-4 (low).** Streaming is proven against synthetic SSE, not a real provider's event quirks.

## 4. Skills engine

All eight imported skills were audited as installed, not as shipped upstream: discovery, frontmatter
validity, instruction body, licence, supporting resources, dependencies, executables, script count,
risk classification and match behaviour.

| Skill | Files | Scripts | Risk | Licence | Broken refs | Deps / executables |
|---|---|---|---|---|---|---|
| `docx` | 61 | yes | high (spawns) | Apache-2.0 | 0 | `lxml`, `defusedxml`; `soffice` |
| `frontend-design` | 2 | none | low | Apache-2.0 | 0 | — |
| `mcp-builder` | 11 | yes | high (spawns + network) | Apache-2.0 | 0 | `anthropic`, `mcp`; `node`, `npx`, `uv` |
| `pdf` | 12 | yes | high (spawns) | Apache-2.0 | 0 | `pypdf`, `pdfplumber`, `pdf2image`, `Pillow`; `pdftoppm` |
| `pptx` | 58 | yes | high (spawns) | Apache-2.0 | 0 | `python-pptx`, `lxml`, `defusedxml`, `Pillow`; `soffice`, `node` |
| `skill-creator` | 18 | yes | high (spawns + network) | Apache-2.0 | 0 | `PyYAML` |
| `webapp-testing` | 6 | yes | high (spawns + network) | Apache-2.0 | 0 | `playwright`; `npx` |
| `xlsx` | 53 | yes | high (spawns) | Apache-2.0 | 0 | `openpyxl`, `lxml`, `defusedxml`; `soffice` |

| Requirement | Status |
|---|---|
| Discovery, metadata validation | **Verified** (real tree) |
| Task matching | **Verified**: one realistic request per skill selects the expected skill (8/8) |
| Instruction loading | **Verified**: body reaches the agent's system prompt (`### Skill: pdf`) |
| Dependencies and executables | **Verified as records only** — nothing installed, nothing run |
| Script permissions | **Verified as policy**: a script runs as a shell command, so `ask`/`deny` applies; every script-bearing skill is approval-required |
| References and supporting resources | **Verified**: 0 broken, 0 escaping for all eight; the checker is tested against missing and traversal cases |
| Actual script execution | **NOT verified** — deliberately never executed |

Skill findings:

- **S-1 (medium).** Token matching has false positives. `"implement a fix for the parser bug"`
  matches `xlsx` (score 1, on the word "fix"); `"merge these pdf files"` returns `pdf` (score 4)
  followed by `docx` and `xlsx` (score 2, on "files"/"document"). The pipeline reports the scores
  (`skillScores`) and injects up to two candidates into the prompt. It is a ranking, not a decision.
  Negation in descriptions ("do NOT use for PDFs") actively creates matches.
- **S-2 (low).** Skill bodies are injected as instructions with only a `### Skill:` label. The
  contract says they are reference material, not permission — and structurally they *are*, since
  permissions come from the ruleset — but prompt-wise a hostile skill can still try to steer the
  model. It cannot elevate privileges; it can waste a task.

## 5. MCP integration

| Requirement | Status | Evidence |
|---|---|---|
| Server discovery (loader) | **Verified** | 7 servers, 4 disabled, disabled stay inactive, `morpheus` reserved |
| Transport handling | **Partially** | stdio client implemented and tested; remote servers validated but refused by the client |
| Process lifecycle | **Verified** | spawn, `initialize`, `tools/list`, `tools/call`, close; early exit rejects in-flight calls; no orphan process |
| Environment-variable substitution | **Verified** | `{env:VAR}` resolved at spawn; unset variable refuses to start; **host environment is filtered to an allowlist** |
| Connection errors | **Verified** | missing executable, early exit (with stderr tail), handshake timeout, call after close |
| Disabled-server behaviour | **Verified** | cannot be started through the client even if called directly |
| Tool registration | **Verified** | namespaced `<server>_<tool>`, cached listing, unknown tool rejected by name |
| Permission enforcement | **Verified** | every call evaluated; unknown → `ask`; approval relaxes `ask` only; `deny` is final |
| Filesystem confinement | **Fixed and verified** | `roots` required; bare `{home}` rejected; path arguments re-checked after approval |
| Contacting the seven configured servers | **NOT verified** | requires `npx` downloads, network and four credentials |

MCP findings:

- **M-1 (high, fixed).** The migrated `filesystem` server was rooted at the **entire home
  directory**, giving an enabled MCP server read access to SSH keys and every
  `.env` on the machine. It is now `roots: ["{workspace}"]`, enforced at build time and at call time.
- **M-2 (medium, open).** No remote transport client. `context7` and `sentry` (both remote) cannot be
  driven by MORPHEUS's own client; they remain usable only through OpenCode.
- **M-3 (medium, fixed).** A spawned server inherited the whole host environment, including unrelated
  credentials. Now an allowlist plus declared references.
- **M-4 (low, open).** Only tools are supported. MCP also defines resources, prompts and sampling;
  none is implemented.

## 6. Agents and orchestration

| Requirement | Status | Evidence |
|---|---|---|
| Agent discovery | **Verified** | 5 agents load from `agents/`, ids validated, duplicates rejected, `_` fragments skipped |
| Agent selection | **Verified** | deterministic router for single-signal tasks; ambiguous/complex → Leader; a model route must name a registered agent |
| Delegation | **Verified in the pipeline** | `runPlan` starts ready steps, completes or fails them, blocks dependents, sets `needsReplan` |
| Tool access | **Verified** | each agent's compiled profile decides; Leader and Gambler get `deny` for edit and shell |
| Permission enforcement | **Verified** | same engine as everything else; approval cannot override deny |
| Result handling | **Verified** | tool results fed back with `tool_call_id`; denials returned as denials so the model can adapt |
| Error recovery | **Partially** | retry once per step, then fail + replan; no backoff, no alternative-strategy selection |
| **In OpenCode** | **NOT verified** | runtime orchestration is prompt-level; the pipeline is not wired in |

The five Ultimates — what actually exists versus what is planned:

| # | Agent | Definition | Enforced restrictions | Automated orchestration |
|---|---|---|---|---|
| 1 | Ultimate Supreme Leader | yes (`primary`, `leader` profile: no edit, no shell, `subagent` allowed) | **yes** | plan library + `runPlan`; in production it is prompt-level |
| 2 | Ultimate Gambler | yes (`analyst`: no edit, no shell) | **yes** | routed deterministically; MCP EV/sensitivity/Bayes/Wilson tools work |
| 3 | Ultimate Scientist | yes (`researcher`: edit/shell `ask`) | **yes** | routed deterministically; calculation via `morpheus_*` tools |
| 4 | Ultimate Architect | yes (`reviewer`: no edit, shell per policy) | **yes** | routed deterministically; plan/review output only |
| 5 | Ultimate Programmer | yes (`builder`: default policy) | **yes** | routed deterministically; implementation and tests |

No sixth agent is invented. The two imported agents (`code-reviewer`, `web-researcher`) are opt-in
(`--imported`) and their restrictions are enforced by the `auditor` / `web-researcher` profiles, not
by their prompt text.

Orchestration findings:

- **O-1 (high).** The Leader delegates by prompt. Nothing forces it to use the plan graph, and its
  `steps: 40` budget is the only backstop. The plan library is now used by `runPlan`, but only when
  something calls `runPlan`.
- **O-2 (medium).** `experimental.subagent_depth: 2` is a runtime setting; MORPHEUS does not enforce
  a depth of its own, so an embedded runtime would need to add it.
- **O-3 (low).** Agent-to-agent results are free text plus the shared report format; there is no
  typed result schema, so "verified" is a judgement, not a check.

## 7. Security

### Controls and how they were tested

| Control | Test |
|---|---|
| L1 / L2 / L3 enforcement | level table, unknown → ask, profile tightening, L3-intact invariant per profile |
| Shell restrictions | chaining, pipelines, background `&`, newlines, quoting, command substitution |
| Environment-file protection | `.env`, `.env.local`, `.env.production` denied; `.env.example` allowed; `.env.staging` asks; case variants denied |
| Path traversal | `..` normalized before matching, POSIX and Windows forms |
| Filesystem boundaries | workspace escape → `external_directory` (`ask`); MCP `roots` re-checked at call time |
| Secret handling | inline key shapes rejected in providers, MCP, skills; no credential in errors; `describeRequest` exposes header names only |
| MCP permissions | namespaced action, unknown → `ask`, deny not overridable |
| Skill script permissions | script execution is a shell action; Leader/Gambler denied, Programmer `ask` |
| Agent bypass attempts | prompt text cannot create a permission; profile `allow` is a load error; model route must be registered |

### Findings

| ID | Severity | Finding | Status |
|---|---|---|---|
| **C-1** | **Critical** | **Shell chaining bypass.** `evaluate()` matched the whole string against rules, so `ls && sudo pacman -Syu` matched L1 `ls *` and was **allowed**. Same for `echo $(sudo …)` and `git status; rm -rf /`. Any L1 prefix was a skeleton key. | **Fixed**: `;`, `&&`, `\|\|`, newline split into groups; `\|` stages split too; substitution contents evaluated; strictest wins. 5 regression tests. |
| **C-2** | **High** | **Traversal bypass.** Paths were matched literally, so `/work/../.ssh/id_rsa` did not match `*/.ssh/*` and fell through to L1 `read *` → **allowed**. Also `.ENV` / `.KEY` on case-insensitive filesystems. | **Fixed**: lexical normalization + case folding before matching. 4 regression tests. |
| **C-3** | **High** | **No workspace boundary.** `read /etc/passwd` was L1-allowed; nothing distinguished inside from outside the project. | **Fixed**: when a workspace is supplied, a path outside it is also judged as `external_directory` (L2 → `ask`). |
| **C-4** | **High** | **Filesystem MCP exposed the entire home directory**, enabled by default. | **Fixed**: `roots` allowlist required; bare `{home}`/`/`/drive-root rejected at load; enforced again at call time. |
| **C-5** | **Medium** | **MCP child inherited the full host environment**, including unrelated credentials. | **Fixed**: allowlist + declared references only. |
| **C-6** | **Medium** | **Approval could bypass a deny** in the MCP client (found while writing the deny test). | **Fixed**: deny has no approval path; only `ask` is grantable. |
| **C-7** | **Medium** | **Open.** Allowlisted `grep`/`rg` can read a file that `read` denies. Pattern rules cannot see what a binary touches. | Open — needs OS sandboxing (ADR-001). |
| **C-8** | **High** | **Investigated.** The hardening above lives in MORPHEUS's evaluator; OpenCode has its own scanner. Its published design splits compound lines into subcommands and applies rules to each, which is the shape the compiled rules assume — but its zero-command parse is a documented fail-open, and no live session was run here. | **Mitigated**, not closed — `docs/C8_SHELL_BOUNDARY.md`; `docs/TESTING.md` step 6 is the remaining check. |
| **C-9** | **Low** | **Open.** Skill scripts run with user privileges once approved; risk is heuristic. | Open — by design until a sandbox exists. |
| **C-10** | **Low** | **Open.** No audit log of decisions; only the in-memory trace of a pipeline run. | Open. |

C-1 deserves emphasis: it was not a configuration mistake but a **matcher** mistake, and it defeated
three levels of policy at once. It is the reason this audit treats "the rules are correct" and "the
evaluator is correct" as separate claims.

## 8. Integration scenarios exercised

| Scenario | Result |
|---|---|
| Coding task → Programmer → skill → model → authorized `read` → feedback → verified completion | **pass** |
| Gambler asked to run a shell command | **denied, not executed, reported to the model, task `unverified`** |
| Scientist needs a shell command, no approval | **`awaiting-approval`**, nothing executed |
| Same, approved | **executed → completed** |
| Architect asks to edit, approval granted | **still denied** (approval ≠ deny override) |
| Model requests `/w/../.ssh/id_rsa` | **denied by the engine, executor never called** |
| Model requests `/etc/hosts` from workspace `/w` | **`ask`**, not automatic |
| Provider network failure | **`failed`**, no false completion |
| Confident answer, no tool use | **`unverified`** ("a claim, not evidence") |
| Model names an unregistered agent | **rejected** (`RuntimeError`) |
| Plan: step A fails, B depends on A | **A failed, B blocked, `needsReplan`**, B never executed |
| Plan revision keeps completed work | **pass** |
| MCP tool with no rule | **`ask`**; approval executes; deny refuses approval |
| MCP server declares `roots`, path outside | **refused after approval** |

## 9. Verified capabilities

1. One policy compiles to every agent's ruleset; L3 is intact in all of them; profiles can only tighten.
2. Adversarial permission behaviour: chaining, pipelines, substitution, quoting, traversal, casing, workspace escape, profile escalation.
3. Provider request construction, streaming, tool-call assembly, retry policy and error mapping (against a mock).
4. Credential handling: reference-only definitions, env lookup at call time, no value in descriptions or errors.
5. Skill discovery, metadata, licence, reference integrity, risk classification and matching for all eight imported skills.
6. Skill instruction loading into the agent's context, with usage telemetry that stores no task text.
7. MCP loader: transport separation, shim adaptation, `{env:VAR}` only, disabled stays disabled, filesystem roots required.
8. MCP client: handshake, tool namespacing, lifecycle errors, filtered environment, per-call authorization, roots enforcement.
9. Agent discovery and restriction for the five Ultimates plus two opt-in imported agents.
10. Routing and plan validation: registered agents only, cycles and unknown dependencies rejected.
11. End-to-end composition and evidence-based verification, including delegation, blocking and replan.
12. Config generation for the whole system, with unresolved templates and dangling references failing the build.

## 10. Partially implemented

1. **Provider connectivity** — transport proven, no real endpoint contacted. Builtin providers are delegated to the runtime.
2. **Provider protocols** — OpenAI only; Anthropic-compatible is refused, not implemented.
3. **MCP transport** — stdio only; remote servers validate but cannot be driven by MORPHEUS's client.
4. **MCP surface** — tools only; resources, prompts and sampling absent.
5. **Orchestration** — plan graph, delegation and replan work in the pipeline; the production Leader is still prompt-driven.
6. **Error recovery** — one retry, then fail + replan flag; no alternative strategy selection.
7. **Skill execution** — risk and approval gating work; scripts were never run, dependencies never installed.
8. **Skill matching precision** — ranked candidates with known false positives (S-1).
9. **Verification** — evidence-based for tool use and answers; not evidence-based for correctness of the answer itself.

## 11. Missing capabilities

1. An interactive session or TUI (the entry point exists — see §16; it runs one task and exits).
2. Remote MCP client.
3. Anthropic-compatible transport.
4. Provider failover and cost/usage tracking.
5. OS-level sandbox for shell and skill scripts (C-7, C-9).
6. Enforcement of subagent depth and per-task budgets inside MORPHEUS.
7. A typed result schema between agents.
8. An audit log of permission decisions.
9. Encrypted credential storage.
10. Persistent plan state and crash recovery.
11. Automatic memory retrieval into context.

## 12. Prioritized remediation roadmap

**P0 — before any real use**

1. **Verify C-8 in a running OpenCode** (`docs/TESTING.md` step 6). *Updated:* investigated in
   `docs/C8_SHELL_BOUNDARY.md` — the documented scanner splits subcommands, the zero-command
   fail-open is now denied at the policy layer, and one live session remains the last step.
2. **First real run of the generated config** (steps 1–3 of `docs/TESTING.md`); the config dialect is
   still unproven.
3. **Connect one real provider** and re-run the provider scenarios live (streaming, 429, tool call).

**P1 — next milestone**

4. ~~Add `morpheus run` behind `createRuntime`~~ — **done** (§16, `docs/CLI.md`): the CLI is a
   composition of the pipeline, not a second orchestration path.
5. Start one real MCP server (`context7` is credential-free) and confirm tool naming and approval.
6. Implement the remote MCP transport.
7. Enforce subagent depth and per-task budgets in the pipeline.
8. Add a permission audit log (decisions, not content).

**P2 — quality**

9. Improve skill matching: weight multi-token phrases, handle negation, require a minimum score for injection.
10. Add failover and a typed agent result schema.
11. Add the Anthropic-compatible transport.
12. Sandbox shell execution (ADR-001).

## 13. Changes made by this audit

New code:

| File | Purpose |
|---|---|
| `src/providers/client.mjs` | OpenAI-compatible transport: auth, request building, streaming, tools, retries, error mapping |
| `src/mcp/client.mjs` | stdio MCP client: lifecycle, filtered environment, tool registration, per-call permission, roots enforcement |
| `src/runtime/pipeline.mjs` | composition: route → agent → profile → skills → provider → tool → verify → report; `runPlan` delegation |

Hardened:

| File | Change |
|---|---|
| `src/policy/engine.mjs` | shell segmentation (`splitShellSegments`), path normalization (`normalizeResourcePath`), workspace escape (`isOutside`), case folding (C-1, C-2, C-3) |
| `src/mcp/config.mjs` | `roots` allowlist; filesystem server must declare one; bare home/root rejected; `{workspace}` expansion (C-4) |
| `src/config/build-config.mjs` | passes the workspace to MCP expansion; fails on an unexpanded `{workspace}` |
| `src/skills/registry.mjs` | supporting-resource validation (`extractReferences`, `checkReferences`), missing/escaping findings |
| `config/mcp/servers.jsonc` | filesystem server confined to `{workspace}` |
| `scripts/build-config.mjs` | `--workspace`, reference warnings |
| `test/migration.test.mjs` | two assertions updated to the corrected confinement |

New tests: `test/providerclient.test.mjs` (19), `test/mcpclient.test.mjs` (18),
`test/skillsaudit.test.mjs` (11), `test/security.integration.test.mjs` (17),
`test/integration.test.mjs` (14), plus three stdio fixtures under `test/fixtures/`.

Docs updated: `STATUS.md`, `TESTING.md`, `MCP.md`, `SECURITY.md`, this report. `package.json` gained
`test:integration`.

## 14. Honest maturity assessment

Scores are 1–5 (5 = operational and verified against reality).

| Area | Score | Why |
|---|---|---|
| Permission engine | **4** | One decision procedure; adversarial tests; strong invariants. Not the production enforcement point (C-8). |
| Policy content | **4** | 112 global rules, 7 profiles, L3 first-class; limited by pattern matching for shell reads (C-7). |
| Provider layer | **2** | Registry 4, transport 3 against a mock, live connectivity 0. |
| Skills | **3** | Real integrity, provenance and gating; matching imprecise, scripts unproven. |
| MCP | **2** | Loader 4, client 3 against fixtures, real servers 0, remote 0. |
| Agents | **3** | Definitions and restrictions are real and enforced; orchestration is prompt-level in production. |
| Integration | **2** | The composition exists and is tested; it is not the runtime path. |
| Security posture | **3** | Two critical matcher holes closed; no sandbox; runtime parity unverified. |
| **Overall** | **2.5 / 5** | **Coherent core, unwired composition, unverified outside world.** |

Direct answer to the opening question: MORPHEUS is **no longer a set of disconnected modules** — the
permission engine and now the pipeline tie providers, agents, skills and MCP into one decision path,
and the audit found and fixed real defects that only appear when the pieces are combined (C-1 was
invisible to every module's own tests). It is **not yet a platform you can operate**, because the
composition layer has no entry point and nothing in it has touched a real provider, a real MCP
server or a real OpenCode session.

## 15. Reproducing this audit

```sh
npm test                     # 220 pass, 0 fail
npm run test:integration     # the 79 audit tests
node scripts/build-config.mjs
node scripts/skills.mjs validate
```

What these prove: the code paths, the policy decisions, the reference integrity, the process and
HTTP behaviour of MORPHEUS's own clients.

What they do **not** prove: that a real model answers, that a real MCP server handshakes, that
OpenCode accepts the config, or that OpenCode's scanner splits chained commands. Those require the
manual steps in `docs/TESTING.md` and are listed in §11 of `docs/STATUS.md`.

## 16. Addendum — runtime integration pass (same day)

§0–§15 above answered "is this coherent?". This addendum records the follow-up that answered "can
it be used?": an entry point, the C-8 investigation, and a provider smoke procedure.

### 16.1 Delivered

| File | Purpose |
|---|---|
| `bin/morpheus.mjs` | the executable; no logic |
| `src/cli/main.mjs` | arguments, progress, approval prompt, `doctor`, `provider check`, exit codes |
| `src/cli/session.mjs` | configuration load, model resolution, provider client, tool surface, MCP startup, `createRuntime` |
| `src/runtime/tools.mjs` | `read`, `edit`, `shell` — the `shell` tool spawns **no shell** |
| `src/policy/boundary.mjs` | the four-surface guarantee table, fail-open guards, scanner-dependence reporting |

Changed: `src/runtime/pipeline.mjs` gained an `onEvent` progress listener (presentation only, cannot
influence a decision) and resolves a relative path against the workspace before the boundary check;
`src/policy/engine.mjs` appends the fail-open guards to every compiled ruleset and now asserts them
in `assertL3Intact`.

### 16.2 C-8

Investigated from OpenCode's published permission documentation, its `permission.ts` and
`shell/scan.ts` sources, and four public issues. Conclusion: OpenCode v2's scanner emits
subcommands and applies rules to every one, so the compiled rules are the right shape — the audit's
C-1 was a defect in MORPHEUS's matcher, not in the policy. One documented fail-open survives (a
command that parses to zero subcommands, e.g. a bare `> file`), so four narrow `deny` guards were
added to every ruleset. Nothing was executed against a live OpenCode; that remains C-8.6. Full
evidence and the remaining limitations: `docs/C8_SHELL_BOUNDARY.md`.

### 16.3 New finding from the end-to-end test

| ID | Severity | Finding | Status |
|---|---|---|---|
| **I-1** | **Medium** | **Every relative path was treated as outside the workspace.** `authorize()` passed `notes.txt` to `evaluate()` unchanged, so the workspace check called it a traversal and required approval for the most ordinary read. Not a security hole — an approval-fatigue machine, which is how a prompt stops being read. | **Fixed**: relative path arguments are resolved against the workspace first; regression covered by the CLI end-to-end test. |

### 16.4 Results

```
npm test                  244 pass, 0 fail      (220 baseline + 11 shell boundary + 13 CLI)
npm run test:integration  103 pass, 0 fail
node scripts/build-config.mjs  116 global rules (112 + 4 guards), 5 agents, 3 providers, 8 MCP servers, 11 skills
morpheus doctor           exit 0
morpheus run …            exit 1 with "environment variable ONEAI_API_KEY is not set" — honest failure, no false completion
morpheus provider check   exit 2, "credential FAIL env:ONEAI_API_KEY is not set"
```

### 16.5 Maturity, updated

| Area | Before | Now | Why |
|---|---|---|---|
| Integration | 2 | **4** | One entry point calls the tested composition; the whole chain is an end-to-end test. Not yet run against a real model. |
| Security posture | 3 | **3.5** | The boundary is stated per surface and tested; the fail-open class is denied; live session parity still unproven. |
| Provider layer | 2 | **2** | Unchanged on purpose: transport is proven against a mock, no real endpoint has answered. `provider check` exists to settle it. |
| **Overall** | 2.5 | **3 / 5** | **Executable as one application against a mock; not yet connected to the outside world.** |

What still has to be true before "operational": one real provider answered (`docs/PROVIDER_SMOKE_TEST.md`),
and one real OpenCode session passed step 6 (`docs/TESTING.md`). Neither was performed here, and
neither is claimed.
