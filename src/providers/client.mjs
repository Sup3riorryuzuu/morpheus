// MORPHEUS provider transport.
//
// registry.mjs validates provider DEFINITIONS; this module is what actually talks to one over
// HTTP. It exists because the audit could not verify request construction, streaming, tool
// calling or retries from a validator alone.
//
// Deliberate limits:
//   - Only the OpenAI chat-completions wire format is implemented (openai-compatible providers).
//     An anthropic-compatible provider validates but this client refuses to guess its framing.
//   - A builtin provider without a baseURL is left to the host runtime. A builtin provider with an
//     explicit baseURL (OpenRouter, configured Ollama) can use this client when it speaks the
//     OpenAI-compatible protocol.
//   - The credential is read from the environment at call time and only ever placed in an
//     Authorization header. It is never returned by describe(), logged, or put in an error.
//
// Pure HTTP: no globals are mutated, so tests run it against a local mock server.

import { resolveModel, validateRegistry, parseModelRef } from "./registry.mjs";

export class ProviderTransportError extends Error {
  constructor(message, { cause, attempts } = {}) {
    super(message);
    this.name = "ProviderTransportError";
    this.attempts = attempts ?? 1;
    if (cause) this.cause = cause;
  }
}

export class ProviderAuthError extends ProviderTransportError {
  constructor(message, options) {
    super(message, options);
    this.name = "ProviderAuthError";
  }
}

export class ProviderRequestError extends ProviderTransportError {
  constructor(message, { status, options } = {}) {
    super(message, options);
    this.name = "ProviderRequestError";
    this.status = status;
  }
}

const RETRYABLE_STATUS = new Set([408, 409, 425, 429, 500, 502, 503, 504]);
const ROLES = ["system", "user", "assistant", "tool"];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function assertMessages(messages) {
  if (!Array.isArray(messages) || messages.length === 0) {
    throw new ProviderRequestError("messages must be a non-empty array");
  }
  for (const [i, message] of messages.entries()) {
    if (!message || typeof message !== "object") throw new ProviderRequestError(`messages[${i}] must be an object`);
    if (!ROLES.includes(message.role)) throw new ProviderRequestError(`messages[${i}].role must be one of ${ROLES.join(", ")}`);
    if (message.content !== undefined && typeof message.content !== "string" && !Array.isArray(message.content)) {
      throw new ProviderRequestError(`messages[${i}].content must be a string or a content-part array`);
    }
  }
}

function assertTools(tools) {
  if (tools === undefined) return;
  if (!Array.isArray(tools)) throw new ProviderRequestError("tools must be an array");
  for (const [i, tool] of tools.entries()) {
    if (!tool || tool.type !== "function" || typeof tool.function?.name !== "string" || !tool.function.name) {
      throw new ProviderRequestError(`tools[${i}] must be {type:"function", function:{name, ...}}`);
    }
  }
}

/** Read the credential for a provider. The value is returned but never included in messages. */
export function resolveCredential(provider, env = process.env) {
  const name = provider.credentials?.env;
  // Registry validation restricts credential-free providers to HTTP loopback endpoints.
  if (!name) return null;
  const value = env?.[name];
  if (typeof value !== "string" || value.trim() === "") {
    throw new ProviderAuthError(`provider "${provider.id}": environment variable ${name} is not set`);
  }
  return value;
}

/** A redaction-safe view of a request, for logs, audit reports and error messages. */
export function describeRequest(request) {
  return {
    provider: request.provider,
    model: request.model,
    url: request.url,
    headers: Object.keys(request.headers),
    stream: request.body.stream === true,
    tools: (request.body.tools ?? []).map((t) => t.function.name),
    messages: request.body.messages.length,
  };
}

/**
 * Build a chat-completions request for `provider/model`.
 * Throws before any network call when the provider cannot be served by this client.
 */
export function buildRequest(providers, ref, options = {}) {
  const { messages, tools, stream = false, temperature, maxTokens, env = process.env } = options;
  assertMessages(messages);
  assertTools(tools);
  const map = providers instanceof Map ? providers : validateRegistry(providers);
  const resolved = resolveModel(map, ref);
  const provider = map.get(resolved.provider);
  if (!provider.baseURL) {
    throw new ProviderTransportError(
      `provider "${provider.id}" is built into the runtime and declares no endpoint here; ` +
        `configure a baseURL to use MORPHEUS's own client (see docs/PROVIDERS.md)`,
    );
  }
  if ((provider.protocol ?? "openai-compatible") !== "openai-compatible") {
    throw new ProviderTransportError(
      `provider "${provider.id}" speaks "${provider.protocol}"; this client only implements openai-compatible framing`,
    );
  }
  const key = resolveCredential(provider, env);
  const url = `${provider.baseURL.replace(/\/+$/, "")}/chat/completions`;
  const headers = {
    "content-type": "application/json",
    ...(provider.headers ?? {}),
    ...(key ? { authorization: `Bearer ${key}` } : {}),
  };
  const body = {
    model: resolved.model,
    messages,
    stream: stream === true,
    ...(tools && tools.length ? { tools, tool_choice: "auto" } : {}),
    ...(temperature !== undefined ? { temperature } : {}),
    ...(maxTokens !== undefined ? { max_tokens: maxTokens } : {}),
  };
  return {
    provider: provider.id,
    model: resolved.model,
    ref,
    url,
    headers,
    body,
    // Not part of the wire request: used by retry logic and the audit trail.
    timeoutMs: options.timeoutMs,
  };
}

