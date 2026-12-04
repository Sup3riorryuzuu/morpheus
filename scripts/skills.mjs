#!/usr/bin/env node
// Skill engine CLI.
//
//   node scripts/skills.mjs list                 every discovered skill with provenance and risk
//   node scripts/skills.mjs validate             structural + safety validation only
//   node scripts/skills.mjs match "<task>"       which skills the engine would select, and why
//   node scripts/skills.mjs stats                which skills have actually been used
//
// Read-only apart from `stats`, which reads usage counters written by the runtime via
// recordUsage. Nothing here executes a skill script.
import { readFileSync } from "node:fs";
import { dirname, resolve, join } from "node:path";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";
import { parseJsonc } from "../src/config/jsonc.mjs";
import { discoverSkills, summarize, matchSkills, readUsage } from "../src/skills/registry.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const home = resolve(process.env.MORPHEUS_HOME ?? join(homedir(), ".config", "morpheus"));
const [command, ...rest] = process.argv.slice(2);

const load = () => {
  const manifest = parseJsonc(readFileSync(join(root, "skills", "manifest.json"), "utf8"), "skills/manifest.json");
  return discoverSkills(join(root, "skills"), { manifest });
};

switch (command) {
  case "list": {
    const { skills } = load();
    for (const s of summarize(skills)) {
      console.log(`${s.name}\n  origin=${s.origin} risk=${s.risk} license=${s.license} scripts=${s.scripts} files=${s.files}`);
      if (s.dependencies.length) console.log(`  dependencies: ${s.dependencies.join(", ")}`);
      if (s.executables.length) console.log(`  executables:  ${s.executables.join(", ")}`);
      if (s.findings.length) console.log(`  findings:     ${s.findings.join(", ")}`);
    }
    console.log(`\n${skills.length} skill(s).`);
    break;
  }
  case "validate": {
    const { skills } = load();
    const highRisk = skills.filter((s) => s.risk === "high");
    console.log(`ok: ${skills.length} skill(s) validated, ${highRisk.length} high-risk (approval-required)`);
    for (const s of highRisk) console.log(`  high-risk: ${s.name} (${s.findings.join(", ") || "scripts"})`);
    break;
  }
  case "match": {
    const task = rest.join(" ").trim();
    if (!task) {
      console.error('usage: node scripts/skills.mjs match "<task description>"');
      process.exit(2);
    }
    const { skills } = load();
    const ranked = matchSkills(task, skills, { limit: 5 });
    if (ranked.length === 0) {
      console.log("no skill matched; the task needs no skill");
      break;
    }
    for (const r of ranked) console.log(`${r.name}  score=${r.score}  matched: ${r.hits.join(", ")}`);
    break;
  }
  case "stats": {
    const { skills } = load();
    const usage = readUsage(home);
    const used = Object.entries(usage.skills).sort((a, b) => b[1].count - a[1].count);
    if (used.length === 0) {
      console.log(`no usage recorded yet (store: ${join(home, "skills", "usage.json")})`);
      break;
    }
    for (const [name, stat] of used) console.log(`${name}  count=${stat.count}  last=${stat.lastUsedAt}`);
    const known = new Set(skills.map((s) => s.name));
    for (const [name] of used) if (!known.has(name)) console.log(`${name}  (no longer installed)`);
    break;
  }
  default:
    console.error("usage: node scripts/skills.mjs <list|validate|match|stats>");
    process.exit(2);
}
