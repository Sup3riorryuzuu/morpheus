import { test } from "node:test";
import assert from "node:assert/strict";
import { expectedValue, sensitivity, bayesUpdate, proportionInterval, AnalysisError } from "../src/mcp/tools/gambler.mjs";

const bet = [
  { label: "win", probability: 0.25, value: 100 },
  { label: "lose", probability: 0.75, value: -20 },
];
const basis = "assumed from historical hit rate of 25%";
const close = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);

test("expected value, variance and cost", () => {
  const r = expectedValue({ outcomes: bet, probability_basis: basis });
  close(r.expected_value, 10); // 25 - 15
  close(r.variance, 0.25 * 90 ** 2 + 0.75 * 30 ** 2);
  assert.equal(r.contributions.length, 2);
  close(expectedValue({ outcomes: bet, probability_basis: basis, cost: 4 }).expected_value, 6);
});

test("never invents probabilities: basis is mandatory", () => {
  assert.throws(() => expectedValue({ outcomes: bet }), /probability_basis is required/);
  assert.throws(() => expectedValue({ outcomes: bet, probability_basis: "  " }), AnalysisError);
});

test("never repairs probabilities: bad distributions are rejected", () => {
  const off = [{ label: "a", probability: 0.5, value: 1 }, { label: "b", probability: 0.4, value: 2 }];
  assert.throws(() => expectedValue({ outcomes: off, probability_basis: basis }), /sum to 0\.9/);
  assert.throws(() => expectedValue({ outcomes: [{ label: "a", probability: 1.2, value: 1 }, { label: "b", probability: -0.2, value: 1 }], probability_basis: basis }), /between 0 and 1/);
  assert.throws(() => expectedValue({ outcomes: [bet[0], { ...bet[0] }], probability_basis: basis }), /duplicate/);
  assert.throws(() => expectedValue({ outcomes: [bet[0]], probability_basis: basis }), /at least 2/);
  assert.throws(() => expectedValue({ outcomes: [{ label: "a", probability: 0.5, value: "x" }, bet[1]], probability_basis: basis }), /finite/);
});

test("sensitivity: curve is consistent with expected value and finds break-even", () => {
  const r = sensitivity({ outcomes: bet, probability_basis: basis, vary: "win", low: 0, high: 1, steps: 11 });
  close(r.base_expected_value, 10);
  close(r.curve[0].expected_value, -20);   // p(win)=0
  close(r.curve[10].expected_value, 100);  // p(win)=1
  close(r.curve[5].expected_value, 40);    // p(win)=0.5
  close(r.breakeven_probability, 20 / 120); // 100p - 20(1-p) = 0
  assert.ok(r.breakeven_in_range);
});

test("sensitivity rescales the other outcomes proportionally (3 outcomes)", () => {
  const three = [
    { label: "a", probability: 0.2, value: 10 },
    { label: "b", probability: 0.5, value: 0 },
    { label: "c", probability: 0.3, value: -10 },
  ];
  const r = sensitivity({ outcomes: three, probability_basis: basis, vary: "a", low: 0.4, high: 0.6, steps: 3 });
  // others keep ratio b:c = 5:3. At p(a)=0.5: b=0.3125, c=0.1875 -> EV = 5 + 0 - 1.875
  close(r.curve[1].expected_value, 5 - 0.1875 * 10);
});

test("sensitivity input checks", () => {
  assert.throws(() => sensitivity({ outcomes: bet, probability_basis: basis, vary: "nope" }), /no outcome/);
  assert.throws(() => sensitivity({ outcomes: bet, probability_basis: basis, vary: "win", low: 0.6, high: 0.4 }), /low < high/);
  assert.throws(() => sensitivity({ outcomes: bet, probability_basis: basis, vary: "win", steps: 1 }), /steps/);
});

test("bayes update matches the textbook example", () => {
  // 1% prevalence, 90% sensitivity, 9% false-positive rate -> ~9.2%
  const r = bayesUpdate({ prior: 0.01, likelihood_if_true: 0.9, likelihood_if_false: 0.09, evidence_description: "positive screening result" });
  assert.ok(Math.abs(r.posterior - 0.0917) < 0.0005);
  close(r.bayes_factor, 10);
  assert.throws(() => bayesUpdate({ prior: 0.5, likelihood_if_true: 0, likelihood_if_false: 0, evidence_description: "impossible" }), /undefined/);
  assert.throws(() => bayesUpdate({ prior: 2, likelihood_if_true: 0.5, likelihood_if_false: 0.5, evidence_description: "x y z" }), /between 0 and 1/);
  assert.throws(() => bayesUpdate({ prior: 0.5, likelihood_if_true: 0.5, likelihood_if_false: 0.5 }), /evidence_description/);
});

test("wilson interval matches a known value and flags small samples", () => {
  const r = proportionInterval({ successes: 8, n: 10, confidence: 0.95 });
  assert.ok(Math.abs(r.lower - 0.4902) < 0.001 && Math.abs(r.upper - 0.9433) < 0.001, `${r.lower}, ${r.upper}`);
  assert.match(r.caveat, /small sample/);
  const z = proportionInterval({ successes: 0, n: 20 });
  assert.equal(z.lower, 0);
  assert.ok(z.upper > 0.1);
  assert.throws(() => proportionInterval({ successes: 11, n: 10 }), AnalysisError);
  assert.throws(() => proportionInterval({ successes: 1, n: 10, confidence: 0.5 }), /confidence/);
});
