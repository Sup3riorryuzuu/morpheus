# OpenCode → MORPHEUS migration report

Date: 2026-11-29. Source archive: `Project.zip` (extracted at `../opencode`), git HEAD `eeffd91`.
Scope: migrate the useful configuration, skills, integrations and operating instructions of the
maintainer's OpenCode setup into MORPHEUS as native capabilities, without copying OpenCode into
MORPHEUS or weakening its architecture or security.

Companion file: `docs/MIGRATION_MANIFEST.json` (origin → destination for every resource).

---

## 1. Archive inventory

| Path | What it is | Files |
|---|---|---|
| `opencode.json` | live OpenCode config, v2 dialect | 1 |
| `opencode.json.bak`, `opencode.json.bak2` | earlier snapshots | 2 |
| `AGENTS.md` | operating rules loaded into every session | 1 |
| `service.json` | local service password | 1 |
| `secrets/` | API key files (`ollama.key`, `openrouter.key`) | 2 |
| `skills/` | eight skill packages, 221 files | 221 |
| `.git/` | two commits; also tracks three files deleted from the working tree | — |

Standard locations (`agents/`, `commands/`, `tools/`, `mcp/`) do not exist in the archive: agents,
commands and MCP servers are all defined inline in `opencode.json`. The only non-configuration
logic is the eight skill packages and `scripts/validate-config.ps1`.

Recovered from git (tracked but missing from the working tree): `README.md`, `.gitignore`,
`scripts/validate-config.ps1`. They were read, not restored into the archive. Their content
explained the intent of the configuration (documented default model, disabled MCP servers,
secrets policy) and the validator's checks.

**Backups compared, not imported.** `.bak` contains `oneai` only; `.bak2` adds `openrouter`;
`opencode.json` adds `ollama`. Everything else is identical across the three, so only the final
configuration was used as the source of truth.

## 2. Files and resources migrated

New, in the existing layout (no competing directories were created):

```
config/providers/{oneai,openrouter,ollama}.jsonc   3 providers, 37 models
config/providers/_custom-compatible.example.jsonc   template (not loaded)
config/mcp/servers.jsonc                            7 MCP servers
config/platform.jsonc                               runtime settings
config/commands.jsonc                               /review /commit /test
config/imported-agents/{reviewer,researcher}.md     2 opt-in agents
skills/{docx,frontend-design,mcp-builder,pdf,pptx,skill-creator,webapp-testing,xlsx}/  221 files
skills/manifest.json                                provenance, license, dependencies
src/config/jsonc.mjs                                JSONC reader
src/config/sources.mjs                              source loaders + validation
src/providers/registry.mjs                          provider/model registry
src/mcp/config.mjs                                  MCP config validation
src/skills/registry.mjs                             skills engine
scripts/skills.mjs                                  skills CLI
docs/{PROVIDERS,SKILLS,MCP}.md, docs/OPENCODE_MIGRATION_REPORT.md, docs/MIGRATION_MANIFEST.json
test/{jsonc,providers,mcpservers,skills,migration}.test.mjs
```

Modified: `src/config/build-config.mjs`, `scripts/build-config.mjs`, `policy/permissions.json`,
`agents/_contract.md`, `NOTICE`, `.gitignore`, `package.json` (0.1.0 → 0.2.0, `skills` script),
`README.md`, `docs/{STATUS,ROADMAP,SECURITY,TESTING,ARCHITECTURE}.md`.

Every modified file was copied to `backups/2026-11-29-pre-opencode-migration/` first (38 files).
MORPHEUS is not a git repository, so that directory is the recoverable state; `backups/` is
git-ignored.

## 3. Files adapted (not copied)

| Adaptation | Why |
|---|---|
| `{file:./secrets/*.key}` → `credentials.env` → emitted as `{env:VAR}` | MORPHEUS never reads secret files (ADR-004). Nothing in the archive's key files was read. |
| `["cmd","/c","npx",…]` → `["npx", …]` | `cmd /c` is Windows-only and adds a second shell. The runtime resolves executables itself. A `sh -c "<line>"` form is rejected rather than guessed at. |
| `<USER_HOME>` → `{home}` | A personal absolute path would be wrong on every other machine. Expanded from the OS user home, not from `MORPHEUS_HOME`. |
| `permissions: [allow *]` → least-privilege rules | The source is a preference, not permission to weaken the policy. Each rule was translated individually. |
| `default_agent: "build"` → `supreme-leader` | MORPHEUS's identity; the runtime's built-in agent still exists beside the Ultimates. |
| `AGENTS.md` principles → `agents/_contract.md` | The contract reaches every agent, including delegated subagents. The Windows/PowerShell environment section was dropped as host-specific. |
| reviewer/researcher `system` prompts → agent files with a profile | Prompt text cannot enforce anything. The restrictions are now enforced by the `auditor` and `web-researcher` profiles. |
| `validate-config.ps1` → JS validators + tests | PowerShell would not run in MORPHEUS's environment; the same checks now run on every build and in CI. |
| `username`, `$schema`, `.bak` files | No runtime meaning, superseded, or OpenCode-specific. Recorded in the manifest instead of imported. |

