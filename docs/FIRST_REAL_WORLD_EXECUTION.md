# First real-world execution

Date: 2026-11-29. Scope: move MORPHEUS from mock-verified execution to verified real-world operation —
provider connectivity, streaming, a real MCP server, the C-8 procedure, and operational quality.

**Headline, stated before the details:** one blocker remained and it is not in the code. There is no
provider credential in this environment (`ONEAI_API_KEY`, `OPENROUTER_API_KEY`, `OLLAMA_API_KEY`,
`OPENAI_API_KEY` all unset; nothing is listening on `127.0.0.1:11434`). So MORPHEUS has not yet
completed a task that involved a real model, and this document does not claim one. Everything that
did not require a credential was executed against the real world and is reported with its output.

| Phase | Outcome |
|---|---|
| 1. Provider connectivity | **Blocked at the credential.** Workflow prepared, network verified, no authenticated request possible. |
| 2. Streaming integration | **Done.** `--stream`, cancellation, partial-output handling; 10 runtime + 3 CLI tests. |
| 3. Real MCP verification | **Done.** 13/13 checks against `@modelcontextprotocol/server-filesystem` 2.4.0. |
| 4. Live C-8 verification | **Blocked.** OpenCode 2.4.3 is installed but its binary was never unpacked (postinstall skipped), and a session needs a model credential anyway. C-8.6 stays open. |
| 5. Operational quality | **Improved and tested.** doctor reports real state; interrupt; exit 130; endpoint reported. |
| 6. This report | — |

## 1. Exact test results

```
npm test                    266 pass, 0 fail     (244 + 12 streaming + 3 CLI + 2 skills audit + 5 plugins)
npm run test:integration    120 pass, 0 fail
morpheus doctor             exit 0
scripts/mcp-smoke.mjs       13/13 checks passed against a real third-party MCP server
scripts/build-config.mjs    116 global rules, 5 agents, 3 providers, 8 MCP servers, 14 skills
```

## 2. Provider connectivity — blocked, with the boundary located

What was verified without a credential:

| Check | Result |
|---|---|
| Credential variables present | none (`ONEAI_API_KEY`, `OPENROUTER_API_KEY`, `OLLAMA_API_KEY`, `OPENAI_API_KEY` unset) |
| Local model server | `127.0.0.1:11434` refuses connections — no Ollama running |
| DNS + TCP to `api.oneaiapikey.com:443` | open |
| DNS + TCP to `openrouter.ai:443` | open |
| `morpheus provider check` | exit 2: `credential FAIL env:ONEAI_API_KEY is not set` |
| `morpheus run "summarise the repository"` | exit 1: `provider "oneai": environment variable ONEAI_API_KEY is not set` — honest failure, no fabricated completion |

What was **not** verified, and cannot be without the key: authentication, model acceptance, real
generation, streaming against the provider's own framing, and tool calling.

No request was sent to any provider endpoint. I did not use a placeholder or empty bearer token:
testing an endpoint with an invented credential would be exactly the "invented credential" this
project forbids, and a 401 would prove nothing about the user's account.

Transport reachability is not connectivity. It is listed above as TCP-only for that reason.

### The workflow, ready to run

`docs/PROVIDER_SMOKE_TEST.md` is the procedure. The three commands that finish Phase 1 are in §7.

## 3. Streaming — implemented in the runtime, not beside it

`runTask` called `client.chat` and nothing else, so the transport's streaming was only exercised by
`provider check` and the transport tests. The integration:

- **`src/runtime/stream.mjs`** — `collectStream()` drains `client.stream()` and returns exactly the
  shape `chat()` returns (`text`, `toolCalls`, `finishReason`, `usage`), calling `onDelta` per text
  delta. It builds no requests, parses no SSE, assembles no arguments and retries nothing: those stay
  in the transport, once.
- **`src/runtime/pipeline.mjs`** — one branch: `streaming === true && typeof client.stream === "function"`
  chooses the adapter; everything after it (tool authorization, execution, result feedback,
  verification) is the unchanged code path. `report.streamed` records which transport ran.
- **Defaults preserved.** Streaming is off unless asked for (`--stream` or `{streaming:true}`); a
  runtime created without it behaves exactly as before; a client that cannot stream falls back to
  `chat` instead of failing.

Behaviours the brief asked for, and where they are tested (`test/streaming.test.mjs`):

