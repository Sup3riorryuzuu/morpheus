// MORPHEUS provider registry.
//
// Providers were previously documentation only (config/providers.example.jsonc). This module
// makes them a validated, queryable part of the platform: many providers, many models each,
// provider-specific credentials referenced through environment variables (or no credential
// for a loopback-only local endpoint), custom endpoints and optional capability metadata. It
// never stores, reads or emits a credential value (ADR-004,
// docs/SECURITY.md): a provider declares the NAME of an environment variable, and the generated
// runtime config carries `{env:NAME}`.
//
// Pure logic, no I/O, so it is unit-testable without a runtime or a network.

export class ProviderError extends Error {
  constructor(message) {
    super(message);
    this.name = "ProviderError";
  }
}

export const PROTOCOLS = ["openai-compatible", "anthropic-compatible"];

const ID_RE = /^[a-z][a-z0-9-]*$/;
const ENV_RE = /^[A-Z][A-Z0-9_]*$/;
const PROVIDER_KEYS = ["id", "name", "package", "protocol", "baseURL", "credentials", "models", "headers", "builtin", "provenance"];
const MODEL_KEYS = ["name", "limit", "capabilities", "role"];
const LIMIT_KEYS = ["context", "output"];
const CAPABILITY_KEYS = ["tools", "vision", "streaming", "reasoning"];
const ROLES = ["router", "coding", "reasoning", "general", "fast"];

// Shapes that mean "a credential was pasted in" rather than "a credential was referenced".
const SECRET_SHAPES = [
  /sk-[A-Za-z0-9_-]{16,}/,
  /sk-or-v1-[A-Za-z0-9]{16,}/,
  /Bearer\s+[A-Za-z0-9._-]{16,}/,
  /AKIA[0-9A-Z]{16}/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
];

function assertKeys(obj, allowed, where) {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) throw new ProviderError(`${where}: unknown key "${key}"`);
  }
}

function assertNoSecretString(value, where) {
  for (const re of SECRET_SHAPES) {
    if (re.test(String(value))) throw new ProviderError(`${where}: looks like an inline credential; use credentials.env instead`);
  }
}

function assertPlaceholdersResolved(value, where) {
  if (typeof value === "string" && value.includes("PLACEHOLDER")) {
    throw new ProviderError(`${where}: unresolved PLACEHOLDER value; fill in the template before enabling it`);
  }
}

/** Validate a base URL: https anywhere, http only for a loopback endpoint. */
export function assertEndpoint(url, where) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new ProviderError(`${where}: "${url}" is not a valid URL`);
  }
  const loopback = ["127.0.0.1", "localhost", "::1", "[::1]"].includes(parsed.hostname);
  if (parsed.protocol === "https:") return url;
  if (parsed.protocol === "http:" && loopback) return url;
  throw new ProviderError(`${where}: only https (or http on loopback) endpoints are allowed, got "${url}"`);
}

function isUnauthenticatedLoopback(url) {
  if (typeof url !== "string") return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" && ["127.0.0.1", "localhost", "::1", "[::1]"].includes(parsed.hostname);
  } catch {
    return false;
  }
}

function validateModel(id, model, where) {
  if (!id || id.length > 200) throw new ProviderError(`${where}: model id must be a non-empty string`);
  if (typeof model !== "object" || model === null || Array.isArray(model)) throw new ProviderError(`${where}.${id}: model must be an object`);
  assertKeys(model, MODEL_KEYS, `${where}.${id}`);
  if (typeof model.name !== "string" || !model.name.trim()) throw new ProviderError(`${where}.${id}: name is required`);
  assertNoSecretString(model.name, `${where}.${id}.name`);
  if (model.limit !== undefined) {
    assertKeys(model.limit, LIMIT_KEYS, `${where}.${id}.limit`);
    for (const [k, v] of Object.entries(model.limit)) {
      if (!Number.isInteger(v) || v < 1) throw new ProviderError(`${where}.${id}.limit.${k} must be a positive integer`);
    }
  }
  if (model.capabilities !== undefined) {
    assertKeys(model.capabilities, CAPABILITY_KEYS, `${where}.${id}.capabilities`);
    for (const [k, v] of Object.entries(model.capabilities)) {
      if (typeof v !== "boolean") throw new ProviderError(`${where}.${id}.capabilities.${k} must be a boolean`);
    }
  }
  if (model.role !== undefined && !ROLES.includes(model.role)) {
    throw new ProviderError(`${where}.${id}.role must be one of ${ROLES.join(", ")}`);
  }
  return id;
}

