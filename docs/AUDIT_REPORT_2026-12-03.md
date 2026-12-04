# MORPHEUS code audit — 2026-12-03

## Scope

Reviewed the uploaded `morpheus.zip` in an isolated working copy. The archive contained 543 ZIP
entries (428 files), including source, configuration, tests, documentation, generated config output
and historical backups. No original user files were modified.

This was a code-level audit and repair pass, not a formal security proof or a live deployment test.

## Changes made

### 1. Memory input validation

`src/mcp/tools/memory.mjs` now rejects malformed input before it reaches SQLite:

- TTLs must be non-negative safe integers, and the computed expiry must remain a safe integer.
- Timestamps must be finite safe integers.
- Project names must be strings; project-layer memories require a non-empty name.
- Tags must be unique, non-empty, no more than 64 characters each, and no more than 32 tags.
- Search/list limits must be positive safe integers and are still capped at the existing maximum.
- Confirm/delete IDs must be positive safe integers.

Regression tests cover invalid TTLs, oversized TTLs, invalid tags, invalid limits, timestamps and IDs.

### 2. Credential-free local provider support

The provider registry previously required `credentials.env` for every provider, and the transport always
constructed a Bearer header. That contradicted the local Ollama setup instructions, which explicitly
said that a local loopback endpoint needs no credential.

The registry now permits a provider without `credentials.env` only when its endpoint is HTTP loopback
(`127.0.0.1`, `localhost` or `::1`). Remote providers still require an environment-variable
credential reference. The client omits the Authorization header for the local unauthenticated case.
The CLI's `provider check` reports this accurately and can test the local endpoint.

### 3. OpenRouter in the standalone provider client

The OpenRouter definition now includes its official OpenAI-compatible API base URL,
`https://openrouter.ai/api/v1`, so the independent MORPHEUS HTTP client can use it directly.
The provider's model catalogue remains provider-owned; pass model slugs explicitly, such as
`openrouter/anthropic/claude-sonnet-4`.

OpenRouter documents this base URL and chat-completions endpoint at
https://openrouter.ai/developers and
https://openrouter.ai/docs/api/api-reference/chat/send-chat-completion-request.

### 4. Architecture and status documentation

Updated the README, package description, architecture, roadmap, status and provider documentation to
reflect the actual code:

- MORPHEUS's standalone CLI/runtime is the primary path.
- OpenCode config generation is optional compatibility, not a dependency of `morpheus run`.
- MORPHEUS has its own provider client and tool loop, with OpenAI-compatible HTTP framing.
- The remaining gaps are documented instead of being described as completed.

## Verification performed

Environment: Node v22.16.0, npm 10.9.2. No dependency installation was needed.

| Check | Result |
|---|---:|
| `npm test` | 272 passed, 0 failed |
| `npm run test:integration` | 123 passed, 0 failed |
| `node --check` for all 104 `.mjs` modules | 104 passed |
| `node bin/morpheus.mjs doctor --json` | exit 0 |
| `node scripts/build-config.mjs --out <temporary-file>` | exit 0 |
| `node scripts/skills.mjs validate` | 14 skills validated; 7 high-risk skills correctly marked approval-required |

The integration tests use local mock HTTP servers and fixture processes. They do not contact a real
model provider or prove external credentials work.

## Still incomplete / not verified

These are genuine remaining milestones, not silently treated as finished:

- No real external provider request was made in this audit. OpenRouter's URL and request shape are
  configured and tested locally; account authentication, model availability, rate limits and real
  output still need a user-environment smoke test.
- The generated OpenCode config was built but not loaded by the target OpenCode installation in this
  audit environment. Its host-specific plugin, skill and permission behaviour remains unverified.
- The external `opencode-mem` plugin's database, embedding model, auto-capture and UI remain separate
  from MORPHEUS's own SQLite memory and were not operationally verified here.
- Native TUI, interactive multi-turn sessions, persistent plan state, crash recovery, agent-facing
  planning tools, parallel plan execution, a durable audit log and OS-level sandboxing are not
  implemented.
- Remote HTTP MCP transport and Anthropic-compatible provider transport are not implemented in the
  standalone client.
- Memory auto-extraction and automatic context injection are not implemented; memory tools are
  available to agents.
- Provider failover, cost dashboards, symbolic math, simulation and data-analysis tools remain
  roadmap items.
- `node:sqlite` is experimental in Node 22.

See `docs/ROADMAP.md` for the recommended order of the next milestones.
