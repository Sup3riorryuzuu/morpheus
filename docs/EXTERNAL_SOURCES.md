# External sources

Five external repositories were added on 2026-11-30. Three are agent instructions and are installed
as skills the runtime loads; `opencode-mem` is documented as an optional external OpenCode plugin;
the Claude plugin marketplace is recorded with the import procedure, because this repository has no
Claude Code host to install it into.

Commits are the `main` heads observed at install time. A source is pinned to a commit so an upstream
change cannot silently alter what an agent is told.

| Source | Commit | License | What landed in this repository |
|---|---|---|---|
| [DietrichGebert/ponytail](https://github.com/DietrichGebert/ponytail) | `ebd8654c` | MIT | `skills/ponytail/` — SKILL.md + LICENSE |
| [blader/napkin](https://github.com/blader/napkin) | `27fa60a8` | MIT | `skills/napkin/` — SKILL.md + LICENSE |
| [voltagent/awesome-design-md](https://github.com/voltagent/awesome-design-md) | `fcc70284` | MIT | `skills/design-md/` — SKILL.md, LICENSE, `references/opencode-ai.md` |
| [tickernelz/opencode-mem](https://github.com/tickernelz/opencode-mem) | `d37f14f7` | MIT | OpenCode plugin in the generated OpenCode config (below) |
| [anthropics/claude-plugins-official](https://github.com/anthropics/claude-plugins-official) | `0fbfda5a` | Apache-2.0 | recorded below, not installed |

## Installed as skills

`ponytail` and `napkin` are instruction-only (no scripts), so `npm run skills -- list` reports them
as `low` risk and `requiresApproval: false`. Both keep their upstream instruction bodies. Three
things were edited, each noted in the file and in `skills/manifest.json`: frontmatter in MORPHEUS's
supported single-line form; for `napkin`, the scratchpad path (`.claude/napkin.md` →
`.morpheus/napkin.md`); and both skills' claim to be active in every session, which is false here —
the runtime injects a skill only when it matches the task, so the files say that instead of
telling an agent it has a runbook or a mode that was never loaded.

`design-md` is the format document plus one complete example (`references/opencode-ai.md`). The
upstream collection holds 84 design systems; vendoring all of them would put megabytes of
marketing-page analysis in every checkout for a skill that only needs the format and a reference
point. The SKILL.md links to the collection for the rest.

Provenance, license and the exact commit are in `skills/manifest.json`. `docs/SKILLS.md` lists the
resulting inventory.

## opencode-mem (OpenCode plugin)

An OpenCode plugin, not a skill. It is loaded by the OpenCode host that reads the generated config,
so `morpheus run` is unaffected: the CLI drives `src/runtime/pipeline.mjs` directly and never reads a
plugin declaration. The plugin is optional and is not declared by the public default build. Add it to a local OpenCode
configuration or pass `--plugin` when building a config. MORPHEUS standalone runtime does not load it.

**Key and shape are checked, not guessed.** Upstream schema source, read 2026-11-30:

| File | Declaration |
|---|---|
| `packages/schema/src/config.ts` | `plugins: ConfigPlugin.Plugins` (optional) |
| `packages/schema/src/config/plugin.ts` | `Plugin = string \| { package: string, options?: object }`, `Plugins = Plugin[]` |

`src/config/plugins.mjs` encodes that shape and validates every entry; `buildConfig` emits the key
only when something asked for a plugin, and never passes `platform.plugins` through unvalidated.

Add it for a single build:

```sh
node scripts/build-config.mjs --plugin opencode-mem@latest
```

Both lists are merged and de-duplicated. With options, the schema's object form is used:
`{ "package": "opencode-mem@latest", "options": { "autoCaptureEnabled": false } }`. This adds the plugin to that generated config only; it does not change the tracked default configuration.

Re-run the schema cross-check after any OpenCode upgrade; the key is emitted only when the optional plugin is declared, so build a config with the plugin to check it:

```sh
node scripts/build-config.mjs --out /tmp/with-plugins.jsonc
node scripts/check-against-opencode.mjs <opencode-checkout> /tmp/with-plugins.jsonc
```

When explicitly enabled, the plugin carries a runtime cost (it downloads a local embedding
model on first use, hundreds of MB to ~2 GB under `~/.opencode-mem/data/.cache`; uses 0.5–2 GB of RAM
while the model is loaded; starts a web UI on `127.0.0.1:4747`). The config surface is verified;
the plugin's runtime is not — see the load attempt below for the exact line between the two.

### Load attempt against a real OpenCode (2026-11-30)

Run against the maintainer test environment's global CLI and a scratch project directory. The test environment's global config at
`~/.config/opencode/opencode.json` was not modified, and `dist/opencode.jsonc` was not rebuilt
(sha256 `494cbe6b8d171256c66fa0731ccd5b62c08538516c014231b62a1eaf8ffea19f` before and after).

**Verified**

- The global CLI is repaired: `@opencode/cli` now has a complete `bin/opencode.exe` of
  278,504,840 bytes and `opencode --version` prints `opencode v2.4.2` with exit status 0. Before the
  repair the same path held a 229-byte stub, and its platform package `@opencode/cli-windows-x64`
  was truncated at 32,534,723 bytes against a published `dist.unpackedSize` of 278,918,261; Windows
  refused that file with `EFTYPE`.
- The installed binary's sha256 (`e6c299e3…a7452e51`) matches the complete cached service binary, so
  the repair placed a known-good executable, not a partially written one.
- `opencode debug config` in the scratch directory lists the generated file among its sources and
  reports `"plugins": ["opencode-mem@latest"]` in the merged config.
- OpenCode resolves the plugin. With the package given as an absolute path (the schema's `Plugin`
  string form), the server logs
  `msg="loading plugin" id=… entrypoint=file:///…/dist/plugin.js` — it follows the package's
  `exports.import` to the bundled `dist/plugin.js` rather than guessing `<dir>/index`.
- That entry is reachable as an import in practice: a dependency-free fixture plugin declared at the
  same key was imported at startup, which it recorded itself by writing a file. So the key, the
  string form and path entries all reach a real loader.
- A caveat on the npm form: the same config with `opencode-mem@latest` produced no load line at all,
  because OpenCode installs a package spec before importing it and that install did not complete.

**Not verified**

- The plugin never initialises. No `~/.opencode-mem` directory, nothing listening on
  `127.0.0.1:4747`, no memory tools registered, and no log line after the import. The fixture's
  exported factory did not run either, so this is OpenCode's initialisation stage, not a defect in
  `opencode-mem`.
- `opencode plugin add opencode-mem@latest` (sandboxed `HOME`) created
  `~/.cache/opencode/npm/opencode-mem@latest/.staging-…` and then made no further progress for
  180 s, exiting 124. Letting OpenCode reconcile the package itself has not been observed to finish.
- The plugin's own runtime dependency tree was never installed. A direct
  `npm install opencode-mem@latest` stalled after roughly 218 packages; the tree pulls `@ai-sdk`,
  `@aws-sdk`, `@huggingface/transformers` and Turso.
- No session was created, so nothing exercised the plugin's hooks: `opencode run` did not complete in
  this environment (exit 124 at 150 s) and the CLI's server child logged only `cli starting`.
- `@opencode/cli@2.4.3` — the current `latest` — is not installed. Three installs were attempted and
  none produced a usable 2.4.3:
  1. The 278 MB platform tarball downloaded in bursts (4.4 MB, then stalled, then ~100 KB/s), and the
     run ended with `EBUSY: resource busy or locked, rename '…/@opencode/cli'`.
  2. Retried once the directory was idle: same `EBUSY` within 40 s. From PowerShell the rename fails
     with "The process cannot access the file because it is being used by another process".
  3. Retried after the handle cleared: this time the rename succeeded, the package unpacked as 2.4.3,
     and `bin/opencode.exe` was the 229-byte stub again — the same truncation the original install
     left. It had not finished within five minutes and was cancelled, at which point there was no
     working CLI at all: the 2.4.3 stub plus a missing launcher.

  The global CLI was then rolled back to the 2.4.2 package that the failed install had moved aside
  (complete 278,504,840-byte binary, `opencode v2.4.2`), and the `opencode`, `opencode.cmd` and
  `opencode.ps1` launchers were re-created to point at it and tested. It was later reinstalled from
  the local npm cache (`npm install -g @opencode/cli@2.4.2 --offline`), so npm owns the package tree
  and the launchers again; `opencode --version` still reports `opencode v2.4.2` and the binary's
  sha256 is unchanged. So the version is 2.4.2, one patch behind `latest`, and every observation
  above was made on 2.4.2. Whether 2.4.3 changes plugin loading is untested here.

The manual procedure above is now a script, so it can be re-run and the two stages are reported
separately:

```sh
node scripts/check-plugin-load.mjs --plugin opencode-mem@latest   # or an absolute package directory
```

It builds the declaration with `scripts/build-config.mjs` into a temporary project, runs
`opencode --standalone --print-logs --log-level debug debug agents` with `HOME`/`USERPROFILE` pointed
at a temporary directory (so no background service is left behind and the real config and state are
untouched), and classifies OpenCode's own log:

| Stage | Evidence |
|---|---|
| `imported` | `msg="loading plugin" … entrypoint=…` with no rejection |
| `load-error` | `message="failed to load plugin" cause=…` — imported, then rejected |
| `install-pending` | only `~/.cache/opencode/npm/<spec>/.staging-…` exists; the spec was never imported |

`initialised` is reported separately, from effects inside the sandbox (state under the sandboxed
`HOME`, or an explicit `--init-marker <path>`), never inferred from the load line. The exit status is
0 only for `imported` with no rejection.

Re-run on 2026-12-02 (2.4.2, `opencode-mem` 2.44.0 unpacked from the cached tarball): OpenCode
imports `dist/plugin.js` and then rejects it with `Cannot find package '@opencode-ai/plugin'`. The
published tarball bundles its own code but not its ten dependencies, so an unpacked copy cannot
initialise. Given as the npm spec, the run ends at `install-pending` with an empty staging directory
and no import at all.

Re-run on 2026-12-03, this time with the dependency tree present: `npm install` inside the unpacked
2.44.0 directory (197 packages; the 900 s cap cut the postinstall stage, so `onnxruntime-node` has no
native binary) lets the probe reach `imported` — `msg="loading plugin" …
entrypoint=…/dist/plugin.js` — with no rejection. The plugin's own setup then runs and writes
`~/.opencode-mem/opencode-mem.log`, which reports auto-capture disabled because no provider or model
is configured and lists the five settings it wants. Three consecutive runs agreed; one earlier run of
the same directory reported `not-imported` while the plugin had already written that log, so a lone
`not-imported` deserves a rerun before it is believed.

Still not shown: the memory database, the embedding-model download and the web UI on
`127.0.0.1:4747` — none of them ran. And OpenCode's handling of the `opencode-mem@latest` spec still
ends at `install-pending` with an empty staging directory and no import, so the working case above
needs the package installed by other means.

Two things this does **not** claim: that `opencode-mem` works, and that its web UI, database or
embeddings function here.

### Durable install (2026-12-03)

The working 197-package copy was moved out of a temporary installation directory,
which a temp cleanup would delete, to the MORPHEUS home:

```
<MORPHEUS_HOME>/plugins/opencode-mem
```

`mv` from Git Bash failed with `Permission denied` on the same volume with no OpenCode or Node
process running; the native PowerShell `Move-Item` rename succeeded, and the source directory is
gone afterwards (a move, not a copy).

`src/config/sources.mjs` accepts `plugins` in the platform key allowlist (it refuses a non-array, so a
scalar cannot be spread into one declaration per character):

```jsonc
"plugins": ["{morpheusHome}/plugins/opencode-mem"]
```

The generated config includes the plugin only when this optional declaration is supplied; no local plugin path is committed.

Verified during the maintainer's local experiment: the probe reported import and initialization
against that machine's installation. This is historical evidence only; the plugin is not bundled,
not enabled by default, and its memory database, embeddings and UI remain unverified.

Still unproven after the move: the memory database, the embedding model and the UI on
`127.0.0.1:4747`. `onnxruntime-node` has no native binary (the postinstall was cut at 900 s by the
registry throughput here), so native inference has never run, and auto-capture stays disabled until
`opencodeProvider`/`opencodeModel` (or the `memory*` settings) are configured.

The package directory may be installed under a local MORPHEUS home, but the path must be supplied
by the user at build time. No machine-specific plugin installation is part of the public repository.

## claude-plugins-official

A Claude Code plugin marketplace (`.claude-plugin/marketplace.json` plus plugin folders), not an
agent instruction set. Claude Code's plugin format is not OpenCode's skill or plugin format, and
this repository has no Claude Code host to install into.

What is usable from it: a plugin that ships `skills/<name>/SKILL.md` is a skill in the same on-disk
format MORPHEUS reads. To import one, copy that skill directory into `skills/`, keep its LICENSE
file (the loader refuses an imported skill without one), and add a `skills/manifest.json` entry with
`origin: "imported"`, the upstream URL and commit, and its license. The upstream plugins were not
copied here because which of them should become part of a five-agent platform is a product decision,
not an install step.

## Verification

- `npm test` — the skills suite discovers all 14 skills and validates the three imported ones'
  frontmatter, license files and references; `test/plugins.test.mjs` covers the plugin key, both
  entry forms, rejected declarations, the opt-in default and that a plugin leaves runtime inputs
  unchanged.
- `node scripts/build-config.mjs` writes `dist/opencode.jsonc` without a `plugins` key by default;
  `--plugin <spec>` adds an optional declaration. `test/plugins.test.mjs` covers this opt-in behavior.
- `node scripts/check-against-opencode.mjs` against the fetched schema files reports `plugins` and
  `package`/`options` as schema fields (top-level and `plugin entry` checks).
- `opencode v2.4.2` (repaired global install) imports a declared plugin and logs its entrypoint, but
  does not initialise any plugin without a session — recorded above with what that leaves unproven.
- `node scripts/check-plugin-load.mjs` reproduces that probe: on 2.4.2 it reports `load-error` for
  the unpacked 2.44.0 package (missing `@opencode-ai/plugin`) and `install-pending` for the npm spec,
  and never reports `initialised` without evidence. `npm test` remains 266 passing, 0 failing.
- Nothing above contacted a model provider. No credentials were read.
