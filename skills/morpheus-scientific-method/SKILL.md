---
name: morpheus-scientific-method
description: Use for physics, chemistry, biology or mathematics problems that need calculation, derivation, estimation or evidence review. Covers units, approximations, tool-based computation and sanity checks.
---

# Scientific problem solving

1. **Define the problem**: knowns, unknowns, units, constraints.
2. **Choose the model** and state its approximations and validity range. Separate established results from hypotheses and open questions.
3. **Compute with tools**: `morpheus_calculate` for expressions (supports variables, pi, e, trig, logs). For larger computation, write a short script and request approval to run it.
4. **Sanity-check**: dimensional analysis, limiting cases, order of magnitude, and a second independent calculation where cheap.
5. **Provenance**: for any current or source-dependent claim record the source and its quality. Unverifiable claims are labelled unverified.
6. **Report** the derivation and the numbers so they can be reproduced, with units and uncertainty.

`morpheus_calculate` does not do unit conversion; convert units explicitly and show the factors.