## 4. Resources intentionally excluded

Full list with reasons: `docs/MIGRATION_MANIFEST.json` → `excluded`. Summary:

- `service.json` and both `secrets/*.key` files — credentials (see §5, §6).
- `username` — personal identifier with no runtime meaning.
- the allow-all permission rule — security.
- `default_agent: "build"` — platform identity.
- `$schema` — OpenCode-specific.
- `opencode.json.bak`, `.bak2` — superseded history.
- `validate-config.ps1` — reimplemented rather than executed or ported.
- the archive's `.gitignore` — its patterns were merged into MORPHEUS's.

Nothing was excluded silently, and no resource was excluded because it was too much work.

## 5. Security findings

| # | Finding | Severity | Handling |
|---|---|---|---|
| 1 | `service.json` holds a plaintext service password | high | never read into any output; not migrated; `.gitignore` covers `service.json`. Verified absent from the source repository's git history. |
| 2 | `secrets/ollama.key`, `secrets/openrouter.key` present | high | not read, not printed, not migrated. Replaced by environment-variable references. |
| 3 | `secrets/oneai.key` referenced by `opencode.json` but absent from the archive | medium | recorded; `ONEAI_API_KEY` is simply unconfigured. Nothing was invented to fill the gap. |
| 4 | Git history scan: key-shaped strings (`sk-`, `sk-or-v1-`, `AKIA…`, private-key headers) and the literal service password | — | **0 matches** across all commits. No history rewrite is needed. |
| 5 | Eight skill packages, 60 scripts, imported from an outside source | medium | statically inspected, **none executed**. Dependencies and external binaries inventoried in `skills/manifest.json`. |
| 6 | `webapp-testing/scripts/with_server.py` uses `shell=True` | medium | documented; skill classified `high` risk and marked approval-required. |
| 7 | `mcp-builder` evaluation scripts call a model over the network | low | documented; skill classified `high` risk; not used by the platform. |
| 8 | MCP `filesystem` server rooted at the user home widens file reach | medium | kept (it was enabled in the source) but its tools stay `ask` under the default policy; documented in `docs/MCP.md` and `docs/SECURITY.md`. **Superseded:** the 2026-11-29 audit confined it to an explicit `{workspace}` allowlist (`docs/POST_MIGRATION_AUDIT.md`, C-4). |

No credential from the archive was used to authenticate anything, and none was sent to any
service. Credential-shaped values in the new test suites are deliberate fakes used to prove the
guards work.

## 6. Credential files excluded

| File | Action |
|---|---|
| `opencode/service.json` | excluded, never opened, never printed |
| `opencode/secrets/ollama.key` | excluded, never opened, never printed |
| `opencode/secrets/openrouter.key` | excluded, never opened, never printed |

Only the file **names and byte sizes** appear anywhere in this repository, as provenance.
`.gitignore` now blocks `secrets/`, `*.key`, `*.pem`, `service.json`, `*credentials*`,
`id_rsa*`, `id_ed25519*`, `.env` and `.env.*`, and a test asserts both that no credential file
exists in the tree and that no credential-shaped string appears outside the test fixtures.

## 7. Provider configuration results

| Provider | Status |
|---|---|
| `oneai` | migrated: id, name, package (`@opencode/ai/providers/openai-compatible`), baseURL, credential variable, 37 models |
| `openrouter` | migrated: builtin provider, credential variable, no invented endpoint or catalogue |
| `ollama` | migrated: builtin, hosted baseURL, credential variable (local daemon documented) |

Validated on every load and build: credential must be an environment-variable **name**; inline
credential shapes rejected; endpoints `https`-only (loopback `http` for local servers); placeholders
and fake packages rejected; duplicate/reserved ids rejected; unknown keys rejected.

