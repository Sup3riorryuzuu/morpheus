# Security policy

## Supported versions

Security fixes are currently developed against the latest code on the default branch. There is no
formal release support window yet.

## Reporting a vulnerability

Please do not publish an exploitable vulnerability in a public issue. Use GitHub's **Report a
vulnerability** feature on the repository's Security tab when private vulnerability reporting is
enabled. If it is not enabled, contact the repository maintainer privately before disclosing details.

Include the affected version/commit, impact, reproduction steps, and any suggested mitigation. Do not
include real credentials or private user data in a report.

## Security boundaries and known limitations

Read [`docs/SECURITY.md`](docs/SECURITY.md) before using MORPHEUS on sensitive workspaces. In
particular, MORPHEUS does not provide an OS-level sandbox; shell commands run with the current
user's privileges. The permission engine is a defense-in-depth control, not a substitute for OS
isolation. Remote provider and third-party MCP integrations require separate trust decisions.
