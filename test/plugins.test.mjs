// Opt-in OpenCode plugins.
//
// The key and entry shape are taken from OpenCode's schema source, not guessed:
//   packages/schema/src/config.ts         plugins: ConfigPlugin.Plugins (optional)
//   packages/schema/src/config/plugin.ts  Plugin = string | { package, options? }; Plugins = Plugin[]
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadAgents, loadContract } from "../src/agents/load.mjs";
import { buildConfig } from "../src/config/build-config.mjs";
import { PLUGIN_KEY, validatePlugins } from "../src/config/plugins.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const policy = JSON.parse(readFileSync(join(root, "policy/permissions.json"), "utf8"));
const agents = loadAgents(join(root, "agents"));
const contract = loadContract(join(root, "agents"));
const build = (extra = {}) =>
  buildConfig({ policy, agents, contract, mcpCommand: ["node", "server.mjs"], skillsPaths: ["/s"], home: "/h", ...extra });

test("the emitted key and entry shape are the ones in OpenCode's schema", () => {
  // The schema's field name, not v1's `plugin`.
  assert.equal(PLUGIN_KEY, "plugins");
  // Both entry forms the schema allows.
  assert.deepEqual(validatePlugins(["opencode-mem@latest"]), ["opencode-mem@latest"]);
  assert.deepEqual(validatePlugins([{ package: "opencode-mem", options: { autoCaptureEnabled: false } }]), [
    { package: "opencode-mem", options: { autoCaptureEnabled: false } },
  ]);
});

test("a declaration that does not fit the schema is refused instead of emitted", () => {
  for (const bad of ["", "   ", "opencode mem", "..", "./local-plugin", "https://example.com/p.js", 42, null]) {
    assert.throws(() => validatePlugins([bad]), /plugin/i, `accepted ${JSON.stringify(bad)}`);
  }
  assert.throws(() => validatePlugins("opencode-mem"), /expected an array/);
  assert.throws(() => validatePlugins([{ package: "x", enabled: true }]), /unknown key/);
  assert.throws(() => validatePlugins([{ package: "x", options: [] }]), /expected an object/);
  assert.throws(() => validatePlugins([{ options: {} }]), /package/);
  // A scalar in platform.jsonc must fail, not be spread into one entry per character.
  assert.throws(() => build({ platform: { plugins: "opencode-mem" } }), /expected an array/);
});

test("the default config carries no plugins key when nothing declares one", () => {
  assert.equal(PLUGIN_KEY in build(), false);
  assert.equal(PLUGIN_KEY in build({ platform: { model: "p/m" } }), false, "a platform without plugins emits none");
  assert.equal(PLUGIN_KEY in build({ plugins: [] }), false, "an empty list emits nothing");
});

test("a declared plugin changes nothing the runtime consumes", () => {
  const base = build();
  const withPlugin = build({ platform: { [PLUGIN_KEY]: ["opencode-mem@latest"] } });
  assert.deepEqual(withPlugin[PLUGIN_KEY], ["opencode-mem@latest"]);
  const { [PLUGIN_KEY]: _plugins, ...rest } = withPlugin;
  assert.deepEqual(rest, base, "agents, permissions, MCP, skills and model are unchanged by a plugin");
});

test("platform and per-build declarations merge, keeping the first occurrence", () => {
  const cfg = build({
    platform: { plugins: ["opencode-mem@latest"] },
    plugins: ["opencode-mem@latest", { package: "other-plugin" }],
  });
  assert.deepEqual(cfg.plugins, ["opencode-mem@latest", { package: "other-plugin" }]);
});
