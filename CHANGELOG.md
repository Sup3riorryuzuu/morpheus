# Changelog

Notable changes to MORPHEUS are documented here. This project is under active development; releases
before 1.0 may include breaking changes.

## 0.2.0 — 2026-12-04

### Added
- GitHub Actions CI for Node.js 22 and 24 on Linux, plus Node.js 22 on Windows.
- Cross-platform JavaScript syntax check (`npm run check:syntax`).
- Windows 11 + Ollama Cloud installation guide.
- Contribution, security, code-of-conduct, issue and pull-request templates.

### Changed
- Public defaults no longer include a maintainer-specific model or local OpenCode plugin path.
- OpenCode plugins remain supported as explicit optional build-time declarations.
- Generated `dist/` output and historical local backups are excluded from the public source package.
- Documentation and migration notes use portable paths and generic maintainer references.

### Verified
- Unit tests: 272 passed.
- Focused integration tests: 123 passed.
- JavaScript syntax: 56 modules passed.
- Skills: 14 validated; 7 script-bearing/high-risk skills require approval.
- Doctor and portable OpenCode config build completed successfully.

Live provider connectivity, Windows CI execution, and third-party OpenCode plugin memory operation are
not claimed as verified by this source-preparation pass.
