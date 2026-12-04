# Roadmap

MORPHEUS's primary runtime is its independent CLI and pipeline. OpenCode config generation is an
optional compatibility path. Statuses below describe code present in this repository; a completed
local test does not imply a live provider or third-party service has been verified.

| Phase | Scope | Status |
|---|---|---|
| 0 Investigation | OpenCode source review, licensing, architecture decision | **done** |
| 1 Foundation | project layout, config loading, CLI, task lifecycle, runtime composition | **partial**: standalone CLI and task pipeline exist; interactive sessions, native TUI and persistent event bus are not implemented |
| 2 Providers | registry, credentials, transport, streaming, tool calling, custom endpoints | **partial**: validated registry and OpenAI-compatible HTTP client are implemented and tested against mocks; real provider smoke tests, native non-OpenAI protocols and provider failover remain |
| 3 Agents | five Ultimates, per-agent models, structured output | **partial**: five agents, profiles and model selection exist; structured output is prompt-level, not schema-enforced |
| 4 Tools & permissions | filesystem, shell, calculator, approvals, audit | **partial**: calculator/decision/memory tools and gated local read/edit/shell tools exist; durable audit log and OS-level sandboxing remain |
| 5 Orchestration | planning, delegation, dependencies, parallelism, recovery | **partial**: validated task graphs, dependency-aware sequential `runPlan` execution and replanning are wired into the runtime; parallel execution, agent-facing planning tools, persistent plans and crash recovery remain |
| 6 Skills & MCP | discovery, trust, permissions, server integrations | **partial**: task-matched skill selection, risk checks and stdio MCP client/server are implemented; remote HTTP MCP, dependency installation and skill versioning remain |
| 7 Memory | layers, provenance, retrieval, deletion | **partial**: layered SQLite store and memory tools are implemented; automatic extraction and automatic context injection remain |
| 8 Domain intelligence | science and decision tools | **partial**: calculator, EV, sensitivity, Bayesian update and proportion intervals exist; unit-aware calculation, symbolic math, simulation and data analysis remain |
| 9 Expansion | UI, user-created agents, plugin ecosystem, release tooling | **partial**: agents can be added as Markdown; native TUI, user-facing plugin management, packaging and release automation remain |

## Recommended next milestones

1. **Real provider smoke test.** Use a provider credential in the user's own environment and verify generation, tool calls and streaming. The repository's mock-server tests do not prove a remote provider works.
2. **Memory acceptance test.** Verify write, close/restart, retrieval in a new session, project isolation, confirmation, deletion and expiry against the actual MORPHEUS SQLite store. Test the separate `opencode-mem` plugin independently; it is not the same memory implementation.
3. **OpenCode compatibility test (optional).** Build the config on the target machine, load it with the intended OpenCode version, and verify plugins, skills, MCP tools and permission behaviour there.
4. **Persistent orchestration.** Add agent-facing plan tools and durable plan state, with restart recovery and explicit approval transitions.
5. **Audit and security hardening.** Add a redacted append-only tool decision log, then evaluate OS-level sandboxing for filesystem and shell operations.
6. **Platform UX.** Add interactive sessions, native TUI, setup/provider onboarding, diagnostics, packaging and upgrade flows.
7. **Scientific expansion.** Add units, symbolic math, simulation and data-analysis tools with deterministic tests and approval boundaries.

Do not label the platform operational until a real provider run, memory acceptance test and security review have passed.
