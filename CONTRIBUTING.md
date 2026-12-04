# Contributing to MORPHEUS

Thanks for considering a contribution. MORPHEUS is an independent AI-agent platform; its standalone
CLI/runtime is the primary execution path and OpenCode config generation is an optional compatibility
path.

## Before opening an issue or pull request

- Search existing issues and pull requests for related work.
- For bugs, include a minimal reproduction and sanitized output.
- Never attach API keys, access tokens, private keys, `.env` files, personal data, or unredacted
  machine-specific paths.
- For larger changes, open an issue first so the design and security implications can be discussed.

## Development setup

Requirements: Node.js >= 22.5. The core runtime has no npm runtime dependencies.

```sh
git clone <repository-url>
cd morpheus
node bin/morpheus.mjs doctor --json
```

## Checks before submitting

```sh
npm test
npm run test:integration
npm run check:syntax
node scripts/skills.mjs validate
node bin/morpheus.mjs doctor --json
node scripts/build-config.mjs --out /tmp/morpheus-opencode.jsonc
```

The GitHub Actions workflow runs these checks on Linux and Windows with supported Node versions.
Tests use local fixtures and mock providers; they do not prove a live provider account works.

## Engineering expectations

- Read the relevant implementation and tests before changing behavior.
- Add regression tests for bug fixes and security-sensitive changes.
- Keep permission defaults conservative: unknown actions must not become automatic allows, and
  approval must never override a deny.
- Keep credentials in environment variables. Never commit credential values or secret files.
- Do not add dependencies without explaining why they are needed.
- Preserve third-party skill licenses, notices, provenance, and upstream attribution.
- Document limitations and distinguish mock-tested behavior from live-service verification.
- Keep changes focused and avoid committing generated `dist/`, backups, local databases, or logs.

## Pull requests

Use the pull request template. Explain the behavior change, tests performed, security implications,
and any work that remains incomplete.