/** Normalize an OpenAI response body into MORPHEUS's shape. */
export function normalizeResponse(json, ref = "?") {
  const choice = json?.choices?.[0];
  if (!choice) throw new ProviderRequestError(`provider returned no choices for "${ref}"`);
  const message = choice.message ?? {};
  const toolCalls = (message.tool_calls ?? []).map((call, index) => {
    let args = {};
    const raw = call.function?.arguments;
    if (typeof raw === "string" && raw.trim()) {
      try {
        args = JSON.parse(raw);
      } catch {
        // A malformed argument blob is a model error, not a transport error: surface it.
        throw new ProviderRequestError(`tool call ${call.id ?? index} has arguments that are not JSON`);
      }
    }
    return { id: call.id ?? `call_${index}`, name: call.function?.name, arguments: args, raw };
  });
  return {
    text: typeof message.content === "string" ? message.content : "",
    toolCalls,
    finishReason: choice.finish_reason ?? null,
    usage: json.usage ?? null,
    model: json.model ?? null,
  };
}

/** Which statuses are worth another attempt. Auth and malformed requests are not. */
export function isRetryable(status) {
  return RETRYABLE_STATUS.has(status);
}

function retryDelayMs(attempt, response, backoffMs) {
  const header = response?.headers?.get?.("retry-after");
  if (header) {
    const seconds = Number(header);
    if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, 30000);
    const date = Date.parse(header);
    if (Number.isFinite(date)) return Math.max(0, Math.min(date - Date.now(), 30000));
  }
  return backoffMs * 2 ** attempt;
}

/** Read an error body without ever echoing it wholesale (it can contain the prompt). */
function errorDetail(text) {
  try {
    const json = JSON.parse(text);
    const message = json?.error?.message ?? json?.message;
    if (typeof message === "string") return message.slice(0, 300);
  } catch {
    // not JSON
  }
  return "";
}