**What this does not prove:** that any provider answers. No credential and no network call was
used. Configuration validation ≠ connectivity. See §16.

## 8. Model configuration results

- 37 OneAI model ids and display names migrated, verified id-for-id and name-for-name against the
  archive (0 missing, 0 renamed).
- `auto`, `auto:best`, `auto:cheap` additionally carry `role: "router"` in the registry — MORPHEUS
  metadata, not written into the runtime config.
- Model references parse correctly when the id contains `:` or further `/` (only the first `/`
  separates provider from model).
- Capability metadata (`limit`, `capabilities`, `role`) is supported and validated but **not
  invented**: the source recorded none, so the migrated models carry none, and an unknown
  capability is reported as unknown rather than `false`.
- The source archive contained a maintainer-specific default model. It is intentionally omitted
  from the public default configuration; users choose a provider/model with `--model` or
  `MORPHEUS_MODEL`. Per-agent models remain unset.

## 9. Skills migration results

All eight migrated. 221 files, **byte-identical** to the source (`diff -r`, per skill), so
references, templates, schemas, scripts and `LICENSE.txt` all travelled.

| Skill | Files | Scripts | Risk | Origin recorded |
|---|---|---|---|---|
| docx | 61 | 15 | high | `opencode/skills/docx`, Apache-2.0 |
| frontend-design | 2 | 0 | low | `opencode/skills/frontend-design`, Apache-2.0 |
| mcp-builder | 11 | 2 | high | `opencode/skills/mcp-builder`, Apache-2.0 |
| pdf | 12 | 8 | high | `opencode/skills/pdf`, Apache-2.0 |
| pptx | 58 | 17 | high | `opencode/skills/pptx`, Apache-2.0 |
| skill-creator | 18 | 10 | high | `opencode/skills/skill-creator`, Apache-2.0 |
| webapp-testing | 6 | 4 | high | `opencode/skills/webapp-testing`, Apache-2.0 |
| xlsx | 53 | 12 | high | `opencode/skills/xlsx`, Apache-2.0 |

