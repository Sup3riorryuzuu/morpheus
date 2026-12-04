# MORPHEUS

**Development status: Alpha (0.2.0).** An independent multi-agent AI platform and CLI, with optional compatibility for
[OpenCode](https://github.com/anomalyco/opencode). One platform, multiple specialist agents, configurable
model providers.

MORPHEUS has its own CLI, runtime pipeline, permission engine, provider transport, local tools, MCP
server, skills engine and SQLite memory. It does not require OpenCode to run `morpheus run`, and it
contains no OpenCode source. An optional config builder generates an OpenCode-compatible configuration
for users who want to use OpenCode as an additional host.

| Piece | What it is | Where |
|---|---|---|
| The five Ultimates | Supreme Leader, Gambler, Scientist, Architect, Programmer as agent definitions with distinct tools, permissions and report contracts | `agents/` |
| Permission engine | L1 automatic / L2 approval / L3 restricted, evaluated in the standalone runtime and compiled to OpenCode rulesets; agent profiles can only tighten | `policy/`, `src/policy/` |
| MORPHEUS tool server | MCP server: safe calculator, decision-analysis tools, layered SQLite memory | `src/mcp/` |
| Provider & model registry | validated provider definitions, model metadata, credential references, model resolution | `config/providers/`, `src/providers/` |
| Skills engine | discovery, metadata, provenance, risk, dependency inventory, task matching, usage tracking | `skills/`, `src/skills/` |
| MCP configuration | imported servers validated and merged beside MORPHEUS's own | `config/mcp/`, `src/mcp/config.mjs` |
| Orchestration logic | Task graph, dependency tracking, approval/rejection/replan, task state machine, hybrid router | `src/orchestrator/` |
| Config builder | Generates an optional OpenCode-compatible config from the same sources | `scripts/build-config.mjs` |
| Standalone CLI | `morpheus run "<task>"`, `morpheus doctor`, `morpheus provider check` compose and execute the MORPHEUS pipeline | `bin/`, `src/cli/` |

The standalone runtime uses MORPHEUS's own provider client and tool loop. Its HTTP transport currently
supports OpenAI-compatible chat-completions endpoints; live provider connectivity must be tested
with your own credentials. OpenCode is an optional host that supplies its own provider adapters, TUI
and session experience when you choose to use the generated config. Local inference is optional and
can be connected through an OpenAI-compatible loopback endpoint.

**Read `docs/STATUS.md` first**: it states exactly what is tested, what is not, and what remains.
The latest code-level repair pass is recorded in `docs/AUDIT_REPORT_2026-12-03.md`.
The post-migration integration audit (what is coherent, what is partial, what is missing) is
`docs/POST_MIGRATION_AUDIT.md`.

## Quick start

Requirements: Node >= 22.5 for MORPHEUS. Bun is needed only if you also choose to run OpenCode.

- [Windows 11 + Ollama Cloud installation guide](docs/INSTALL_WINDOWS.md)
- [Project status and verified limitations](docs/STATUS.md)
- [Security policy and reporting](SECURITY.md)
- [Contributing guide](CONTRIBUTING.md)
- [GitHub publishing checklist](docs/GITHUB_PUBLISHING.md)
- [GitHub preparation report](docs/GITHUB_PREPARATION_REPORT.md)
- [Changelog](CHANGELOG.md)

```sh
# 1. Verify the MORPHEUS layer (no network, no dependencies)
npm test
npm run test:integration
npm run check:syntax

# 2. Run a task through MORPHEUS itself (needs a configured provider; remote APIs need a credential)
node bin/morpheus.mjs doctor
node bin/morpheus.mjs run "read package.json and tell me the version" --agent ultimate-programmer --model ollama/<model-id>
node bin/morpheus.mjs run "summarise src/index.mjs" --stream --model ollama/<model-id>

# 3. Inspect the installed skills
node scripts/skills.mjs list

# 4. (Optional) Generate an OpenCode-compatible config for your machine
node scripts/build-config.mjs                                   # writes dist/opencode.jsonc

# 5. (Optional) If you use OpenCode as a host, compare the generated keys with its schema
scripts/vendor-opencode.sh /path/to/opencode-dev.zip
(cd vendor/opencode && bun install)
node scripts/check-against-opencode.mjs vendor/opencode

# 6. Copy dist/opencode.jsonc to <project>/opencode.jsonc and run OpenCode there.
```

Per-agent models are not hardcoded. Assign them at build time:

```sh
node scripts/build-config.mjs \
  --model supreme-leader=<provider>/<reasoning-model> \
  --model ultimate-programmer=<provider>/<coding-model>
```

`--imported` additionally includes the two agents migrated from the maintainer's OpenCode setup
(`code-reviewer`, `web-researcher`). `--no-sources` builds the pre-migration config without providers,
MCP servers, settings or commands, which is useful for comparison.

## Providers

Define a provider in `config/providers/<id>.jsonc` and it is validated and compiled into the generated
config. Credentials are **environment variable names**, never values:

```jsonc
{
  "id": "oneai",
  "name": "OneAI",
  "package": "@opencode/ai/providers/openai-compatible",
  "protocol": "openai-compatible",
  "baseURL": "https://api.oneaiapikey.com/v1",
  "credentials": { "env": "ONEAI_API_KEY" },
  "models": { "auto:best": { "name": "Auto (best quality)" } }
}
```

`config/providers/` ships three migrated definitions (OneAI with 37 models, OpenRouter, Ollama) and a
template for a custom OpenAI-compatible endpoint. Details: `docs/PROVIDERS.md`.

## Skills

Fourteen skills are installed: eight imported from the maintainer's OpenCode setup (`docx`, `frontend-design`,
`mcp-builder`, `pdf`, `pptx`, `skill-creator`, `webapp-testing`, `xlsx`), three added later from
other repositories (`design-md`, `napkin`, `ponytail`) and three built in
(`morpheus-architecture-review`, `morpheus-decision-analysis`, `morpheus-scientific-method`).
Each keeps its own license, scripts, references and templates; `skills/manifest.json` records
provenance, license, dependencies and external executables. Details: `docs/SKILLS.md`.