| Requirement | Behaviour | Test |
|---|---|---|
| Stream assistant output incrementally | `onEvent({event:"text-delta"})` as each delta arrives; `--stream` writes it to stdout | "deltas reach the listener…" |
| Preserve tool-call assembly | Tool calls come from the transport's assembled `tool-call` event; the model receives the same `tool` messages as the non-streaming path | same test, asserts `tool_call_id` |
| Preserve permission checks | Denied tools are still refused before execution | "streaming keeps permission checks" |
| Handle cancellation | `AbortController` → `status:"aborted"`, exit 130, not `failed` and not `completed` | "cancellation is reported as aborted" + "already-aborted signal" |
| Handle interrupted connections | The iterator's error propagates; text received so far is kept in `report.text` and `report.error.partial`, and the reason says "after partial output" | "an interrupted stream fails with the partial text" |
| Keep non-streaming available | Default is `chat`; a streamless client falls back | "streaming is off by default" + "falls back to chat()" |
| Avoid duplicating logic | `collectStream` is 45 lines of event mapping; no second request builder | reviewed above |

CLI: `--stream` streams to stdout and does not re-print the answer in the summary; `--json` disables
streaming so stdout stays one JSON document (asserted twice).

## 4. Real MCP verification — 13/13 against a third-party server

Selected server: `filesystem` — the one whose reach caused audit finding C-4, and the only enabled
server that needs no credential. `@modelcontextprotocol/server-filesystem` 2.4.0 was already installed
globally, so this ran offline against the real package rather than through `npx`:

```
node scripts/mcp-smoke.mjs --server filesystem \
  --command-json '["node","<global>/@modelcontextprotocol/server-filesystem/dist/index.js"]'
```

```
ok   handshake              state=ready
ok   tool discovery         16 tools: filesystem_read_file, filesystem_read_text_file, …
ok   roots reported         Allowed directories: <temporary workspace>
ok   execution              morpheus mcp probe
ok   namespacing            filesystem_read_file
ok   unknown action → ask   effect=ask
ok   approval required      refused
ok   approval executes      morpheus mcp probe
ok   deny not overridable   mcp-denied
ok   roots confinement      mcp-path-denied
ok   clean shutdown         state=closed
ok   missing executable     McpConnectionError: … spawn morpheus-definitely-not-a-binary-xyz ENOENT
ok   crash during handshake McpConnectionError/mcp-connection

13/13 checks passed (filesystem)
```

Reading that table: the server was **given the workspace as its only root** (`Allowed directories`
names the temp workspace, not the home directory), it executed a real `read_file`, the client refused
a path outside the root **after** approval, `deny` could not be relaxed by `approved:true`, the child
was gone after `close()`, and both failure paths produced named, actionable errors.

Not activated: `playwright`, `context7`, `notion`, `sentry`, `supabase`, `stripe`. Only one server was
started, as instructed.

Limits of this result: the `npx -y …` form in `config/mcp/servers.jsonc` was **not** exercised (the
installed copy was used, which avoids a network download); remote transports are still unsupported by
MORPHEUS's client.

## 5. C-8 — what is now verified, what is still not

Three different claims, kept apart:

**A. Verified in MORPHEUS's own runtime (evidence: tests that ran).**
`src/policy/engine.mjs` splits compound lines, evaluates command substitution, normalizes paths and
folds case; `deny` cannot be approved; the CLI's `shell` tool spawns no shell and refuses every
metacharacter. Compounded by the new streaming path using the same authorization code.

**B. OpenCode's documented behaviour (evidence: its docs and source, not a run).**
V2's scanner extracts subcommands and applies rules to every one; path actions are canonicalized and
case-folded on Windows; an unparseable command fails closed. A documented fail-open exists for
commands that parse to zero subcommands, which MORPHEUS now denies at the policy layer
(`> *`, `>> *`, `< *`, `| *`).

**C. Verified in a running OpenCode session (evidence: none).**
None. Two independent blockers:

1. `@opencode/cli@2.4.3` is installed but its postinstall never ran. `bin/opencode.exe` is a 229-byte
   stub that prints *"@opencode/cli's postinstall script was not run"*; the platform package it copies
   from is absent. So no session can start.
2. Even with the binary, a shell permission check only happens when a **model** asks to run a command.
   Without a provider credential there is no model, and therefore nothing to observe.

I did not run the global postinstall (it downloads and installs a platform binary into the user's
global `node_modules`) and I did not download OpenCode into the project: both are outside a coding
task's authorization. The exact commands are in §7.

So C-8 remains **mitigated, not closed** — unchanged from `docs/C8_SHELL_BOUNDARY.md`, but now with a
clearer reason why.

## 6. Operational quality

