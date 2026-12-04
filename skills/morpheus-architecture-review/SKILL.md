---
name: morpheus-architecture-review
description: Use before designing or changing a software system. Procedure for mapping an existing repository, comparing design options, listing risks and producing an implementation plan another engineer can execute.
---

# Architecture review

1. **Map the repository**: top-level layout, package boundaries, entry points, dependency direction. Cite file paths for every claim.
2. **Separate** what exists, what is missing, and what you infer.
3. **Options**: when a real choice exists give at least two options and compare maintainability, performance, security, reuse and long-term independence.
4. **Risks**: security, failure modes, migration cost, test gaps.
5. **Plan**: ordered steps, files to change, tests to add, definition of done per step.
6. **Decision record**: write the decision and the reason so it survives between sessions (use `morpheus_memory_save` with layer `project`).
