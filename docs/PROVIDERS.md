# Providers and models

MORPHEUS is API-first: it does not bundle model weights or a local inference engine. It has its own
HTTP provider client for OpenAI-compatible chat-completions endpoints, and an optional OpenCode
config adapter for providers served by OpenCode's native adapters. Provider definitions are loaded
from `config/providers/*.jsonc`; remote credentials are **environment variable names**, never values.

## Optional OpenCode-native providers

When using the generated config with OpenCode, its host supplies adapters for OpenAI, Anthropic,
Google Gemini, Google Vertex, DeepSeek, Mistral, Groq, xAI, Azure, Amazon Bedrock, OpenRouter,
OpenCode Zen, GitHub Copilot, Ollama, LM Studio, vLLM and compatible endpoints. These native
adapters are not automatically available to the standalone MORPHEUS HTTP client.

MORPHEUS adds on top:

| Piece | Where |
|---|---|
| Validated provider + model registry | `src/providers/registry.mjs` |
| Migrated provider definitions | `config/providers/*.jsonc` |
| Compilation into the runtime config | `src/config/build-config.mjs` → `providers` |
| Tests | `test/providers.test.mjs`, `test/migration.test.mjs` |

## The three migrated providers

| id | Name | Endpoint | Credential variable | Models | Standalone HTTP client |
|---|---|---|---|---|
| `oneai` | OneAI | `https://api.oneaiapikey.com/v1` | `ONEAI_API_KEY` | 37 | Yes, OpenAI-compatible |
| `openrouter` | OpenRouter | `https://openrouter.ai/api/v1` | `OPENROUTER_API_KEY` | provider catalogue | Yes, OpenAI-compatible |
| `ollama` | Ollama (hosted) | `https://ollama.com/v1` | `OLLAMA_API_KEY` | provider catalogue | Yes, OpenAI-compatible |

`oneai` keeps the source's package (`@opencode/ai/providers/openai-compatible`), endpoint and all
37 model ids and display names exactly. It also keeps the three routing models `auto`,
`auto:best` and `auto:cheap`, marked `role: "router"` in the registry.

`openrouter` uses OpenRouter's documented OpenAI-compatible endpoint in the standalone client. Its
catalogue is provider-owned, so model slugs are accepted as `openrouter/<author>/<model>` and are
not enumerated by the local registry.

The source configuration reached its keys with `{file:./secrets/...}`. MORPHEUS does not read
secret files (ADR-004, `docs/SECURITY.md`), so all three now reference an environment variable.
To configure them:

```sh
export ONEAI_API_KEY=...          # PowerShell: $env:ONEAI_API_KEY = "..."
export OPENROUTER_API_KEY=...
export OLLAMA_API_KEY=...
node scripts/build-config.mjs     # emits settings.apiKey = "{env:ONEAI_API_KEY}" etc.
```

Nothing else is required. The generated config carries the reference `{env:VAR}`; the runtime
resolves it from the environment of the process it runs in.

## Adding a provider

```sh
cp config/providers/_custom-compatible.example.jsonc config/providers/my-gateway.jsonc
# replace every PLACEHOLDER with a real value from the provider's documentation
node scripts/build-config.mjs
```

For standalone `morpheus run`, the direct HTTP client currently supports OpenAI-compatible
chat-completions framing. An Anthropic-compatible definition can validate for the OpenCode host,
but the standalone client refuses it rather than guessing a different protocol.

Validation runs on every build and rejects:

- unresolved `PLACEHOLDER` values, so a template cannot quietly become live;
- an inline credential or a value that looks like one (`sk-…`, `Bearer …`, `AKIA…`, private key);
- `credentials.env` that is not an environment variable name (including all-caps values that
  happen to match the key shapes above);
- a non-builtin provider missing `package`, `protocol` or `baseURL`;
- a remote provider missing `credentials.env`; credential-free providers are allowed only on HTTP
  loopback endpoints (for example a local Ollama server);
- an endpoint that is not `https` (or `http` on loopback, for a local model server);
- duplicate or reserved provider ids;
- model metadata of the wrong type, an unknown model key, or an invalid `role`.

## Model metadata

A model entry supports:

```jsonc
"coder-fast": {
  "name": "Fast coding model",
  "limit": { "context": 200000, "output": 16000 },   // emitted to the runtime
  "capabilities": { "tools": true, "vision": false, "streaming": true, "reasoning": false },
  "role": "coding"                                     // router | coding | reasoning | general | fast
}
```

`limit` is emitted to the runtime config. `capabilities` and `role` stay in MORPHEUS: they are
used for selection and reporting and are not written into a schema field whose exact name is
unverified. Anything unknown stays `null` — a missing capability is never reported as `false`.

None of the migrated OneAI models carries capability metadata, because the source recorded none.

## Switching models

```sh
# one agent
node scripts/build-config.mjs --model ultimate-programmer=oneai/qwen-qwen3.8-27b:free
# or set MORPHEUS_MODEL=ollama/<model-id> in your environment for a default selection
```

Only the first `/` separates provider from model, so ids containing `/` or `:`
(`openrouter/moonshotai/kimi-k2`, `oneai/auto:best`) resolve correctly.

## Local inference is optional

`ollama.jsonc` points at the hosted endpoint the source used and therefore retains `OLLAMA_API_KEY`.
For a local daemon, copy it and set `baseURL` to `http://127.0.0.1:11434/v1`, then remove the
`credentials` object. The standalone client permits credential-free HTTP only on loopback addresses
(`127.0.0.1`, `localhost` or `::1`); it sends no Authorization header in that case. Non-loopback
HTTP is refused. Nothing in MORPHEUS requires local inference, and no GGUF-specific design was introduced.

## What is verified, and what is not

Verified: the definitions parse, validate, compile, and resolve by reference (`npm test`).

Not verified here: that any provider actually answers. That needs a real credential and a network
call, which this migration deliberately did not perform. See
`docs/OPENCODE_MIGRATION_REPORT.md` §16 for the exact manual steps.