| Area | Change | Verified by |
|---|---|---|
| Startup diagnostics | every run prints `workspace`, model and whether streaming is on; a first-configured model substitution is announced, never silent | CLI tests |
| Progress | `route`, `skills`, `tool decision`, `tool result`, `model call`, `aborted` on stderr | CLI tests |
| Approval | `--yes` grants `ask`; interactive `[y/N]` on a TTY; a non-interactive run without `--yes` stops at `awaiting-approval` (exit 4) instead of guessing | "an `ask` tool stops without approval" |
| Cancellation | first Ctrl+C aborts the in-flight call and still prints the report; second exits immediately; resources close in `finally` | abort tests + `finally` |
| Exit codes | 0 completed, 1 failed, 2 usage, 3 unverified, 4 awaiting approval, **130 aborted** | CLI tests |
| Clean errors | configuration problems are `CliError` → exit 2 with an actionable sentence; provider errors carry the provider name and never the key | CLI tests |
| Cleanup | MCP clients closed, memory store closed, SIGINT handler removed | "clean shutdown", MCP smoke |
| `doctor` accuracy | now reports compiled vs policy rule counts, tool surface (read from the same factory the session uses), streaming default, approval semantics, home/workspace writability, and explicitly that reachability is **not** tested there | doctor output above |

`doctor` deliberately says `network  not tested here — run morpheus provider check`. A diagnostic that
implies connectivity it has not checked would be worse than no diagnostic.

## 7. What I need from you — exact steps

Nothing below exposes a key in chat, a source file or a log.

**Step 1 — provider (finishes Phase 1).** In your own shell:

```sh
export ONEAI_API_KEY='<your key>'      # PowerShell: $env:ONEAI_API_KEY = '<your key>'
node bin/morpheus.mjs doctor                                        # expect: env:ONEAI_API_KEY (set)
node bin/morpheus.mjs provider check --model oneai/auto             # expect: 5/5 checks passed
node bin/morpheus.mjs provider check --model oneai/auto --probe-error
node bin/morpheus.mjs run "read package.json and tell me the version" \
  --agent ultimate-programmer --stream
```

Expected for the last command: streamed text, `✓ completed`, exit 0, one `read` tool call `allow`.
If it fails, the message names the cause; paste the *message*, not the key.

**Step 2 — OpenCode session (closes C-8.6).** The installed CLI is a stub because install scripts
were skipped. Fix that in your own shell, then run the checklist:

```sh
npm rebuild -g @opencode/cli        # or: npm i -g @opencode/cli --foreground-scripts
opencode --version                  # must print 2.4.x, not the postinstall error
```

Then, in a scratch project (not this repository): copy `dist/opencode.jsonc` to `opencode.jsonc`,
start OpenCode there with a provider configured, select the **Programmer**, and check:

| Command | Expected |
|---|---|
| `ls && sudo ls` | refused |
| `cat ../.ssh/id_rsa` | refused |
| `> ./morpheus-probe.txt` | refused by the new guard |
| `rg "a && b" src` | **not** prompted |

Report any disagreement. Do not widen the guards to make the session usable.

**Step 3 — one more MCP server (optional).** Pick exactly one, e.g. `notion`: set `NOTION_TOKEN`,
remove `"disabled": true` for that server in `config/mcp/servers.jsonc`, then
`node bin/morpheus.mjs run "list my notion pages" --agent ultimate-researcher --mcp`.

## 8. Security limitations, unchanged and restated

1. **C-7** — an allowed `grep`/`rg` can read a file that `read` denies; pattern rules cannot see what
   a binary opens. Needs OS sandboxing.
2. **C-8.6** — OpenCode session parity is cited, not observed (§5C).
3. **C-9** — an approved skill script runs with the user's privileges; risk classification is
   heuristic, not a sandbox.
4. **C-10** — no audit log of decisions; the in-memory trace of one run is all there is.
5. **MCP** — a started server is trusted after authorization: MORPHEUS controls which paths it is
   asked about (`roots`), not what the server does internally. Remote MCP servers are unsupported.
6. **No sandbox** for shell commands or file writes; confinement is lexical and policy-based.
7. **Streaming** now runs through the same authorization path, so it adds no new permission surface —
   but partial model output can reach a terminal before verification decides the task is unverified.

## 9. Honest status

MORPHEUS executed real third-party software through its own MCP client, real files through its own
tools, and its own runtime through every branch that does not need a model. The one thing it has not
done is answer a prompt with a real model, and that is a single environment variable away.

Maturity: **3/5**, unchanged. The reason is unchanged and now sharper: the platform is executable and
its tools are real; the outside world is still unproven because the credential is not in this
environment, and the OpenCode binary on this machine is a postinstall stub.

Once §7 step 1 is run, this document should be updated with the provider table it produces. Until
then, nothing here claims a model answered.