Skills engine (`src/skills/registry.mjs`) is new and tested: discovery, frontmatter parsing and
validation, provenance (`builtin` / `imported` / `user`), evidence-based risk, dependency and
executable inventory, task matching, usage tracking, and an approval flag for any skill that ships
scripts. `npm test` asserts that all eight are discovered, loadable, licensed, still complete, and
correctly selected for representative tasks (`docx` for "word document", `pdf` for "fill in this
pdf form", `pptx` for "pitch deck", `xlsx` for "spreadsheet", `mcp-builder` for "write an MCP
server", `webapp-testing` for "test my web app in a browser", `frontend-design` for "design a
landing page", `skill-creator` for "create a new skill").

Not done, deliberately: no skill script was executed. Dependencies (`lxml`, `pypdf`, `python-pptx`,
`openpyxl`, `playwright`, `mcp`, `anthropic`, `PyYAML`, …) are recorded, not installed.

## 10. MCP migration results

Seven servers migrated, `morpheus` remains reserved and always present:

| Server | Type | Enabled in source | State now |
|---|---|---|---|
| context7 | remote | yes | enabled |
| playwright | local | yes | enabled |
| filesystem | local | yes | enabled, rooted at `{home}` |
| notion | local | no | disabled, `NOTION_TOKEN` reference |
| sentry | remote | no | disabled |
| supabase | local | no | disabled, `SUPABASE_ACCESS_TOKEN` reference |
| stripe | local | no | disabled, `STRIPE_SECRET_KEY` reference |

Disabled servers stay disabled: importing a server never activates it. Transport shapes preserved
(stdio for local, streamable HTTP for remote). Windows shims adapted (§3). Every other MCP tool
therefore requires approval — L1 covers only `morpheus_*`, and the default policy is `ask`.

## 11. Permission migration results

`policy/permissions.json`: L1 25 → 25 rules, L2 25 → 46, L3 32 → 40, profiles 5 → 7. The generated
global ruleset went from 83 to 112 ordered rules. **No existing rule was removed**; the diff is
additive (plus two new profiles).

| Source rule | Translation | Reasoning |
|---|---|---|
| `read *.env` → ask | `deny` (L3, pre-existing) | MORPHEUS already restricted these; the source's `ask` is weaker, and the stricter rule stands. |
| `read *.env.*` → ask | `ask` (16 explicit variants: `.env.test`, `.env.staging`, `.env.ci`, …) | Closes a real gap (unknown `.env.*` files were allowed by the generic `read` rule) while keeping `.env.example` automatic, which is what the source's own ordering achieved. A bare `*.env.*` pattern cannot do both under MORPHEUS's fixed level ordering, where L2 wins over L1. |
| `read *.env.example` → allow | `allow` (unchanged) | Examples contain no secrets. |
| `shell git push *` → ask | `ask` (pre-existing) | force-push already `deny`. |
| `shell rm -rf *` → ask | `deny` (pre-existing) | Recursive deletion stays restricted rather than merely asked. |
| `shell Remove-Item * -Recurse *` → ask | `Remove-Item *` → `ask`; `Remove-Item *-Recurse*` and `Remove-Item * -Recurse*` → `deny` | The source's pattern missed `Remove-Item -Recurse -Force x` and the bare trailing form; both are covered now, and the non-recursive form asks. |
| `shell sudo *` → ask | `deny` (pre-existing) | Privilege escalation stays denied. |
| `shell format *` → ask | `deny` | Disk formatting is not a reversible operation; approval alone is not appropriate. `diskpart` added for the same reason. |
| `permissions[0] allow *` | **not adopted** | Would have inverted the policy. |

New profiles: `auditor` (edit deny, shell ask) for the imported reviewer, `web-researcher` (edit
deny) for the imported researcher. Both only tighten; the "profiles may not elevate" invariant is
still tested, and L3 is still last in every compiled ruleset.

## 12. License and attribution findings

| Resource | License | Handling |
|---|---|---|
| Archive configuration, prompts, instructions | the maintainer's own material | adapted; the archive itself is not redistributed |
| Eight skill packages | **Apache-2.0** (all eight) | `LICENSE.txt` kept per skill, unmodified; credited in `NOTICE`; per-skill metadata in `skills/manifest.json` |
| Skill scripts' third-party packages (lxml, pypdf, python-pptx, openpyxl, playwright, mcp, anthropic, PyYAML, Pillow, pdf2image, pdfplumber, defusedxml) | various, upstream | not redistributed; recorded as dependencies |
| Embedded OOXML schemas (`docx`/`pptx`/`xlsx` `scripts/office/schemas`) | ISO/IEC 29500 / ECMA-376 material shipped inside the skill packages | kept as they arrived, under the skill's Apache-2.0 terms; no notices removed |
| OpenCode runtime | MIT | unchanged; `NOTICE` still records it |
| MORPHEUS itself | MIT | unchanged |

No copyright notice was removed, and no resource was blocked by licensing.

## 13. Tests executed

```sh
npm test                                      # 141 tests at migration time (244 after the runtime pass)
node scripts/build-config.mjs                 # config builds with providers, MCP, settings, commands
node scripts/build-config.mjs --imported      # same, plus the two imported agents
node scripts/skills.mjs list                  # provenance, risk, dependencies for all 11 skills
node scripts/skills.mjs validate              # structural + safety validation
node scripts/skills.mjs match "<task>"        # selection for representative tasks
diff -r ../opencode/skills/<name> skills/<name>   # per skill: byte-identical
node -e ...                                   # provider id/name parity against the archive (0 missing, 0 renamed)
```

Static inspection (no execution) of all 60 imported scripts: third-party imports, `subprocess`/
`shell=True`, external binaries, absolute paths.

## 14. Tests passed and failed

**141 tests, 0 failures** (was 64 before the migration; 77 added). The later integration audit added
79 more and closed matcher defects this suite could not see; the runtime pass after it added 24
(11 shell boundary, 13 CLI). The current figure is **244, 0 failures** — see
`docs/POST_MIGRATION_AUDIT.md` and `docs/STATUS.md`. Covering, at migration time:

- `test/jsonc.test.mjs` (6) — comments, strings, escapes, trailing commas, error reporting.
- `test/providers.test.mjs` (15) — validation, credential-shape rejection, endpoint rules,
  duplicate ids, model-reference parsing (including `:` and extra `/`), resolution, compilation,
  and that no metadata is invented.
- `test/mcpservers.test.mjs` (12) — shim adaptation, local/remote separation, V1 `enabled`
  rejection, env-reference enforcement, reserved names, disabled-state handling, path expansion.
- `test/skills.test.mjs` (15) — frontmatter parsing, validation, license requirement, credential
  refusal, risk classification, discovery, manifest provenance, matching, usage tracking.
- `test/migration.test.mjs` (29) — the real repository: every source parses and validates, provider
  and model parity, MCP parity and shim removal, all eight skills complete and selectable,
  permission translations, that the allow-all rule was not adopted, operating rules present,
  generated config free of dangling references, no credential file or credential-shaped string,
  licences and attribution intact.
- All 64 pre-existing tests still pass unchanged.

Failures during development were all in my own new tests (a wrong model id, two malformed
assertions, a scan that did not exclude test fixtures) — each was fixed in the test or in the
validator, never by weakening an assertion. One real improvement came out of it: the provider
registry now rejects an all-caps credential value that is really a key (`AKIA…`) but happens to
match the variable-name pattern.

## 15. Remaining incompatibilities

1. **No live run.** The generated config has still not been loaded by a running OpenCode; there is
   no checkout to vendor and no Bun in this environment. This limitation predates the migration.
   The migration adds keys, so it makes the first real run slightly more important, not less.
2. **MCP tool naming.** `morpheus_*` (and now `<server>_<tool>` for imported servers) is assumed
   from the runtime source, not observed. Imported MCP tools stay `ask`, so a naming surprise
   cannot grant anything.
3. **`capabilities` / `role` are MORPHEUS-side only.** Whether the runtime schema accepts them on a
   model was not verified, so they are not emitted. If a future schema check confirms the field
   names, they can be emitted without touching the source files.
4. **Provider connectivity untested** (§7).
5. **Skill runtime dependencies not installed.** A skill will fail at execution time until its
   Python packages and external binaries are present. That is a per-task approval, by design.
6. **`commands` key name** follows the source's own validator, which explicitly rejected the v1
   `command` key. It is consistent with the migrated settings, but shares limitation 1.
7. **`scripts/check-against-opencode.mjs`** still requires a vendor checkout, and was left
   unchanged rather than extended with unverifiable assertions.
8. **At migration time MORPHEUS was not a git repository.** Local backup directories were kept in
   the maintainer's working copy for recovery, but are intentionally excluded from the public source
   package. Git initialization and first-push steps are now documented in `docs/GITHUB_PUBLISHING.md`.

## 16. Manual setup required from the maintainer

1. **Credential variables.** Nothing is configured, and none of the archive's keys was reused:

   ```sh
   export ONEAI_API_KEY=...          # Windows PowerShell: $env:ONEAI_API_KEY = "..."
   export OPENROUTER_API_KEY=...
   export OLLAMA_API_KEY=...
   ```

   Set only the ones you actually use. They are read from the environment of the process that runs
   the platform; they are never written to a file by MORPHEUS.

2. **Build and inspect:**

   ```sh
   npm test
   node scripts/build-config.mjs
   node scripts/skills.mjs list
   ```

3. **First real run.** Vendor a checkout, then follow `docs/TESTING.md` steps 1–9, and in
   particular confirm the config dialect, the MCP tool prefix, and that the imported servers you
   care about connect. Every mismatch is a finding for `docs/STATUS.md`.

4. **Decide on the disabled servers.** `notion`, `sentry`, `supabase` and `stripe` stay off until
   you remove `"disabled": true` and export their variables. Use a restricted Stripe test key, not
   a live one.

5. **Decide on the imported agents.** `code-reviewer` and `web-researcher` are opt-in:
   `node scripts/build-config.mjs --imported`. Without them `/review` still works, running under
   the default agent.

6. **Skill dependencies**, per skill, when a task needs one — e.g.
   `pip install pypdf pdfplumber pdf2image pillow` and poppler for `pdf`; LibreOffice for the
   document conversion paths. Not installed by this migration.

7. **Initialise version control** using `docs/GITHUB_PUBLISHING.md`. Historical local backups and
   generated `dist/` output are not part of the public source package.

---

## Summary

MORPHEUS gained a validated provider/model registry with the maintainer's three providers and 37 models,
seven migrated MCP servers with portable spawn commands, a skills engine with eleven discoverable
skills (eight imported complete and byte-identical, three built-in), a permission policy translated
to least privilege rather than copied, the maintainer's development discipline in the contract every
agent receives, and three custom commands. It kept its own architecture: no OpenCode source was
vendored or copied, no credential was migrated, no local-inference requirement was introduced, and
every pre-existing test still passes.
