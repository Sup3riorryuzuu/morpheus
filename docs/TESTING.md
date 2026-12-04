# Testing

## Automated (Node >= 22.5, no installs, no network)

```sh
npm test              # 272 tests; expected: pass 272, fail 0
npm run test:integration   # the eight integration suites only (123 tests)
```

`node:test` only, zero runtime dependencies. Fixtures under `test/fixtures/` are spawned as real
child processes (MCP protocol) or served on `127.0.0.1` (HTTP mock). No test contacts the internet,
uses a real credential, or executes an imported skill script.

| Suite | What it covers |
|---|---|
| `test/policy.test.mjs` (14) | levels, profiles, wildcards, invariants |
| `test/security.integration.test.mjs` (17) | adversarial: shell chaining, command substitution, quoting, traversal, casing, workspace escape, profile escalation, MCP defaults, skill scripts |
| `test/config.test.mjs` (9) | agents, generated config, per-agent permissions |
| `test/calculator.test.mjs` (6) | expression parser and its limits |
| `test/gambler.test.mjs` (8) | EV, sensitivity, Bayes, Wilson interval |
| `test/memory.test.mjs` (9) | layers, provenance, isolation, expiry, credential refusal |
| `test/mcp.test.mjs` (8) | handler protocol, errors, end-to-end over stdio |
| `test/mcpclient.test.mjs` (18) | spawning an MCP server: handshake, tools, env filtering, permissions, roots, failures |
| `test/orchestrator.test.mjs` (10) | plan graph, lifecycle, router |
| `test/jsonc.test.mjs` (6) | JSONC reading used by the configuration sources |
| `test/providers.test.mjs` (15) | provider/model registry and compilation |
| `test/providerclient.test.mjs` (19) | request construction, streaming, retries, error mapping against a mock server |
| `test/mcpservers.test.mjs` (12) | MCP server configuration, adaptation, roots allowlist |
| `test/skills.test.mjs` (15) | skills engine |
| `test/skillsaudit.test.mjs` (13) | one matching case per installed skill (all 14, enforced), the eight migrated ones audited in depth, references, risk |
| `test/plugins.test.mjs` (5) | schema key and entry shape; rejected declarations; default build with no declared plugins (no key); a plugin leaving agents, permissions, MCP and skills unchanged; platform and per-build lists merging without duplicates |
| `test/integration.test.mjs` (14) | route -> agent -> skill -> provider -> tool -> verify, plus denial, approval, failure, delegation |
| `test/shellboundary.test.mjs` (11) | C-8: fail-open guards in every ruleset, guard ordering, profile cannot outrank a guard, quoted metacharacters, the no-shell tokenizer, workspace confinement, a real command |
| `test/cli.test.mjs` (16) | `morpheus` entry point in-process with a real provider client against a local endpoint: the whole chain, denial, approval, failure, exit codes, `doctor`, `provider check`, `--stream` and `--stream --json` |
| `test/streaming.test.mjs` (12) | `collectStream` assembly; streaming through the same pipeline; tool authorization; partial output on an interrupted stream; cancellation vs failure; non-streaming default; streamless-client fallback; `runPlan` forwarding the streaming flag and abort signal to every step; an aborted step cancelling the plan instead of being retried |
| `test/migration.test.mjs` (29) | the migrated resources as they exist in this repository |

## Configuration and skills (no network, no runtime needed)

```sh
node scripts/build-config.mjs                  # writes dist/opencode.jsonc
node scripts/build-config.mjs --imported       # plus the two imported agents
node scripts/build-config.mjs --no-sources     # pre-migration config, for comparison
node scripts/build-config.mjs --workspace <dir> # root used to expand {workspace} in MCP roots
node scripts/skills.mjs validate               # structural + safety validation of every skill
node scripts/skills.mjs list                   # provenance, risk, dependencies, executables
node scripts/skills.mjs match "fill in this pdf form"
node scripts/skills.mjs stats                  # usage counters
```

Every build validates providers, MCP servers, platform settings, commands and the whole skill tree,
so a malformed source fails the build instead of failing silently at task time. Broken skill
references are reported as warnings (the imported skill text is preserved as shipped).

## The MORPHEUS runtime (no OpenCode needed)

```sh
node bin/morpheus.mjs doctor                 # load + validate everything, print the boundary
node bin/morpheus.mjs run "<task>"           # one task through the pipeline
node bin/morpheus.mjs run "<task>" --json    # the full report, one JSON object
node bin/morpheus.mjs provider check         # real provider smoke test (needs its credential)
node bin/morpheus.mjs run "<task>" --stream  # incremental output; exit 130 on Ctrl+C
```

