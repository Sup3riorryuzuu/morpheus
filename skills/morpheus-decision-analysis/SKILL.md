---
name: morpheus-decision-analysis
description: Use for probability, expected value, risk, betting, forecasting or decision-under-uncertainty questions. Gives the procedure for separating data from assumptions and for using the morpheus_expected_value, morpheus_sensitivity, morpheus_bayes_update and morpheus_proportion_interval tools without inventing probabilities.
---

# Decision analysis

1. **List the events and the decision options.** Write each outcome with its payoff in a single unit.
2. **Classify every input** as one of: observed data, sourced fact (with the source), explicit assumption, or subjective judgment. Keep the labels in the final report.
3. **Probabilities need a basis.** If you cannot say where a probability comes from, say "a reliable probability cannot be estimated from the available evidence" and stop that branch. Do not pick a number to fill a table.
4. **Compute with tools**, not by hand:
   - `morpheus_expected_value` - EV, variance, contributions. Pass `probability_basis`.
   - `morpheus_sensitivity` - vary the least certain probability; report the break-even probability.
   - `morpheus_bayes_update` - when new evidence arrives, update the prior with likelihoods.
   - `morpheus_proportion_interval` - when the estimate comes from an observed rate, give a Wilson interval.
5. **Report**: EV, a confidence range where the data justifies one, the break-even probability, what would change the decision, and the assumptions the result depends on.

Never present a point estimate as certainty. Small samples (n < 30) get a warning.
