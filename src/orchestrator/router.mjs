// Hybrid routing (spec section 6.1): deterministic pre-routing for obvious cases; anything
// ambiguous or complex is handed to the Supreme Leader / a model-assisted classifier.
// A model's routing answer is accepted only if it names a registered agent.

const RULES = [
  { agent: "ultimate-gambler", re: /\b(probabilit(?:y|ies)|expected value|\bEV\b|odds|risk|bayes(?:ian)?|confidence interval|sensitivity analysis)\b/i },
  { agent: "ultimate-scientist", re: /\b(physics|chemistry|chemical|biology|biological|equation|derive|derivation|molecul\w+|integral|differential|simulat\w+|theorem|proof)\b/i },
  { agent: "ultimate-architect", re: /\b(architecture|design (?:a|the|an)|trade-?offs?|dependency (?:graph|map)|review the (?:design|structure))\b/i },
  { agent: "ultimate-programmer", re: /\b(implement|refactor|debug|fix (?:the |a )?bug|unit tests?|write (?:a )?(?:function|script|test))\b/i },
];
const COMPLEX = /\b(research|and then|then (?:build|implement|write|analy[sz]e)|end-to-end|full report|multi-?step|plan and)\b/i;

/**
 * @returns {{complexity: "simple"|"medium"|"complex", agent: string, via: "deterministic"|"leader"}}
 */
export function route(task, { registered }) {
  if (typeof task !== "string" || !task.trim()) throw new Error("task must be a non-empty string");
  const matched = RULES.filter((r) => r.re.test(task) && registered.includes(r.agent));
  const leader = "supreme-leader";
  if (COMPLEX.test(task) || matched.length > 1) return { complexity: "complex", agent: leader, via: "leader" };
  if (matched.length === 1) return { complexity: "medium", agent: matched[0].agent, via: "deterministic" };
  // Ambiguous: let the Leader (or a model-assisted classifier) decide.
  return { complexity: task.trim().split(/\s+/).length <= 12 ? "simple" : "medium", agent: leader, via: "leader" };
}

/** Validate a model-produced routing decision: only registered agents are accepted. */
export function validateModelRoute(decision, { registered }) {
  if (typeof decision !== "object" || decision === null) throw new Error("routing decision must be an object");
  if (!registered.includes(decision.agent)) throw new Error(`model selected unregistered agent "${decision.agent}"`);
  if (!["simple", "medium", "complex"].includes(decision.complexity)) throw new Error(`invalid complexity "${decision.complexity}"`);
  return { complexity: decision.complexity, agent: decision.agent, via: "model" };
}
