# GitHub preparation report — MORPHEUS 0.2.0

Prepared: 2026-12-04

## Repository hygiene completed

- Added GitHub Actions CI for Node.js 22/24 on Ubuntu and Node.js 22 on Windows.
- Added bug and feature issue forms, a pull-request template, contribution guidance, a code of conduct,
  and a root-level security policy.
- Added `.editorconfig` and `.gitattributes` for consistent text and line endings.
- Added a cross-platform JavaScript syntax check and the Windows 11 + Ollama Cloud setup guide.
- Added a GitHub publishing checklist and changelog.
- Removed generated `dist/` output and historical local `backups/` from the public source package.
- Removed maintainer-specific model defaults and local plugin declarations from public defaults.
- Kept OpenCode plugin support opt-in through the config builder.
- Rewrote outdated overlay-first decision and notice text to reflect the independent MORPHEUS runtime.
- Replaced personal machine paths in documentation with portable descriptions.
- Expanded `.gitignore` for local state, databases, logs, caches and generated output.

## Checks run in the preparation environment

| Check | Result |
|---|---:|
| `npm test` | 272 passed, 0 failed |
| `npm run test:integration` | 123 passed, 0 failed |
| `npm run check:syntax` | 56/56 modules passed |
| `node scripts/skills.mjs validate` | 14 skills validated; 7 require approval because they ship scripts or have elevated risk |
| `node bin/morpheus.mjs doctor --json` | completed successfully |
| `node scripts/build-config.mjs --out <temporary-file>` | completed successfully |
| Public default config | no plugin declaration, no maintainer-specific model, no personal Windows profile path |

## Not claimed as verified

- GitHub Actions has not run yet; it will run after the first push. Windows and Node.js 24 CI results
  are therefore pending.
- No live Ollama, OneAI or OpenRouter credential was used in this preparation pass.
- The external `opencode-mem` plugin's database, embeddings, automatic capture and UI remain unverified.
- OpenCode host compatibility still needs testing against the exact OpenCode release a user chooses.
- MORPHEUS is an Alpha project, not a stable 1.0 release. Native TUI, interactive multi-turn sessions,
  automatic memory extraction/context injection, remote HTTP MCP and OS-level sandboxing remain open.

## Publishing

Follow [`GITHUB_PUBLISHING.md`](GITHUB_PUBLISHING.md). This report prepares the source package; it does
not create a GitHub repository, push commits, or publish a release.
