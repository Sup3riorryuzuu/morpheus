// OpenCode plugin declarations — opt-in at the mechanism level (the `plugins` key is emitted only
// when a declaration exists). The shipped config/platform.jsonc declares the durable opencode-mem
// install, so the default build includes it.
//
// `plugins` is a top-level OpenCode config field, checked against the upstream schema source on
// 2026-11-30:
//   packages/schema/src/config.ts         plugins: ConfigPlugin.Plugins (optional)
//   packages/schema/src/config/plugin.ts  Plugin  = string | { package: string, options?: object }
//                                         Plugins = Plugin[]
//
// Nothing in the runtime reads this list. `morpheus run` drives the pipeline directly, so a
// plugin declaration only reaches the OpenCode host that loads the generated config. That is why
// the build does not blindly copy platform.plugins — each entry is validated here, and the key is
// emitted only when a declaration exists (in config/platform.jsonc or passed per build via --plugin).
export const PLUGIN_KEY = "plugins";

// npm package spec: name, @scope/name, each optionally pinned with @version.
const NPM_SPEC_RE = /^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*(@[a-z0-9][a-z0-9._-]*)?$/i;
const ABSOLUTE_PATH_RE = /^([A-Za-z]:[\\/]|\/)/;

function assertPackage(spec, where) {
  if (typeof spec !== "string" || !spec.trim()) throw new Error(`${where}: expected a non-empty package specification`);
  const value = spec.trim();
  if (/\s/.test(value)) throw new Error(`${where}: "${value}" contains whitespace`);
  if (value.includes("..")) throw new Error(`${where}: "${value}" must not contain ".."`);
  // A local checkout is a documented way to run a plugin under development.
  if (ABSOLUTE_PATH_RE.test(value)) return value;
  // The durable install is declared under the MORPHEUS home via a build-time template, so the
  // source stays portable while the emitted value is the current machine's absolute package dir.
  if (value.startsWith("{morpheusHome}/")) {
    const subpath = value.slice("{morpheusHome}/".length);
    if (!subpath) throw new Error(`${where}: "{morpheusHome}/plugins/..." needs a plugin directory subpath`);
    return value;
  }
  if (!NPM_SPEC_RE.test(value)) {
    throw new Error(`${where}: "${value}" is not an npm package spec (name, @scope/name, optionally @version)`);
  }
  return value;
}

/**
 * Validate OpenCode plugin declarations against the schema's entry shape.
 * @param {Array<string|{package: string, options?: object}>} list
 * @returns {Array<string|{package: string, options: object}>} the same entries, trimmed and checked
 */
export function validatePlugins(list) {
  if (!Array.isArray(list)) throw new Error(`${PLUGIN_KEY}: expected an array of plugin declarations`);
  return list.map((entry, index) => {
    const where = `${PLUGIN_KEY}[${index}]`;
    if (typeof entry === "string") return assertPackage(entry, where);
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new Error(`${where}: expected a package string or { package, options }`);
    }
    for (const key of Object.keys(entry)) {
      if (!["package", "options"].includes(key)) throw new Error(`${where}: unknown key "${key}"`);
    }
    const spec = assertPackage(entry.package, `${where}.package`);
    if (entry.options === undefined) return { package: spec };
    if (typeof entry.options !== "object" || entry.options === null || Array.isArray(entry.options)) {
      throw new Error(`${where}.options: expected an object`);
    }
    // Validation checks the declaration; it does not reshape it into the other union member.
    return { package: spec, options: entry.options };
  });
}

/**
 * Expand {morpheusHome} in plugin declarations to the current MORPHEUS home, so the source can be
 * portable while the emitted value is an absolute package directory on this machine.
 * @param {Array<string|{package:string,options?:object}>} list
 * @param {string} home
 * @returns {Array<string|{package:string,options?:object}>}
 */
export function expandPluginList(list, home) {
  const normalizedHome = home.replaceAll("\\", "/");
  return list.map((entry) => {
    if (typeof entry === "string") {
      return entry.startsWith("{morpheusHome}/") ? entry.replaceAll("{morpheusHome}", normalizedHome) : entry;
    }
    if (typeof entry === "object" && entry && !Array.isArray(entry) && "package" in entry) {
      const pkg = entry.package;
      if (typeof pkg === "string" && pkg.startsWith("{morpheusHome}/")) {
        return { ...entry, package: pkg.replaceAll("{morpheusHome}", normalizedHome) };
      }
    }
    return entry;
  });
}
