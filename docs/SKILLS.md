# Skills

A skill is a directory under `skills/` containing `SKILL.md` (YAML frontmatter plus instructions)
and, optionally, scripts, references, templates and assets. That is the on-disk format the runtime
reads, so MORPHEUS does not rewrite it. What MORPHEUS adds is the engine around it:
`src/skills/registry.mjs`.

## What the engine does

| Capability | Function |
|---|---|
| Discover installed skills | `discoverSkills(rootDir, { manifest })` |
| Read and validate metadata | `loadSkill`, `parseFrontmatter` |
| Classify provenance and risk | `origin` (`builtin` \| `imported` \| `user`), `risk` (`low` \| `medium` \| `high`) |
| Match a task to skills | `matchSkills(task, skills)`, `selectSkills(task, skills)` |
| Load instructions | `skill.instructions` (the body of `SKILL.md`) |
| Inventory scripts and dependencies | `skill.scripts`, `skill.dependencies`, `skill.executables`, `skill.findings` |
| Track usage | `recordUsage(home, name)`, `readUsage(home)` |
| Hand search paths to the runtime | `skillPaths({ root, home })` |

Nothing in the engine executes a skill script. A skill's scripts are ordinary files that run
through the shell tool, so they are subject to the same permission policy as anything else: a
skill never grants privileges. Every imported skill that ships scripts is marked
`requiresApproval: true`.

Selection is automatic: an agent sees every skill by name and description in the runtime's skill
list and loads the one that matches. `node scripts/skills.mjs match "<task>"` shows what the
engine would pick and why.

## Installed skills

| Skill | Origin | Risk | Scripts | Runtime | Dependencies | External executables |
|---|---|---|---|---|---|---|
| `design-md` | imported | low | 0 | — | — | — |
| `docx` | imported | high | 15 | python | lxml, defusedxml | `soffice` |
| `frontend-design` | imported | low | 0 | — | — | — |
| `mcp-builder` | imported | high | 2 | python, node | anthropic, mcp | `node`, `npx`, `uv` |
| `napkin` | imported | low | 0 | — | — | — |
| `pdf` | imported | high | 8 | python | pypdf, pdfplumber, pdf2image, Pillow | `pdftoppm` |
| `ponytail` | imported | low | 0 | — | — | — |
| `pptx` | imported | high | 17 | python, node | python-pptx, lxml, defusedxml, Pillow | `soffice`, `node` |
| `skill-creator` | imported | high | 10 | python | PyYAML | — |
| `webapp-testing` | imported | high | 4 | python | playwright | `npx` |
| `xlsx` | imported | high | 12 | python | openpyxl, lxml, defusedxml | `soffice` |
| `morpheus-architecture-review` | builtin | low | 0 | — | — | — |
| `morpheus-decision-analysis` | builtin | low | 0 | — | — | — |
| `morpheus-scientific-method` | builtin | low | 0 | — | — | — |

`skills/manifest.json` is the source of truth for provenance, license, dependencies and
executables. A skill not listed there is treated as user-created. The upstream repository, pinned
commit and adaptation notes for every imported skill are also recorded in
[`docs/EXTERNAL_SOURCES.md`](EXTERNAL_SOURCES.md).

## Risk classification

`risk` is derived from what the files actually contain, not from their reputation:

- **low** — no scripts (instructions only).
- **medium** — scripts, but nothing that spawns a process or reaches the network.
- **high** — a script spawns a process (`subprocess`, `os.system`, `shell=True`, `shutil.which`,
  `pdf2image`, `soffice`, `pdftoppm`) or reaches the network (`playwright`, `webbrowser`,
  `urllib.request`, `http.client`, `anthropic`, `requests`).

`findings` records what triggered the classification (`spawns-processes`, `network-access`,
`absolute-home-path`). The classification is a heuristic and says so: it is a signal for approval,
not a sandbox.

## Dependencies and platform assumptions

The imported skills assumed a Windows host with a bash shell, `python`, `npx` and, for the
document skills, LibreOffice. None of that is baked into MORPHEUS:

- Scripts are plain Python/JavaScript invoked by path; nothing requires PowerShell.
- `python` is invoked as `python` in the skill instructions. On a host where only `python3` exists,
  use `python3`; on Windows, `python` is usually correct.
- LibreOffice (`soffice`) is needed only by the conversion, thumbnail and formula-recalculation
  paths of `docx`, `pptx` and `xlsx`. The pure-XML paths need only the Python libraries.
- `pdf` rendering needs poppler (`pdftoppm`).
- `webapp-testing` needs `pip install playwright` plus `playwright install chromium`.
- `mcp-builder`'s evaluation scripts call a model and need `ANTHROPIC_API_KEY` in their own
  process; they are not used by the platform itself.

Install what a task needs, at that point, with approval — not all of it up front. The full
dependency list per skill is in `skills/manifest.json`.

## Adding a skill

```sh
mkdir -p skills/my-skill
$EDITOR skills/my-skill/SKILL.md     # frontmatter: name (must equal the dir), description
node scripts/skills.mjs validate
node scripts/skills.mjs match "a task my skill should handle"
```

Rules enforced on load:

- `name` must match the directory and match `^[a-z][a-z0-9-]*$`;
- `description` must be 20–1200 characters (it is what the matcher sees);
- the instruction body must not be empty;
- unknown frontmatter keys are rejected, so a typo cannot silently disable a skill;
- a skill containing what looks like a credential is refused;
- imported skills must keep their `LICENSE.txt`.

## Commands

```sh
npm test                      # includes the skill engine and every real skill
node scripts/skills.mjs list      # provenance, risk, dependencies, executables, findings
node scripts/skills.mjs validate  # fail loudly if a skill is malformed
node scripts/skills.mjs match "<task>"
node scripts/skills.mjs stats     # usage counters from $MORPHEUS_HOME/skills/usage.json
```

Usage counters live outside the repository (`$MORPHEUS_HOME/skills/usage.json`, default
`~/.config/morpheus/skills/usage.json`) and store counts and timestamps only — never task text.
