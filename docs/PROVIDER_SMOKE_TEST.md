# Provider smoke test

The provider transport is proven against a local mock (`test/providerclient.test.mjs`, 19 tests).
This procedure proves it against a real endpoint. It is the only way to move a provider from
"transport implemented" to "connected", and nothing in this repository claims connectivity until it
has been run and passed.

> **Status on this machine (2026-11-29):** not run. No provider credential is present in the
> environment, and no local model server is listening. DNS and TCP to `api.oneaiapikey.com:443` and
> `openrouter.ai:443` are reachable, which proves routing — not authentication. `morpheus provider
> check` exits 2 at the `credential` row, as designed. See `docs/FIRST_REAL_WORLD_EXECUTION.md` §2
> for the exact commands to finish this.

## Rules for credentials

- The key lives in an **environment variable**, named by `config/providers/<id>.jsonc` in
  `credentials.env` (for example `ONEAI_API_KEY`).
- Never paste a key into a chat, a source file, a `.env` committed to the repository, an issue or a
  log. `morpheus` prints the variable **name** and whether it is set — never a value.
- Setting it for one shell is enough for one session:

  ```sh
  # POSIX shell / Git Bash
  export ONEAI_API_KEY='…'        # do not put this in a file that is tracked
  # PowerShell
  $env:ONEAI_API_KEY = '…'
  ```

- Rotate immediately if a key is ever printed or committed.

## Which steps need what

| Step | Needs the credential | Needs network | Needs your approval |
|---|---|---|---|
| `morpheus doctor` | no (reports set/unset) | no | no |
| `morpheus provider check` | **yes** | **yes** | no |
| `morpheus run` with a read-only task | **yes** | **yes** | no (`read` is L1) |
| `morpheus run` that needs `shell` or `edit` under a restricted profile | **yes** | **yes** | **yes** (`ask`) |
| Anything the policy denies | — | — | no; approval cannot override a deny |

## Procedure

```sh
# 0. The provider must be configured and its variable name known.
morpheus doctor
#   providers  oneai 37 models env:ONEAI_API_KEY (unset)   <- name only, never the value

# 1. Set the variable for this shell, then re-check.
export ONEAI_API_KEY='…'
morpheus doctor            # now shows (set)

# 2. Authentication, model selection, basic generation, streaming, error mapping.
morpheus provider check --model oneai/auto
```

Expected output (one line per check; `FAIL` on any line is a real failure):

```
provider check: oneai/auto
  credential   ok   env:ONEAI_API_KEY is set (value not read by this report)
  request      ok   https://api.oneaiapikey.com/v1/chat/completions model=auto bearer set
  generation   ok   4 chars, finish=stop, 0 tool call(s)
  streaming    ok   2 text delta(s), 4 chars, finish=stop
  error-mapping ok  not probed (pass --probe-error to send one deliberately invalid request)

5/5 checks passed against https://api.oneaiapikey.com/v1/chat/completions
```

What each line proves:

| Check | Proves | Does not prove |
|---|---|---|
| `credential` | the variable exists and is non-empty | that the provider accepts it |
| `request` | URL, model id and bearer header are built from the registry entry | that the endpoint is reachable |
| `generation` | **a real completion came back** — the only proof of connectivity | output quality, latency, cost |
| `streaming` | SSE parsing works against this provider's real event framing | token-by-token latency in the UI (the runtime is non-streaming) |
| `error-mapping` | a rejected request maps to `ProviderRequestError`/`ProviderAuthError` instead of a silent success | every error shape the provider can return |

Then the optional failure path (one deliberately out-of-range request):

```sh
morpheus provider check --model oneai/auto --probe-error
#   error-mapping ok   ProviderRequestError HTTP 400: temperature must be …
# If the provider accepts it instead, the line says so — that is not a failure, it is an answer.
```

Finally the same endpoint through the runtime itself:

```sh
morpheus run "read package.json and tell me the version field" \
  --model oneai/auto --agent ultimate-programmer --workspace .
```

Expected: exit 0, `✓ completed`, a model call, one `read` tool call `allow`, and an answer that
names the version. If the model answers without reading anything, the status is `unverified` — that
is the runtime refusing to call a guess evidence.

## Failure modes and what they mean

| Symptom | Meaning | Action |
|---|---|---|
| `credential FAIL … is not set` | the variable is missing in this shell | export it; the process does not read `.env` files |
| `ProviderAuthError … HTTP 401` | key invalid, revoked, or wrong provider | fix the key; the message never contains it |
| `ProviderRequestError … HTTP 400` | model id or a parameter is wrong | check the model id against `morpheus doctor` |
| `HTTP 429` after 3 attempts | rate limited; retries honour `Retry-After` | wait, or pick another model |
| `HTTP 5xx` after 3 attempts | provider unhealthy | retry later; there is no failover chain yet (audit finding P-3) |
| `request timed out after 120000ms` | endpoint accepted the connection and stalled | check the baseURL; proxy/VPN is a common cause |
| `provider "…" is built into the runtime and declares no endpoint` | a builtin provider (`openrouter`, `ollama`) has no `baseURL` here | add one in `config/providers/<id>.jsonc`, or use OpenCode's transport |

## Recording a result

Copy the `provider check` table and the `morpheus run --json` status into the change you are making.
Two lines are enough:

```
provider check oneai/auto  2026-11-29  5/5 (generation, streaming ok)
morpheus run read package.json          exit 0, completed, 1 tool call (read, allow)
```

Do not record the key, the prompt contents or any response body that contains personal data.
