# Architecture

MORPHEUS is an independent Node.js CLI/runtime. OpenCode integration is an optional compatibility
path, not a runtime dependency of `morpheus run`.

## Runtime shape

```text
                         user
                          |
                    MORPHEUS CLI
                    bin/morpheus.mjs
                          |
                     src/cli/*
                          |
                  createSession(...)
                          |
                  MORPHEUS runtime
                src/runtime/pipeline.mjs
                          |
       +------------------+-------------------+
       |                  |                   |
   Agent router       Permission engine   Skill matcher
   agents/*.md        policy/              src/skills/
       |                  |                   |
       +------------------+-------------------+
                          |
                  Provider client
              src/providers/client.mjs
                          |
             OpenAI-compatible HTTP API
                          |
             +------------+------------+
             |                         |
        MORPHEUS tools             Local tools
        calculator, EV,            read / edit /
        memory, MCP                shell (gated)
             |
       SQLite memory store
       ~/.config/morpheus/memory/
```

The standalone path owns task routing, provider requests, tool calling, permission evaluation,
tool execution, verification and reporting. The provider client currently implements the
OpenAI-compatible chat-completions protocol; it does not implement native Anthropic, Google,
Bedrock or other provider-specific wire protocols. Providers without a MORPHEUS-compatible
`baseURL` remain available only through a host that supplies their adapter.

## Optional OpenCode compatibility path

```text
MORPHEUS sources                     OpenCode host (optional)
  agents/                                  |
  policy/                                  |
  config/providers/                        |
  config/mcp/                              |
  config/platform.jsonc                   |
  config/commands.jsonc                    |
       |                                   |
       +---- scripts/build-config.mjs ----> opencode.jsonc
                                            |
                                      OpenCode TUI/server
```

The config builder translates MORPHEUS agents, permissions, providers, MCP servers, skills paths,
commands, settings and plugin declarations into an OpenCode-compatible configuration. OpenCode
then owns that host's TUI, sessions, native provider adapters and runtime behaviour. The generated
configuration is validated against MORPHEUS's known schema assumptions, but actual behaviour remains
version-specific and must be checked against the OpenCode version being used.

## MORPHEUS components

1. **Agents.** Five core agents are defined as Markdown data: Supreme Leader, Gambler, Scientist,
   Architect and Programmer. Their permission profiles constrain what each can do.
2. **Policy.** `policy/permissions.json` is authoritative. The evaluator and compiler implement
   L1 allow, L2 approval and L3 deny, with profile rules unable to override L3. The standalone
   pipeline checks every tool call before execution.
3. **Tools.** MORPHEUS exposes calculator, decision-analysis and memory tools, plus local
   read/edit/shell tools. The permission engine gates execution; an approval can relax `ask`, never
   `deny`.
4. **Providers.** `src/providers/registry.mjs` validates provider/model definitions and credential
   references. `src/providers/client.mjs` performs HTTP chat-completions requests, tool calls,
   streaming and bounded retries for OpenAI-compatible endpoints.
5. **MCP.** The project provides its own MCP server and an stdio MCP client for imported local
   servers. Remote HTTP MCP transport is not implemented in the standalone client.
6. **Skills.** `src/skills/registry.mjs` discovers and validates skills, tracks provenance and risk,
   resolves supporting resources and selects task-relevant instructions for the runtime. Skill
   dependency installation and version management are not implemented.
7. **Memory.** MORPHEUS has a layered SQLite store (`working`, `session`, `user`, `project`,
   `knowledge`) with provenance, deduplication, project isolation, expiry, secret rejection,
   confirmation, deletion and export. Automatic extraction and automatic context injection are
   not yet implemented.
8. **Orchestration.** `src/orchestrator/plan.mjs` provides validated task graphs, dependencies,
   approval states, failure propagation and replanning. The runtime can execute plans through
   `runPlan`; plans are not yet persisted and agents do not yet have a dedicated planning tool.
9. **Events and presentation.** The runtime emits progress callbacks and trace records. A persistent
   event bus and a native full-screen MORPHEUS TUI are not implemented.

## Trust boundaries

- Provider credentials are environment-variable references; secret values are not stored in source
  configuration or emitted in diagnostic reports.
- Credential-free provider definitions are permitted only for HTTP loopback endpoints. Remote
  providers must declare an environment variable.
- Imported MCP servers receive only their declared environment variables plus the explicitly
  allowed base environment. Filesystem servers require explicit roots.
- Skill scripts and high-risk skills require approval according to the skill audit and policy.
- A passing unit or integration test does not prove a real provider, third-party MCP server or
  OpenCode host works in the user's environment. Those need separate smoke tests.