/** Validate one provider definition; returns it unchanged or throws ProviderError. */
export function validateProvider(provider, source = "provider") {
  if (typeof provider !== "object" || provider === null || Array.isArray(provider)) {
    throw new ProviderError(`${source}: provider must be an object`);
  }
  assertKeys(provider, PROVIDER_KEYS, source);
  if (typeof provider.id !== "string" || !ID_RE.test(provider.id)) {
    throw new ProviderError(`${source}: id must match ${ID_RE}`);
  }
  const where = `${source || provider.id}`;
  if (typeof provider.name !== "string" || !provider.name.trim()) throw new ProviderError(`${where}: name is required`);
  assertNoSecretString(provider.name, `${where}.name`);
  assertPlaceholdersResolved(provider.name, `${where}.name`);

  if (provider.baseURL !== undefined) assertEndpoint(provider.baseURL, `${where}.baseURL`);
  assertPlaceholdersResolved(provider.baseURL, `${where}.baseURL`);

  // Credentials are required for remote providers. An unauthenticated provider is permitted
  // only on an HTTP loopback endpoint (for example a local Ollama/llama.cpp server).
  if (provider.credentials === undefined) {
    if (!isUnauthenticatedLoopback(provider.baseURL)) {
      throw new ProviderError(`${where}: credentials.env is required unless baseURL is an unauthenticated loopback HTTP endpoint`);
    }
  } else {
    if (!provider.credentials || typeof provider.credentials !== "object" || Array.isArray(provider.credentials)) {
      throw new ProviderError(`${where}: credentials must be an object with an env property`);
    }
    assertKeys(provider.credentials, ["env"], `${where}.credentials`);
    if (typeof provider.credentials.env !== "string" || !ENV_RE.test(provider.credentials.env)) {
      throw new ProviderError(`${where}: credentials.env must be an environment variable name (A-Z, 0-9, _)`);
    }
    // An all-caps value can satisfy the name pattern (AKIA...), so check the shape as well.
    assertNoSecretString(provider.credentials.env, `${where}.credentials.env`);
  }

  if (provider.protocol !== undefined && !PROTOCOLS.includes(provider.protocol)) {
    throw new ProviderError(`${where}: protocol must be one of ${PROTOCOLS.join(", ")}`);
  }
  if (provider.builtin !== undefined && typeof provider.builtin !== "boolean") {
    throw new ProviderError(`${where}: builtin must be a boolean`);
  }
  // A provider is either shipped by the runtime or fully described here.
  if (!provider.builtin && (!provider.package || !provider.protocol || !provider.baseURL)) {
    throw new ProviderError(`${where}: a non-builtin provider needs package, protocol and baseURL (🧩 missing ${[
      !provider.package && "package", !provider.protocol && "protocol", !provider.baseURL && "baseURL",
    ].filter(Boolean).join(", ")})`);
  }
  if (provider.package !== undefined && (typeof provider.package !== "string" || provider.package.includes("PLACEHOLDER"))) {
    throw new ProviderError(`${where}: package must be a real package specifier`);
  }

  if (provider.headers !== undefined) {
    if (typeof provider.headers !== "object" || provider.headers === null) throw new ProviderError(`${where}: headers must be an object`);
    for (const [k, v] of Object.entries(provider.headers)) {
      if (typeof v !== "string") throw new ProviderError(`${where}.headers.${k} must be a string`);
      assertNoSecretString(v, `${where}.headers.${k}`);
      assertPlaceholdersResolved(v, `${where}.headers.${k}`);
    }
  }

  if (provider.models !== undefined) {
    if (typeof provider.models !== "object" || provider.models === null || Array.isArray(provider.models)) {
      throw new ProviderError(`${where}: models must be an object map`);
    }
    for (const [id, model] of Object.entries(provider.models)) validateModel(id, model, `${where}.models`);
  }
  return provider;
}

/** Validate a set of provider definitions and index them by id. */
export function validateRegistry(providers, { reserved = [] } = {}) {
  if (!Array.isArray(providers)) throw new ProviderError("providers must be an array");
  const byId = new Map();
  for (const provider of providers) {
    validateProvider(provider);
    if (reserved.includes(provider.id)) throw new ProviderError(`provider id "${provider.id}" is reserved`);
    if (byId.has(provider.id)) throw new ProviderError(`duplicate provider id "${provider.id}"`);
    byId.set(provider.id, provider);
  }
  return byId;
}

