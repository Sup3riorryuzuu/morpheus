# `morpheus` command line

MORPHEUS has one entry point. It composes the platform through `createRuntime` — the same function
the integration suite exercises — rather than re-implementing routing, authorization or tool
dispatch in a second place.

```
bin/morpheus.mjs  →  src/cli/main.mjs      arguments, rendering, exit codes
                 →  src/cli/session.mjs    load config, build tools, createRuntime
                 →  src/runtime/pipeline.mjs  route → agent → skills → provider → policy → tool → verify
```

| File | Responsibility |
|---|---|
| `bin/morpheus.mjs` | shebang + exit code. No logic. |
| `src/cli/main.mjs` | argument parsing, progress rendering, approval prompt, `provider check`, `doctor`, exit codes |
| `src/cli/session.mjs` | configuration loading, model selection, provider client, tool surface, MCP startup, `createRuntime` |
| `src/runtime/pipeline.mjs` | the runtime itself (unchanged; gains only an `onEvent` progress listener) |
| `src/runtime/tools.mjs` | `read`, `edit`, `shell` for a MORPHEUS run. `shell` spawns no shell. |

Run it with either of:

```sh
node bin/morpheus.mjs run "summarise src/cli/main.mjs"
npm run morpheus -- run "summarise src/cli/main.mjs"     # after `npm link`, the binary is on PATH
morpheus run "summarise src/cli/main.mjs"
```

Node >= 22.5. No dependencies, no install step in this repository.

## `morpheus run "<task>"`

```sh
morpheus run "read notes.txt and summarise it"
morpheus run "compute the EV of a 25% shot at 100 against a 20 loss" --agent ultimate-gambler
morpheus run "fix the failing test" --model oneai/auto --yes
morpheus run "review the design" --agent ultimate-architect --json
```

What happens, in order:

1. `policy/permissions.json`, `agents/*.md`, `_contract.md`, `skills/`, `config/providers/*.jsonc`,
   `config/mcp/servers.jsonc` and `config/platform.jsonc` are loaded and validated. A malformed
   source is exit 2 before any model call.
2. A model is resolved against the provider registry (`--model`, then `$MORPHEUS_MODEL`, then the
   platform default if the registry can serve it, then the first configured model — the last case
   prints a note, it never picks silently).
3. The provider client is built. The credential is read from the environment variable the provider
   declares **at call time**; it is never printed.
4. Tools are assembled: MORPHEUS's own ten tools (`morpheus_calculate`, `morpheus_expected_value`,
   `morpheus_bayes_update`, `morpheus_memory_*`, …) in-process, plus `read`, `edit` and `shell`.
5. Imported MCP servers start only with `--mcp` (they need `npx` downloads and network). A server
   that fails to start is a warning, not a crash; remote servers are reported as unsupported.
6. The task runs through the pipeline: routing, agent, skills, provider request, a permission
   decision per tool call, execution, feedback, evidence-based verification.
7. Progress goes to stderr, the answer and the report go to stdout, and every resource is closed.

### Options

| Option | Meaning |
|---|---|
| `--agent <id>` | start with this agent instead of routing the task |
| `--model <provider/model>` | model for this run |
| `--workspace <dir>` | directory the task works in (default: current directory) |
| `--home <dir>` | MORPHEUS state directory (default `$MORPHEUS_HOME`, else `~/.config/morpheus`) |
| `--yes` | approve every `ask` decision. **Never overrides a `deny`.** |
| `--mcp` | start enabled imported MCP servers |
| `--max-steps <n>` | tool-call budget (default 20) |
| `--stream` | print assistant text as it arrives; the answer is not repeated in the summary |
| `--json` | one JSON report on stdout, no progress (implies no streaming) |
| `--imported` | also load the two imported agents (doctor) |

### Exit codes

| Code | Status | Meaning |
|---|---|---|
| 0 | `completed` | evidence-backed: the model used a tool and every call was allowed |
| 1 | `failed` | provider error, unexpected failure, or a refused run |
| 2 | usage | bad arguments, unknown agent, no provider configured, missing credential |
| 3 | `unverified` | an answer without evidence, or a tool denied by policy |
| 4 | `awaiting-approval` | an `ask` decision with no approval granted |
| 130 | `aborted` | interrupted with Ctrl+C; resources are still closed |

`unverified` and `awaiting-approval` are not errors: they are the runtime refusing to claim work it
cannot prove. `--yes` turns the second into approval; nothing turns a `deny` into approval.

## `morpheus doctor`

Loads every source and reports what would run: compiled rule counts and levels, agents, providers
with the credential **variable name** and whether it is set, MCP servers (enabled/disabled/remote),
skills, the resolved model, the tool surface, streaming and approval defaults, whether the state and
workspace directories are writable, and the security boundary per surface. It states explicitly that
network reachability is *not* tested there — that is what `provider check` is for.

```sh
morpheus doctor
morpheus doctor --json
```

Exit 0 when the configuration loads and a model resolves; 2 when a model cannot be resolved (with
the reason). It never contacts a provider.

## `morpheus provider check`

The provider smoke test: authentication, model selection, a real generation, a real stream, and
optionally error mapping. **It contacts the provider over the network** and needs the provider's
credential variable set in your environment. It prints the variable *name*, never the value.

```sh
morpheus provider check --model oneai/auto
morpheus provider check --model oneai/auto --probe-error
```

See `docs/PROVIDER_SMOKE_TEST.md`.

## What the CLI does not do

- It does not run OpenCode. It is MORPHEUS's own runtime path; OpenCode remains the TUI/session
  front end for the same configuration, and enforces permissions with its own scanner
  (`docs/C8_SHELL_BOUNDARY.md`).
- It does not stream model output to the terminal. The runtime uses the non-streaming chat endpoint;
  streaming is exercised by `provider check` and by `test/providerclient.test.mjs`. Wiring streaming
  into `runTask` is a follow-up, not a claim.
- It does not install skill dependencies (LibreOffice, poppler, `python-docx`, …). A task that needs
  one fails with the tool's own error.
- It does not start remote MCP servers: MORPHEUS's MCP client is stdio-only.
- It does not persist sessions. Plan state and conversation history are in memory for one run.
