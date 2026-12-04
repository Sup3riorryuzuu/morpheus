// Decision-analysis tools for the Ultimate Gambler.
// Rule: probabilities are never invented or silently repaired. Inputs that do not form a valid
// distribution, or that lack a stated basis, are rejected with a structured error.

export class AnalysisError extends Error {
  constructor(message) {
    super(message);
    this.name = "AnalysisError";
  }
}

const EPS = 1e-9;

function finite(x, name) {
  if (typeof x !== "number" || !Number.isFinite(x)) throw new AnalysisError(`${name} must be a finite number`);
  return x;
}

function validateOutcomes(outcomes) {
  if (!Array.isArray(outcomes) || outcomes.length < 2) throw new AnalysisError("outcomes must be an array of at least 2 items");
  const labels = new Set();
  let total = 0;
  for (const [i, o] of outcomes.entries()) {
    if (typeof o?.label !== "string" || !o.label) throw new AnalysisError(`outcomes[${i}].label must be a non-empty string`);
    if (labels.has(o.label)) throw new AnalysisError(`duplicate outcome label "${o.label}"`);
    labels.add(o.label);
    const p = finite(o.probability, `outcomes[${i}].probability`);
    if (p < 0 || p > 1) throw new AnalysisError(`outcomes[${i}].probability must be between 0 and 1`);
    finite(o.value, `outcomes[${i}].value`);
    total += p;
  }
  if (Math.abs(total - 1) > 1e-6) {
    throw new AnalysisError(`probabilities sum to ${total}, not 1; fix the inputs (they are not normalized automatically)`);
  }
}

function requireBasis(basis) {
  if (typeof basis !== "string" || basis.trim().length < 5) {
    throw new AnalysisError(
      "probability_basis is required: state where the probabilities come from (data, source or explicit assumption). " +
        "Without a basis a reliable probability cannot be calculated.",
    );
  }
}

export function expectedValue({ outcomes, probability_basis, cost = 0 }) {
  requireBasis(probability_basis);
  validateOutcomes(outcomes);
  finite(cost, "cost");
  const ev = outcomes.reduce((s, o) => s + o.probability * o.value, 0);
  const variance = outcomes.reduce((s, o) => s + o.probability * (o.value - ev) ** 2, 0);
  return {
    expected_value: ev - cost,
    expected_value_before_cost: ev,
    cost,
    variance,
    std_dev: Math.sqrt(variance),
    contributions: outcomes.map((o) => ({ label: o.label, probability: o.probability, value: o.value, contribution: o.probability * o.value })),
    probability_basis,
    note: "Result is only as reliable as the stated probability basis.",
  };
}

/** Vary one outcome's probability from `low` to `high`; others are rescaled proportionally. */
export function sensitivity({ outcomes, probability_basis, vary, low = 0, high = 1, steps = 11, cost = 0 }) {
  requireBasis(probability_basis);
  validateOutcomes(outcomes);
  finite(cost, "cost");
  const idx = outcomes.findIndex((o) => o.label === vary);
  if (idx < 0) throw new AnalysisError(`vary: no outcome labelled "${vary}"`);
  finite(low, "low"); finite(high, "high");
  if (low < 0 || high > 1 || low >= high) throw new AnalysisError("need 0 <= low < high <= 1");
  if (!Number.isInteger(steps) || steps < 2 || steps > 201) throw new AnalysisError("steps must be an integer from 2 to 201");

  const p0 = outcomes[idx].probability;
  if (1 - p0 < EPS) throw new AnalysisError("cannot rescale other outcomes when the varied probability is 1");
  const others = outcomes.filter((_, i) => i !== idx);
  // Expected value of the remaining outcomes, conditional on the varied one not happening.
  const eOther = others.reduce((s, o) => s + (o.probability / (1 - p0)) * o.value, 0);
  const v = outcomes[idx].value;
  const evAt = (p) => p * v + (1 - p) * eOther - cost;

  const curve = Array.from({ length: steps }, (_, k) => {
    const p = low + ((high - low) * k) / (steps - 1);
    return { probability: p, expected_value: evAt(p) };
  });
  let breakeven = null;
  if (Math.abs(v - eOther) > EPS) {
    const p = (cost - eOther) / (v - eOther);
    if (p >= 0 && p <= 1) breakeven = p;
  }
  return {
    varied: vary,
    base_probability: p0,
    base_expected_value: evAt(p0),
    breakeven_probability: breakeven,
    breakeven_in_range: breakeven !== null && breakeven >= low && breakeven <= high,
    curve,
    probability_basis,
  };
}

export function bayesUpdate({ prior, likelihood_if_true, likelihood_if_false, evidence_description }) {
  for (const [name, x] of [["prior", prior], ["likelihood_if_true", likelihood_if_true], ["likelihood_if_false", likelihood_if_false]]) {
    finite(x, name);
    if (x < 0 || x > 1) throw new AnalysisError(`${name} must be between 0 and 1`);
  }
  if (typeof evidence_description !== "string" || evidence_description.trim().length < 3) {
    throw new AnalysisError("evidence_description is required: say what was observed");
  }
  const marginal = prior * likelihood_if_true + (1 - prior) * likelihood_if_false;
  if (marginal < EPS) throw new AnalysisError("the evidence has probability 0 under both hypotheses; the update is undefined");
  const posterior = (prior * likelihood_if_true) / marginal;
  const bayes_factor = likelihood_if_false < EPS ? null : likelihood_if_true / likelihood_if_false;
  return { prior, posterior, marginal_likelihood: marginal, bayes_factor, evidence_description };
}

const Z = { 0.8: 1.2815515655446004, 0.9: 1.6448536269514722, 0.95: 1.959963984540054, 0.99: 2.5758293035489004 };

/** Wilson score interval for an observed proportion. */
export function proportionInterval({ successes, n, confidence = 0.95 }) {
  if (!Number.isInteger(n) || n < 1) throw new AnalysisError("n must be a positive integer");
  if (!Number.isInteger(successes) || successes < 0 || successes > n) throw new AnalysisError("successes must be an integer from 0 to n");
  const z = Z[confidence];
  if (z === undefined) throw new AnalysisError(`confidence must be one of ${Object.keys(Z).join(", ")}`);
  const p = successes / n;
  const denom = 1 + (z * z) / n;
  const centre = (p + (z * z) / (2 * n)) / denom;
  const half = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / denom;
  return {
    observed: p, n, successes, confidence, method: "wilson",
    lower: Math.max(0, centre - half), upper: Math.min(1, centre + half),
    caveat: n < 30 ? "small sample: the interval is wide and assumes independent trials" : "assumes independent, identically distributed trials",
  };
}