/**
 * Parse a `provider/model` reference. Model ids may contain `/` and `:` (gateway and :free
 * suffixes), so only the FIRST `/` separates provider from model.
 */
export function parseModelRef(ref) {
  if (typeof ref !== "string" || !ref.trim()) throw new ProviderError("model reference must be a non-empty string");
  const index = ref.indexOf("/");
  if (index <= 0 || index === ref.length - 1) throw new ProviderError(`model reference "${ref}" must look like provider/model`);
  return { provider: ref.slice(0, index), model: ref.slice(index + 1) };
}

export function formatModelRef(provider, model) {
  if (!provider || !model) throw new ProviderError("formatModelRef needs a provider and a model");
  return `${provider}/${model}`;
}

/** Every `provider/model` reference a registry can serve. */
export function listModels(providers) {
  const entries = providers instanceof Map ? [...providers.values()] : providers;
  const out = [];
  for (const provider of entries) {
    for (const [id, model] of Object.entries(provider.models ?? {})) {
      out.push({
        ref: formatModelRef(provider.id, id),
        provider: provider.id,
        model: id,
        name: model.name,
        role: model.role ?? null,
        limit: model.limit ?? null,
        capabilities: model.capabilities ?? null,
      });
    }
  }
  return out;
}

/** Resolve a reference against the registry. Model metadata may legitimately be unknown. */
export function resolveModel(providers, ref) {
  const { provider: providerId, model: modelId } = parseModelRef(ref);
  const map = providers instanceof Map ? providers : validateRegistry(providers);
  const provider = map.get(providerId);
  if (!provider) throw new ProviderError(`unknown provider "${providerId}" (known: ${[...map.keys()].join(", ") || "none"})`);
  const meta = provider.models?.[modelId];
  if (!meta && Object.keys(provider.models ?? {}).length > 0) {
    throw new ProviderError(`unknown model "${modelId}" for provider "${providerId}"`);
  }
  return {
    ref,
    provider: provider.id,
    providerName: provider.name,
    model: modelId,
    name: meta?.name ?? modelId,
    // Empty model map means the provider supplies its own catalogue (builtin providers).
    catalogue: Object.keys(provider.models ?? {}).length === 0 ? "provider" : "registry",
    limit: meta?.limit ?? null,
    capabilities: meta?.capabilities ?? null,
  };
}

/**
 * Compile providers into the `providers` block of a runtime config.
 * Only fields the runtime schema is known to accept are emitted: name, package, env, settings
 * (baseURL + apiKey reference) and models (name + limit). MORPHEUS-only metadata (protocol,
 * capabilities, role, provenance) stays in the registry.
 */
export function toRuntimeProviders(providers, { include = null } = {}) {
  const entries = providers instanceof Map ? [...providers.values()] : providers;
  const out = {};
  for (const provider of entries) {
    if (include && !include.includes(provider.id)) continue;
    const settings = {};
    if (provider.baseURL) settings.baseURL = provider.baseURL;
    if (provider.credentials?.env) settings.apiKey = `{env:${provider.credentials.env}}`;
    const models = {};
    for (const [id, model] of Object.entries(provider.models ?? {})) {
      models[id] = { name: model.name, ...(model.limit ? { limit: { ...model.limit } } : {}) };
    }
    out[provider.id] = {
      name: provider.name,
      ...(provider.package ? { package: provider.package } : {}),
      ...(provider.credentials?.env ? { env: [provider.credentials.env] } : {}),
      settings,
      ...(provider.headers ? { headers: { ...provider.headers } } : {}),
      ...(Object.keys(models).length ? { models } : {}),
    };
  }
  return out;
}

/** A safe summary for reports and CLI output: names and references, never values. */
export function summarizeProviders(providers) {
  const entries = providers instanceof Map ? [...providers.values()] : providers;
  return entries.map((provider) => ({
    id: provider.id,
    name: provider.name,
    builtin: Boolean(provider.builtin),
    endpoint: provider.baseURL ?? (provider.builtin ? "(runtime default)" : "(none)"),
    credential: provider.credentials?.env ? `env:${provider.credentials.env}` : "(none; loopback only)",
    models: Object.keys(provider.models ?? {}).length,
  }));
}
