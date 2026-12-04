// Loads agents/*.md (frontmatter + prompt) into agent definitions.
// The frontmatter parser is intentionally tiny: `key: value` lines only, with optional
// surrounding quotes. Unknown keys are rejected so typos in security-relevant fields
// (profile, mode) cannot be silently ignored.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const ALLOWED_KEYS = ["id", "name", "description", "mode", "steps", "color", "profile", "model"];
const MODES = ["primary", "subagent", "all"];

export function parseAgent(text, source = "agent") {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  if (!match) throw new Error(`${source}: missing frontmatter`);
  const meta = {};
  for (const line of match[1].split(/\r?\n/)) {
    if (!line.trim() || line.trim().startsWith("#")) continue;
    const idx = line.indexOf(":");
    if (idx < 1) throw new Error(`${source}: bad frontmatter line "${line}"`);
    const key = line.slice(0, idx).trim();
    let value = line.slice(idx + 1).trim();
    if (!ALLOWED_KEYS.includes(key)) throw new Error(`${source}: unknown frontmatter key "${key}"`);
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    meta[key] = value;
  }
  for (const key of ["id", "description", "mode", "profile"]) {
    if (!meta[key]) throw new Error(`${source}: missing required field "${key}"`);
  }
  if (!/^[a-z][a-z0-9-]*$/.test(meta.id)) throw new Error(`${source}: invalid id "${meta.id}"`);
  if (!MODES.includes(meta.mode)) throw new Error(`${source}: invalid mode "${meta.mode}"`);
  const steps = meta.steps === undefined ? undefined : Number(meta.steps);
  if (steps !== undefined && (!Number.isInteger(steps) || steps < 1)) throw new Error(`${source}: steps must be a positive integer`);
  if (meta.color !== undefined && !/^#[0-9a-fA-F]{6}$/.test(meta.color)) throw new Error(`${source}: color must be #RRGGBB`);
  return { ...meta, name: meta.name ?? meta.id, steps, prompt: match[2].trim() };
}

/** Load every agents/*.md except files starting with "_" (shared fragments). */
export function loadAgents(dir) {
  const files = readdirSync(dir).filter((f) => f.endsWith(".md") && !f.startsWith("_")).sort();
  const agents = files.map((f) => parseAgent(readFileSync(join(dir, f), "utf8"), f));
  const seen = new Set();
  for (const agent of agents) {
    if (seen.has(agent.id)) throw new Error(`duplicate agent id "${agent.id}"`);
    seen.add(agent.id);
  }
  return agents;
}

export function loadContract(dir) {
  return readFileSync(join(dir, "_contract.md"), "utf8").trim();
}
