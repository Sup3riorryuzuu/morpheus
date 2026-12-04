#!/usr/bin/env node
// Textual cross-check of the generated config against OpenCode's schema SOURCE.
// Usage: node scripts/check-against-opencode.mjs <path-to-opencode-checkout> [config.jsonc]
//
// This is NOT a schema validation (that needs OpenCode's Effect runtime). It verifies that every
// key MORPHEUS emits appears as a field name in the corresponding OpenCode schema file, which
// catches typos and schema drift when OpenCode is upgraded.
//
// `plugins` is emitted only when a declaration exists. The public default config declares no
// machine-specific plugins; pass `--plugin <spec>` to build-config when checking an optional plugin.
import { readFileSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const oc = process.argv[2];
if (!oc) { console.error("usage: check-against-opencode.mjs <opencode-checkout> [config]"); process.exit(2); }
const configPath = resolve(process.argv[3] ?? join(root, "dist", "opencode.jsonc"));
const config = JSON.parse(readFileSync(configPath, "utf8"));

const fields = (rel) => {
  const text = readFileSync(join(oc, "packages", "schema", "src", rel), "utf8");
  return new Set([...text.matchAll(/^\s+([A-Za-z_$][\w$]*)\s*:/gm)].map((m) => m[1]));
};
const checks = [
  ["top-level", Object.keys(config), fields("config.ts")],
  ["agent", [...new Set(Object.values(config.agents).flatMap(Object.keys))], fields("config/agent.ts")],
  ["permission rule", [...new Set(config.permissions.flatMap(Object.keys))], fields("permission.ts")],
  ["mcp", Object.keys(config.mcp), fields("config/mcp.ts")],
  ["mcp server", Object.keys(config.mcp.servers.morpheus), fields("mcp.ts")],
];
if (config.plugins?.length) {
  // Entry fields are `package` and `options`; a bare string entry is the schema's other union
  // member and has no fields to check.
  const entryKeys = [...new Set(config.plugins.flatMap((entry) => (typeof entry === "string" ? [] : Object.keys(entry))))];
  if (entryKeys.length) checks.push(["plugin entry", entryKeys, fields("config/plugin.ts")]);
}
let bad = 0;
for (const [label, keys, known] of checks) {
  const missing = keys.filter((k) => !known.has(k));
  console.log(`${missing.length ? "FAIL" : "ok  "} ${label}: ${keys.join(", ")}${missing.length ? `  <- not found in schema: ${missing.join(", ")}` : ""}`);
  bad += missing.length;
}
process.exit(bad ? 1 : 0);
