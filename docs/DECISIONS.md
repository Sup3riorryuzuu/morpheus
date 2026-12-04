# Decisions

## ADR-001: Independent MORPHEUS runtime with optional OpenCode compatibility

*Status: accepted; revised 2026-12-03 to supersede the original overlay-first decision.*

Options evaluated against OpenCode v2.4.1 (MIT):

1. **Fork OpenCode.** Fast access to its capabilities, but a permanent merge burden against a
   fast-moving monorepo and reduced independence.
2. **OpenCode-first overlay.** Extend only through public configuration, MCP and skills interfaces.
   This was the initial direction, but it left MORPHEUS dependent on another host for execution.
3. **Independent runtime with optional compatibility (chosen).** MORPHEUS owns its CLI, task
   pipeline, provider transport, tool loop, permission evaluation, orchestration and memory. An
   optional config builder can generate an OpenCode-compatible configuration for users who want
   OpenCode as an additional host.

Consequences:
- `morpheus run` does not require OpenCode, Bun, or OpenCode source/runtime dependencies.
- The standalone runtime is Node.js ESM and uses Node's built-in facilities. `node:sqlite` is
  experimental in Node 22 and remains an explicit compatibility consideration.
- OpenCode config generation is a separate compatibility path. The OpenCode host owns its own
  sessions, TUI, provider adapters and enforcement behavior; that path must be verified against the
  exact OpenCode version being used.
- MORPHEUS's standalone pipeline enforces MORPHEUS policy directly. The generated OpenCode config
  expresses the same policy for the optional host, whose scanner/runtime is a separate enforcement
  point.
- Reconsider this decision if a required capability cannot be safely expressed in MORPHEUS's own
  runtime, or if a supported external host provides a compelling integration without compromising
  independence.

## ADR-002: MCP is the interoperability boundary for tools

MORPHEUS exposes its own capabilities through an MCP stdio server and can start imported local MCP
servers through its client. This keeps tool interfaces testable without OpenCode and available to
other MCP-capable clients. The standalone client currently supports stdio; remote HTTP MCP transport
is not implemented.

## ADR-003: One policy source, compiled; profiles may only tighten

Permissions live in `policy/permissions.json`. Agent profiles accept only `ask`/`deny` rules, L3
rules are appended last, and unknown keys are errors. An agent therefore cannot raise its own
privileges through configuration. The reference evaluator is unit-tested against wildcard rules,
resource matching and strictest-effect behavior.

## ADR-004: Zero runtime dependencies, Node ESM

The MORPHEUS core runtime uses Node's standard library and has no npm runtime dependency install
step. Skills may declare optional external runtimes, packages and executables in
`skills/manifest.json`; those are not core runtime dependencies. `node:sqlite` is experimental in
Node 22, so revisit this decision when it stabilizes or switch to a SQLite driver behind the existing
`MemoryStore` interface.

## ADR-005: MORPHEUS memory is separate from host sessions

MORPHEUS memory stores curated facts and decisions with provenance. It is not a transcript archive.
Memory tools are user-visible and support listing, confirmation and deletion. Automatic extraction
and automatic context injection are not implemented yet.

## ADR-006: OpenCode is not vendored into this repository

OpenCode remains an optional compatibility target, not a source or runtime dependency. It is large
and independently licensed. `scripts/vendor-opencode.sh` can place a checkout at `vendor/` for
schema comparison; `vendor/` is git-ignored. Any manually vendored checkout must retain its upstream
`LICENSE`.