export function createProviderClient({
  providers,
  env = process.env,
  fetchImpl = globalThis.fetch,
  timeoutMs = 120000,
  maxRetries = 2,
  backoffMs = 250,
  sleepImpl = sleep,
} = {}) {
  if (typeof fetchImpl !== "function") throw new ProviderTransportError("fetchImpl must be a function");
  const map = providers instanceof Map ? providers : validateRegistry(providers);

  async function send(request, { signal } = {}) {
    let lastError;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(new Error("timeout")), request.timeoutMs ?? timeoutMs);
      const onAbort = () => controller.abort(signal.reason);
      signal?.addEventListener?.("abort", onAbort, { once: true });
      let response;
      try {
        response = await fetchImpl(request.url, {
          method: "POST",
          headers: request.headers,
          body: JSON.stringify(request.body),
          signal: controller.signal,
        });
      } catch (err) {
        lastError = err;
        if (signal?.aborted) throw new ProviderTransportError(`${request.provider}: request aborted`, { cause: err, attempts: attempt + 1 });
        if (attempt === maxRetries) {
          const timedOut = controller.signal.aborted;
          throw new ProviderTransportError(
            `${request.provider}: ${timedOut ? "request timed out" : "network error"} after ${attempt + 1} attempt(s)`,
            { cause: err, attempts: attempt + 1 },
          );
        }
        await sleepImpl(backoffMs * 2 ** attempt);
        continue;
      } finally {
        clearTimeout(timeout);
        signal?.removeEventListener?.("abort", onAbort);
      }

      if (response.ok) return response;

      const status = response.status;
      const text = await response.text().catch(() => "");
      const detail = errorDetail(text);
      if (status === 401 || status === 403) {
        throw new ProviderAuthError(
          `${request.provider}: authentication failed (HTTP ${status}) for ${request.body.model}` +
            `${detail ? `: ${detail}` : ""}; check the credential variable and that the key is valid`,
          { attempts: attempt + 1 },
        );
      }
      if (!isRetryable(status)) {
        throw new ProviderRequestError(
          `${request.provider}: request rejected (HTTP ${status})${detail ? `: ${detail}` : ""}`,
          { status, attempts: attempt + 1 },
        );
      }
      if (attempt === maxRetries) {
        throw new ProviderTransportError(
          `${request.provider}: HTTP ${status} after ${attempt + 1} attempt(s)${detail ? `: ${detail}` : ""}`,
          { attempts: attempt + 1 },
        );
      }
      await sleepImpl(retryDelayMs(attempt, response, backoffMs));
    }
    throw new ProviderTransportError(`${request.provider}: exhausted retries`, { cause: lastError });
  }

  async function chat(ref, options = {}) {
    const request = buildRequest(map, ref, { ...options, env, stream: false });
    const response = await send(request, { signal: options.signal });
    const json = await response.json().catch((err) => {
      throw new ProviderRequestError(`${request.provider}: response was not JSON`, { cause: err });
    });
    return normalizeResponse(json, ref);
  }

  /**
   * Stream a completion. Yields:
   *   {type:"text-delta", text}
   *   {type:"tool-call", id, name, arguments, raw}
   *   {type:"finish", reason, usage}
   */
  async function* stream(ref, options = {}) {
    const request = buildRequest(map, ref, { ...options, env, stream: true });
    const response = await send(request, { signal: options.signal });
    if (!response.body) throw new ProviderTransportError(`${request.provider}: response has no body to stream`);
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    const toolCalls = new Map();
    let finished = false;
    let usage = null;

    const handleEvent = (payload) => {
      if (payload === "[DONE]") return [];
      let json;
      try {
        json = JSON.parse(payload);
      } catch {
        return []; // keep-alive or provider-specific noise
      }
      const events = [];
      const choice = json.choices?.[0];
      if (json.usage) usage = json.usage;
      if (!choice) return events;
      const delta = choice.delta ?? {};
      if (typeof delta.content === "string" && delta.content) events.push({ type: "text-delta", text: delta.content });
      for (const [index, part] of (delta.tool_calls ?? []).entries()) {
        const slot = part.index ?? index;
        const current = toolCalls.get(slot) ?? { id: part.id, name: undefined, raw: "" };
        if (part.id) current.id = part.id;
        if (part.function?.name) current.name = part.function.name;
        if (typeof part.function?.arguments === "string") current.raw += part.function.arguments;
        toolCalls.set(slot, current);
      }
      if (choice.finish_reason) {
        finished = true;
        events.push({ type: "finish", reason: choice.finish_reason, usage });
      }
      return events;
    };

    const drain = (flush = false) => {
      const events = [];
      let boundary = buffer.indexOf("\n\n");
      while (boundary >= 0) {
        const block = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        for (const line of block.split(/\r?\n/)) {
          if (line.startsWith("data:")) events.push(...handleEvent(line.slice(5).trim()));
        }
        boundary = buffer.indexOf("\n\n");
      }
      if (flush && buffer.trim()) {
        for (const line of buffer.split(/\r?\n/)) {
          if (line.startsWith("data:")) events.push(...handleEvent(line.slice(5).trim()));
        }
        buffer = "";
      }
      return events;
    };

    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        for (const event of drain()) yield event;
      }
      buffer += decoder.decode();
      for (const event of drain(true)) yield event;
    } finally {
      reader.releaseLock?.();
    }

    for (const [index, call] of [...toolCalls.entries()].sort((a, b) => a[0] - b[0])) {
      let args = {};
      if (call.raw?.trim()) {
        try {
          args = JSON.parse(call.raw);
        } catch {
          throw new ProviderRequestError(`streamed tool call ${call.id ?? index} has arguments that are not JSON`);
        }
      }
      yield { type: "tool-call", id: call.id ?? `call_${index}`, name: call.name, arguments: args, raw: call.raw };
    }
    if (!finished) yield { type: "finish", reason: null, usage };
  }

  return {
    chat,
    stream,
    build: (ref, options = {}) => buildRequest(map, ref, { ...options, env }),
    describe: (ref, options = {}) => describeRequest(buildRequest(map, ref, { ...options, env })),
    providers: map,
  };
}

/** Tool definitions in the OpenAI shape, from MORPHEUS's own MCP tool listings. */
export function toOpenAiTools(tools) {
  return tools.map((tool) => ({
    type: "function",
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.inputSchema ?? { type: "object", properties: {} },
    },
  }));
}

/** A model reference is "served" when the registry knows a provider with a usable endpoint. */
export function isServedLocally(providers, ref) {
  const map = providers instanceof Map ? providers : validateRegistry(providers);
  const { provider } = parseModelRef(ref);
  return Boolean(map.get(provider)?.baseURL);
}