```sh
node scripts/skills.mjs validate            # structural + safety validation
node scripts/skills.mjs match "merge these PDFs"
node scripts/skills.mjs stats               # which skills have been used
```

## MCP

`config/mcp/servers.jsonc` holds seven imported servers (`context7`, `playwright`, `filesystem`,
plus `notion`, `sentry`, `supabase`, `stripe` pre-wired and disabled). Importing a server never
activates it. Details and the adaptations applied: `docs/MCP.md`.

## Layout

```
bin/         the `morpheus` executable (thin; calls src/cli/main.mjs)
agents/      agent definitions (markdown + frontmatter) and the shared report contract
policy/      permissions.json: levels L1/L2/L3 and agent profiles
skills/      installed skills (SKILL.md + assets) and manifest.json
config/      providers/, mcp/, platform.jsonc, commands.jsonc, imported-agents/
src/policy/  policy validation, compiler and reference evaluator
src/providers/  provider + model registry
src/skills/  skills engine
src/mcp/     MCP server, tools and MCP configuration validation
src/config/  JSONC reader, config sources, config builder
src/orchestrator/  task graph, lifecycle, router
src/cli/     entry point: configuration load, model selection, tools, createRuntime, rendering
src/runtime/ the pipeline composition and the local read/edit/shell tools
scripts/     build-config, check-against-opencode, check-syntax, skills, vendor-opencode
docs/        ARCHITECTURE, DECISIONS, SECURITY, STATUS, ROADMAP, TESTING, CLI, INSTALL_WINDOWS,
             PROVIDERS, PROVIDER_SMOKE_TEST, SKILLS, MCP, C8_SHELL_BOUNDARY,
             POST_MIGRATION_AUDIT, OPENCODE_MIGRATION_REPORT, MIGRATION_MANIFEST, GITHUB_PUBLISHING
test/        node:test suites
```

## Provenance

The configuration, provider and model definitions, MCP servers, permission preferences, custom
commands and operating instructions were migrated from the maintainer's OpenCode setup and adapted to
MORPHEUS's architecture. `docs/OPENCODE_MIGRATION_REPORT.md` records what was migrated, what was
adapted, what was excluded and why, and every check that was run.

## Community and security

Contributions are welcome; read [CONTRIBUTING.md](CONTRIBUTING.md) before opening a pull request.
For security-sensitive reports, follow [SECURITY.md](SECURITY.md) rather than publishing an exploit
in a public issue. The project is under active development and is not yet a stable 1.0 release.

## License

MIT for the MORPHEUS layer. OpenCode is MIT-licensed (c) 2025 opencode. The eight skills migrated
from OpenCode are Apache-2.0 and keep their own `LICENSE.txt`; the three skills added from other
repositories are MIT and keep their `LICENSE` (see `docs/EXTERNAL_SOURCES.md`). See `NOTICE`.
