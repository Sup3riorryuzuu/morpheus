# MCP servers

MORPHEUS talks to tools over MCP. Two things live here:

1. **MORPHEUS's own server** (`src/mcp/`), always emitted as `mcp.servers.morpheus`. Its name is
   reserved: a configuration file cannot redefine it.
2. **Imported servers** from `config/mcp/servers.jsonc`, validated by `src/mcp/config.mjs` and
   merged beside it.

## Migrated servers

| Server | Type | Target | Credential variable | State in the source |
|---|---|---|---|---|
| `context7` | remote | `https://mcp.context7.com/mcp` | — | enabled |
| `playwright` | local | `npx -y @playwright/mcp@latest` | — | enabled |
| `filesystem` | local | `npx -y @modelcontextprotocol/server-filesystem` + roots `{workspace}` | — | enabled |
| `notion` | local | `npx -y @notionhq/notion-mcp-server` | `NOTION_TOKEN` | **disabled** |
| `sentry` | remote | `https://mcp.sentry.dev/mcp` | — | **disabled** |
| `supabase` | local | `npx -y @supabase/mcp-server-supabase@latest` | `SUPABASE_ACCESS_TOKEN` | **disabled** |
| `stripe` | local | `npx -y @stripe/mcp --tools=all` | `STRIPE_SECRET_KEY` | **disabled** |

Disabled servers are emitted into the generated config with `disabled: true`. They stay documented
and inactive; importing a server never activates it.

## Adaptations

**Windows spawn shims removed.** The source wrapped every `npx` server as
`["cmd", "/c", "npx", "-y", ...]`. That is host-specific: it fails on Linux and macOS, and it
routes arguments through a second shell. The runtime resolves the executable itself (and handles
`.cmd` shims on Windows), so the portable form is `["npx", "-y", ...]`. Validation rejects a
`cmd`/`powershell`/`sh`/`bash` wrapper, and rejects `sh -c "<line>"` outright rather than guessing
at how to split it — a wrapper with an unparseable single line has to be rewritten by hand.

**Filesystem reach reduced to the workspace.** The source rooted the filesystem server at
the entire user home directory — SSH keys, `.env` files, everything the process
could read. The integration audit changed this: the server now takes an explicit `roots` allowlist,
`["{workspace}"]`, expanded at build time to the project root. `{home}` remains available for a
subdirectory you deliberately choose, but a bare `{home}` (or `~`, `/`, `C:\`) root is a validation
error, not a comment someone can miss. `{home}` is the OS user home, **not** `MORPHEUS_HOME`
(`~/.config/morpheus`); the two are different directories and must not be conflated.

**Credentials are references.** `NOTION_TOKEN`, `SUPABASE_ACCESS_TOKEN` and `STRIPE_SECRET_KEY` are
emitted as `{env:VAR}` and nothing else is accepted. A literal value is a load error.

## Validation rules

Every server, on every build:

- name matches `^[a-z][a-z0-9-]*$`, is not `morpheus`, and is unique;
- `type` is `local` or `remote`, and nothing else;
- `local` has a non-empty string `command` array and no `url`;
- `remote` has an `https` (or loopback `http`) `url` and no `command`;
- `disabled`, when present, is a boolean; `enabled` is rejected — it is the obsolete V1 flag and
  the reason the source's own validator existed;
- `environment` keys are valid variable names and values match `^{env:[A-Z][A-Z0-9_]*}$`;
- `timeout`, when present, is a positive integer;
- `roots` is only valid on a local server, must be non-empty, must be absolute or start with
  `{workspace}`/`{home}`, and may not be a whole home/filesystem root;
- a command invoking `@modelcontextprotocol/server-filesystem` **must** declare `roots` — the rule
  keys off the package name, so renaming the server entry does not avoid it;
- unknown keys are errors, so a typo cannot silently disable a server.

## Permissions

MCP tools are named by the runtime from the server and tool name. MORPHEUS's L1 rules cover
`morpheus_*`. **Every other MCP tool falls through to the default policy, which is `ask`.** That is
deliberate: the imported servers reach a browser, the user's home directory and third-party APIs,
so none of them is automatic. Approval can be granted per call, or per tool if you decide a
specific tool is safe.

The `filesystem` server is confined to its `roots` allowlist twice: at build time (the roots are the
only path arguments it receives) and at call time (`src/mcp/client.mjs` rejects any path argument
that resolves outside them, even for an approved call). It still reaches the whole workspace, which
is why its tools stay `ask`. If you do not need it, delete it from `config/mcp/servers.jsonc`.

## MORPHEUS as an MCP client (`src/mcp/client.mjs`)

`src/mcp/server.mjs` exposes MORPHEUS *as* a server. The client is the other direction: it starts an
imported server, performs the `initialize` handshake, lists its tools and calls them.

- **Transport:** stdio, newline-delimited JSON-RPC 2.0. Remote servers validate but are refused by
  the client — a half-implemented HTTP transport would be worse than an honest error.
- **Environment:** the child receives an allowlist of host variables (`PATH`, `HOME`, `TEMP`, …) plus
  the server's own declared `{env:VAR}` references. It does **not** inherit the whole environment,
  so an imported server cannot read unrelated credentials that happen to be exported. A declared
  variable that is unset refuses to start the server rather than starting it half-configured.
- **Lifecycle:** early exit, missing executable, handshake timeout and post-close calls are distinct
  errors; in-flight calls are rejected on exit; the process is never left orphaned.
- **Permission:** every `tools/call` goes through `evaluate()` with the server-prefixed tool name
  (`filesystem_read_file`). Unreviewed tools are `ask`; an unreviewed name cannot become `allow` by
  being requested. Approval relaxes `ask` only — a `deny` is never overridable.
- **Reach:** with `roots`, path-like arguments are resolved and checked against the allowlist after
  approval.

## Enabling a disabled server

1. Export the variable it needs, e.g. `export NOTION_TOKEN=...`.
2. Delete its `"disabled": true` line in `config/mcp/servers.jsonc`.
3. `node scripts/build-config.mjs`.

Nothing else changes: the command, environment reference and description already travel.

## What was inspected before migrating

No imported command was executed. Each was inspected statically: the package name, the arguments,
the environment it reads, and whether the definition matches the documented MCP transport shape
(stdio for `local`, streamable HTTP for `remote`). `--tools=all` on the Stripe server is preserved
as written, because that is what the source ran — note that it exposes the full tool surface, which
is another reason it stays disabled until deliberately enabled.

## Not verified here

That each of the seven configured servers starts, completes a handshake and lists tools. That
requires network access (`npx` downloads) and, for four of them, credentials. The client itself is
verified against local fixture servers over real stdio (`test/mcpclient.test.mjs`). See
`docs/POST_MIGRATION_AUDIT.md` §5 and `docs/OPENCODE_MIGRATION_REPORT.md` §16.