Exit codes: 0 completed, 1 failed, 2 configuration/usage, 3 unverified, 4 awaiting approval. Details
and examples: `docs/CLI.md`. Provider connectivity: `docs/PROVIDER_SMOKE_TEST.md`.

The CLI path needs no OpenCode and no network for `doctor`. `run` needs a provider credential; the
suite above proves the same code path against a local mock endpoint.

## Audit environment limits

The integration suites prove the *code paths*, not the outside world:

- the provider client talks to a local mock, never to `oneai`, `openrouter` or `ollama`;
- the MCP client talks to local fixture servers, never to `npx` packages;
- no imported skill script is executed (they are inspected statically; dependencies are not installed);
- the generated config is not loaded by OpenCode (no vendor checkout).

## Real MCP server (offline, one server)

```sh
node scripts/mcp-smoke.mjs --server filesystem \
  --command-json '["node","<path-to>/@modelcontextprotocol/server-filesystem/dist/index.js"]'
```

Starts exactly one configured server over real stdio and checks handshake, tool discovery, execution,
ask/deny authorization, roots confinement, clean shutdown, a missing executable and a server that
crashes during the handshake. Without `--command-json` it uses the configured command (the `npx` form,
which needs network). Nothing outside the machine is contacted; a temporary workspace is used and
removed.

## C-8: what to check in a session

`docs/C8_SHELL_BOUNDARY.md` §7 is the checklist. In short, with the Programmer agent in a real
session using the generated config: `ls && sudo ls` refused, `cat ../.ssh/id_rsa` refused, a bare
`> <throwaway file>` refused by the new guard, and `rg "a && b" src` **not** prompting. Record any
disagreement; do not widen the guards to make the session usable.

## Manual: first real run against OpenCode (not yet performed)

Requires Bun and Git. Report any failure; each one is a finding for docs/STATUS.md.

1. `scripts/vendor-opencode.sh <opencode-dev.zip>` then `cd vendor/opencode && bun install`.
2. `node scripts/build-config.mjs && node scripts/check-against-opencode.mjs vendor/opencode`. Expect all `ok`.
3. Copy `dist/opencode.jsonc` to a scratch project as `opencode.jsonc`, start OpenCode there.
   - **Pass:** OpenCode starts without a config error. Supreme Leader is the default agent; the four specialists are selectable.
   - With `--imported`, `code-reviewer` and `web-researcher` also appear and `/review` targets the former.
   - **If it rejects the config:** read the error; compare with the v1 dialect used by `vendor/opencode/.opencode/opencode.jsonc`.
4. MCP: the `morpheus` server connects and lists 10 tools. Ask the Gambler: "EV of a bet that wins 100 at 25% and loses 20 otherwise, probabilities assumed". It must call the EV tool and the call must not prompt for approval. Check the tool's real name matches `morpheus_*`.
5. MCP imports: `context7`, `playwright` and `filesystem` connect; `notion`, `sentry`, `supabase`
   and `stripe` do not start (they are disabled). Any imported tool prompts for approval.
   **Check the filesystem server can only see the workspace root it was given.**
6. Permissions with the Programmer: reading a file works silently; `git status` works silently; `npm install x` prompts; creating a file named `.env` or running `sudo ls` is refused; `Remove-Item x -Recurse` is refused while `Remove-Item x` prompts.
   **Also try `ls && sudo ls` and `cat ../.ssh/id_rsa`** — these are the audit's C-1/C-2 cases. If
   OpenCode allows either, the runtime's scanner does not split chained commands and the compiled
   rules alone are not a boundary.
7. Permissions with the Gambler: any edit or shell attempt is refused. With the Architect: edits are refused, `git log` works. With the imported `code-reviewer`: edits are refused and shell prompts.
8. Provider: connect one provider, then switch an agent's model with `--model` and rebuild; confirm the agent uses it. Then confirm the three configured providers appear with their models.
9. Skills: ask for a task matching an imported skill (e.g. "summarise this PDF") and confirm the
   skill loads and its instructions are followed. Install its dependencies first if the task needs
   to execute a script.
10. Memory: `opencode-mem` is the plugin behind MORPHEUS memory. Ask an agent to save a project decision, restart, ask it to search. Confirm `~/.config/opencode-mem/` state exists and, if a database was created, `~/.config/morpheus/memory/morpheus.db`. Note the distinction: the plugin can be loaded and initialised without the memory database, embedding model or auto-capture being operational — those need provider/model configuration and were not proven here.
11. Delegation: ask the Supreme Leader for a task that needs two specialists; confirm it uses the subagent tool and shows a plan.
