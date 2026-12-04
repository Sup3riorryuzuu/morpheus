// MCP (Model Context Protocol) request handler, transport-independent so it can be unit-tested.
// Implements: initialize, notifications/initialized, ping, tools/list, tools/call.
import { calculate, CalcError } from "./tools/calculator.mjs";
import { expectedValue, sensitivity, bayesUpdate, proportionInterval, AnalysisError } from "./tools/gambler.mjs";
import { MemoryError, LAYERS, SOURCES, STATUSES } from "./tools/memory.mjs";

export const SERVER_INFO = { name: "morpheus", version: "0.1.0" };
const PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];

const outcomeSchema = {
  type: "array", minItems: 2,
  items: {
    type: "object", required: ["label", "probability", "value"],
    properties: { label: { type: "string" }, probability: { type: "number", minimum: 0, maximum: 1 }, value: { type: "number" } },
  },
};

export function createTools(getMemory) {
  const memArgs = (a) => ({ layer: a.layer, project: a.project, limit: a.limit });
  return [
    {
      name: "calculate",
      description: "Evaluate a mathematical expression exactly as written (+ - * / % ^, parentheses, sqrt, sin, ln, log10, exp, min, max, fact, constants pi/e/tau). Use instead of mental arithmetic.",
      inputSchema: { type: "object", required: ["expression"], properties: { expression: { type: "string" }, variables: { type: "object", additionalProperties: { type: "number" } } } },
      run: (a) => ({ expression: a.expression, result: calculate(a.expression, a.variables ?? {}) }),
    },
    {
      name: "expected_value",
      description: "Expected value, variance and per-outcome contributions for a discrete distribution. Probabilities must sum to 1 and a probability_basis must state where they come from; nothing is invented or normalized.",
      inputSchema: { type: "object", required: ["outcomes", "probability_basis"], properties: { outcomes: outcomeSchema, probability_basis: { type: "string" }, cost: { type: "number" } } },
      run: (a) => expectedValue(a),
    },
    {
      name: "sensitivity",
      description: "How expected value changes as one outcome's probability varies (others rescaled proportionally), with the break-even probability.",
      inputSchema: { type: "object", required: ["outcomes", "probability_basis", "vary"], properties: { outcomes: outcomeSchema, probability_basis: { type: "string" }, vary: { type: "string" }, low: { type: "number" }, high: { type: "number" }, steps: { type: "integer" }, cost: { type: "number" } } },
      run: (a) => sensitivity(a),
    },
    {
      name: "bayes_update",
      description: "Posterior probability of a hypothesis given a prior and the likelihood of the evidence if the hypothesis is true or false.",
      inputSchema: { type: "object", required: ["prior", "likelihood_if_true", "likelihood_if_false", "evidence_description"], properties: { prior: { type: "number" }, likelihood_if_true: { type: "number" }, likelihood_if_false: { type: "number" }, evidence_description: { type: "string" } } },
      run: (a) => bayesUpdate(a),
    },
    {
      name: "proportion_interval",
      description: "Wilson confidence interval for an observed success rate (successes out of n trials).",
      inputSchema: { type: "object", required: ["successes", "n"], properties: { successes: { type: "integer" }, n: { type: "integer" }, confidence: { type: "number", enum: [0.8, 0.9, 0.95, 0.99] } } },
      run: (a) => proportionInterval(a),
    },
    {
      name: "memory_save",
      description: "Save a durable fact, decision or note. Layers: working, session, user, project (needs project), knowledge. Duplicates are merged. Credentials are refused. Do not store whole conversations.",
      inputSchema: { type: "object", required: ["layer", "content", "source"], properties: { layer: { type: "string", enum: LAYERS }, project: { type: "string" }, content: { type: "string" }, tags: { type: "array", items: { type: "string" } }, source: { type: "string", enum: SOURCES }, status: { type: "string", enum: STATUSES }, ttl_seconds: { type: "integer" } } },
      run: (a) => getMemory().save(a),
    },
    {
      name: "memory_search",
      description: "Search saved memory. Project memory is returned only when that project is named.",
      inputSchema: { type: "object", required: ["query"], properties: { query: { type: "string" }, layer: { type: "string", enum: LAYERS }, project: { type: "string" }, limit: { type: "integer" } } },
      run: (a) => ({ results: getMemory().search({ query: a.query, ...memArgs(a) }) }),
    },
    {
      name: "memory_list",
      description: "List saved memory, newest first, optionally by layer and project.",
      inputSchema: { type: "object", properties: { layer: { type: "string", enum: LAYERS }, project: { type: "string" }, limit: { type: "integer" } } },
      run: (a) => ({ results: getMemory().list(memArgs(a)) }),
    },
    {
      name: "memory_confirm",
      description: "Mark a provisional memory as confirmed (only after the user confirmed it).",
      inputSchema: { type: "object", required: ["id"], properties: { id: { type: "integer" } } },
      run: (a) => getMemory().confirm(a.id),
    },
    {
      name: "memory_delete",
      description: "Delete one memory by id (user control over their own data).",
      inputSchema: { type: "object", required: ["id"], properties: { id: { type: "integer" } } },
      run: (a) => getMemory().delete(a.id),
    },
  ];
}

const KNOWN_ERRORS = [CalcError, AnalysisError, MemoryError];

export function createHandler({ getMemory }) {
  const tools = createTools(getMemory);
  const byName = new Map(tools.map((t) => [t.name, t]));
  const ok = (id, result) => ({ jsonrpc: "2.0", id, result });
  const fail = (id, code, message) => ({ jsonrpc: "2.0", id, error: { code, message } });

  return function handle(message) {
    if (typeof message !== "object" || message === null || message.jsonrpc !== "2.0" || typeof message.method !== "string") {
      return fail(message?.id ?? null, -32600, "Invalid Request");
    }
    const { id, method, params } = message;
    const isNotification = id === undefined;
    switch (method) {
      case "initialize": {
        const asked = params?.protocolVersion;
        return ok(id, {
          protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: SERVER_INFO,
        });
      }
      case "notifications/initialized":
      case "notifications/cancelled":
        return null;
      case "ping":
        return ok(id, {});
      case "tools/list":
        return ok(id, { tools: tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) });
      case "tools/call": {
        const tool = byName.get(params?.name);
        if (!tool) return fail(id, -32602, `Unknown tool: ${params?.name}`);
        const args = params.arguments ?? {};
        if (typeof args !== "object" || args === null || Array.isArray(args)) return fail(id, -32602, "arguments must be an object");
        try {
          const result = tool.run(args);
          return ok(id, { content: [{ type: "text", text: JSON.stringify(result, null, 2) }], isError: false });
        } catch (err) {
          const known = KNOWN_ERRORS.some((E) => err instanceof E);
          // Unexpected errors are not echoed (no stack traces or internals in tool output).
          const text = JSON.stringify({ error: { type: known ? err.name : "InternalError", message: known ? err.message : "internal error" } });
          return ok(id, { content: [{ type: "text", text }], isError: true });
        }
      }
      default:
        return isNotification ? null : fail(id, -32601, `Method not found: ${method}`);
    }
  };
}
