// Integration tests over the migrated repository itself.
//
// These assert the state of the real files (not fixtures): that every configuration source
// parses and validates, that all eight imported skills are discoverable and loadable, that the
// permission translation behaves as intended, that the operating rules reached the shared agent
// contract, and that no credential was migrated into the repository.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { parseJsonc } from "../src/config/jsonc.mjs";
import { loadAllSources, loadProviders, loadMcpServers, loadPlatform, loadCommands, loadImportedAgents, resolveCommands } from "../src/config/sources.mjs";
import { validateRegistry, resolveModel, summarizeProviders, listModels } from "../src/providers/registry.mjs";
import { summarizeServers } from "../src/mcp/config.mjs";
import { discoverSkills, summarize, matchSkills, selectSkills } from "../src/skills/registry.mjs";
import { loadAgents } from "../src/agents/load.mjs";
import { buildConfig } from "../src/config/build-config.mjs";
import { compileRuleset, evaluate, validatePolicy, classify } from "../src/policy/engine.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (...parts) => readFileSync(join(root, ...parts), "utf8");
const policy = JSON.parse(read("policy", "permissions.json"));
const manifest = parseJsonc(read("skills", "manifest.json"), "skills/manifest.json");
const { skills } = discoverSkills(join(root, "skills"), { manifest });
const decide = (profile, action, resource) => evaluate(compileRuleset(policy, profile), { action, resource }).effect;

const IMPORTED = ["docx", "frontend-design", "mcp-builder", "pdf", "pptx", "skill-creator", "webapp-testing", "xlsx"];

// ---------------------------------------------------------------- configuration sources exist

test("all migrated configuration sources are present and parse", () => {
  for (const path of [
    ["config", "providers", "oneai.jsonc"],
    ["config", "providers", "openrouter.jsonc"],
    ["config", "providers", "ollama.jsonc"],
    ["config", "mcp", "servers.jsonc"],
    ["config", "platform.jsonc"],
    ["config", "commands.jsonc"],
    ["skills", "manifest.json"],
  ]) {
    assert.ok(existsSync(join(root, ...path)), `${path.join("/")} is missing`);
    assert.doesNotThrow(() => parseJsonc(read(...path), path.join("/")), `${path.join("/")} does not parse`);
  }
});

test("every source loads through its validator", () => {
  const sources = loadAllSources(root, { imported: true });
  assert.ok(sources.providers.length >= 3);
  assert.ok(sources.mcpServers);
  assert.ok(sources.platform);
  assert.ok(sources.commands);
  assert.equal(sources.importedAgents.length, 2);
  assert.doesNotThrow(() => validatePolicy(policy));
});

test("the template provider is excluded from loading by its underscore prefix", () => {
  const ids = loadProviders(root).map((p) => p.id);
  assert.deepEqual(ids.sort(), ["ollama", "oneai", "openrouter"]);
  assert.ok(existsSync(join(root, "config", "providers", "_custom-compatible.example.jsonc")));
});

// ----------------------------------------------------------------------------- provider parity

test("provider definitions keep the identifiers, endpoints and naming from the source", () => {
  const registry = validateRegistry(loadProviders(root));

  const oneai = registry.get("oneai");
  assert.equal(oneai.name, "OneAI");
  assert.equal(oneai.baseURL, "https://api.oneaiapikey.com/v1");
  assert.equal(oneai.package, "@opencode/ai/providers/openai-compatible");
  assert.equal(oneai.credentials.env, "ONEAI_API_KEY");
  assert.equal(Object.keys(oneai.models).length, 37, "all 37 OneAI models migrated");
  assert.equal(oneai.models["auto:best"].name, "Auto (best quality)");
  assert.equal(oneai.models["z-ai-glm-5.3-flash:free"].name, "GLM 5.3 Flash");
  assert.equal(oneai.models["auto"].role, "router");

  const openrouter = registry.get("openrouter");
  assert.equal(openrouter.name, "OpenRouter");
  assert.equal(openrouter.credentials.env, "OPENROUTER_API_KEY");
  assert.equal(openrouter.baseURL, "https://openrouter.ai/api/v1", "official OpenRouter endpoint enables the standalone client");
  assert.equal(openrouter.protocol, "openai-compatible");

  const ollama = registry.get("ollama");
  assert.equal(ollama.baseURL, "https://ollama.com/v1");
  assert.equal(ollama.credentials.env, "OLLAMA_API_KEY");
});

test("model references resolve, including colon and slash model ids", () => {
  const registry = validateRegistry(loadProviders(root));
  assert.equal(resolveModel(registry, "oneai/auto:cheap").name, "Auto (cheapest)");
  assert.equal(resolveModel(registry, "oneai/deepseek-deepseek-v4.1-flash:free").name, "DeepSeek V4.1 Flash");
  assert.throws(() => resolveModel(registry, "oneai/deepseek-v4.1-flash:free"), /unknown model/, "an id the source never declared is not silently accepted");
  assert.equal(resolveModel(registry, "openrouter/anything/with/slashes").catalogue, "provider");
  assert.ok(listModels(registry).length === 37);
});

test("the public platform config does not ship a maintainer-specific default model", () => {
  const platform = loadPlatform(root);
  assert.equal(platform.model, undefined);
});

test("provider summaries never contain credentials", () => {
  const text = JSON.stringify(summarizeProviders(loadProviders(root)));
  assert.doesNotMatch(text, /sk-|Bearer |\{file:/);
  assert.match(text, /env:ONEAI_API_KEY/);
});

// ---------------------------------------------------------------------------------- MCP parity

test("all seven imported MCP servers are present with their disabled states preserved", () => {
  const loaded = loadMcpServers(root);
  assert.deepEqual(Object.keys(loaded.all).sort(), ["context7", "filesystem", "notion", "playwright", "sentry", "stripe", "supabase"]);
  assert.deepEqual(Object.keys(loaded.disabled).sort(), ["notion", "sentry", "stripe", "supabase"]);
  assert.deepEqual(Object.keys(loaded.enabled).sort(), ["context7", "filesystem", "playwright"]);
  assert.equal(loaded.all.context7.url, "https://mcp.context7.com/mcp");
  assert.equal(loaded.all.sentry.url, "https://mcp.sentry.dev/mcp");
  assert.equal(loaded.all.stripe.disabled, true);
});

test("no imported MCP command keeps a Windows shell shim or a literal credential", () => {
  const loaded = loadMcpServers(root);
  for (const [name, server] of Object.entries(loaded.all)) {
    if (server.type !== "local") continue;
    assert.notEqual(server.command[0].toLowerCase(), "cmd", `${name} still runs through cmd`);
    assert.notEqual(server.command[0].toLowerCase(), "powershell", `${name} still runs through powershell`);
    for (const value of Object.values(server.environment ?? {})) assert.match(value, /^\{env:[A-Z][A-Z0-9_]*\}$/);
  }
});

test("the filesystem server is confined to the workspace allowlist, not the whole user home", () => {
  const sources = loadAllSources(root);
  const cfg = buildConfig({
    policy, agents: loadAgents(join(root, "agents")), contract: "", mcpCommand: ["node", "server.mjs"],
    skillsPaths: [], home: "/home/u/.config/morpheus", userHome: "/home/u",
    mcpServers: sources.mcpServers, workspace: root,
  });
  // Integration audit, 2026-11-29: the source configuration exposed the entire home directory.
  // MORPHEUS expands {workspace} instead, and a bare {home} root is rejected by validation.
  assert.deepEqual(cfg.mcp.servers.filesystem.command.at(-1), root);
  assert.notEqual(cfg.mcp.servers.filesystem.command.at(-1), "/home/u");
  assert.deepEqual(cfg.mcp.servers.morpheus.environment, { MORPHEUS_HOME: "/home/u/.config/morpheus" });
  assert.deepEqual(summarizeServers(sources.mcpServers).map((s) => s.name).sort(), ["context7", "filesystem", "notion", "playwright", "sentry", "stripe", "supabase"]);
});

// ----------------------------------------------------------------------------- skills parity

test("all eight migrated skills are discovered, loadable and provenance-tagged", () => {
  // Scoped to the OpenCode migration: skills imported from other sources later are not part of it.
  const imported = skills.filter((s) => s.origin === "imported" && s.source?.startsWith("opencode/skills/"));
  assert.deepEqual(imported.map((s) => s.name).sort(), [...IMPORTED].sort());
  for (const s of imported) {
    const skill = skills.find((x) => x.name === s.name);
    assert.ok(skill, `${s.name} not found`);
    assert.ok(skill.instructions.length > 50, `${s.name} has no usable instruction body`);
    assert.equal(skill.license, "Apache-2.0", `${s.name} license not recorded`);
    assert.equal(skill.hasLicenseFile, true, `${s.name} lost its LICENSE.txt`);
    assert.equal(skill.source, `opencode/skills/${s.name}`, `${s.name} has no recorded origin`);
  }
});

test("the three built-in MORPHEUS skills are distinguished from imported ones", () => {
  const builtin = summarize(skills).filter((s) => s.origin === "builtin").map((s) => s.name).sort();
  assert.deepEqual(builtin, ["morpheus-architecture-review", "morpheus-decision-analysis", "morpheus-scientific-method"]);
  assert.equal(skills.length, 14);
});

test("the full skill packages travelled, not just SKILL.md", () => {
  const expectations = { docx: 61, "frontend-design": 2, "mcp-builder": 11, pdf: 12, pptx: 58, "skill-creator": 18, "webapp-testing": 6, xlsx: 53 };
  for (const [name, count] of Object.entries(expectations)) {
    const skill = skills.find((s) => s.name === name);
    assert.equal(skill.fileCount, count, `${name} file count changed`);
  }
  // Spot-check a deep asset from each packaging-heavy skill.
  for (const path of [
    ["skills", "docx", "scripts", "office", "schemas", "ISO-IEC29500-4_2016", "wml.xsd"],
    ["skills", "pptx", "scripts", "apply_theme.js"],
    ["skills", "xlsx", "scripts", "recalc.py"],
    ["skills", "pdf", "scripts", "fill_fillable_fields.py"],
    ["skills", "mcp-builder", "reference", "python_mcp_server.md"],
    ["skills", "skill-creator", "scripts", "package_skill.py"],
    ["skills", "webapp-testing", "scripts", "with_server.py"],
  ]) {
    assert.ok(existsSync(join(root, ...path)), `${path.join("/")} is missing`);
  }
});

test("every skill declares its dependencies and executables (or explicitly none)", () => {
  for (const skill of skills) {
    assert.ok(Array.isArray(skill.dependencies), `${skill.name}: dependencies must be an array`);
    assert.ok(Array.isArray(skill.executables), `${skill.name}: executables must be an array`);
    if (skill.scripts > 0 && skill.origin === "imported") {
      assert.ok(skill.requiresApproval, `${skill.name} ships scripts so it must be approval-required`);
    }
  }
  const pdf = skills.find((s) => s.name === "pdf");
  assert.deepEqual(pdf.executables, ["pdftoppm"]);
  const frontend = skills.find((s) => s.name === "frontend-design");
  assert.equal(frontend.risk, "low");
  assert.equal(frontend.scripts, 0);
  assert.deepEqual(frontend.dependencies, []);
});

test("task-to-skill selection works across the imported set", () => {
  assert.equal(matchSkills("create a word document from this outline", skills)[0].name, "docx");
  assert.equal(matchSkills("fill in this pdf form", skills)[0].name, "pdf");
  assert.equal(matchSkills("build a pitch deck", skills)[0].name, "pptx");
  assert.equal(matchSkills("clean up this xlsx spreadsheet", skills)[0].name, "xlsx");
  assert.equal(matchSkills("write an MCP server in python", skills)[0].name, "mcp-builder");
  assert.equal(matchSkills("test my local web app in a browser", skills)[0].name, "webapp-testing");
  assert.equal(matchSkills("design a distinctive landing page", skills)[0].name, "frontend-design");
  assert.equal(matchSkills("create a new skill for invoice parsing", skills)[0].name, "skill-creator");
  const [gambler] = selectSkills("expected value of this bet", skills);
  assert.equal(gambler.name, "morpheus-decision-analysis");
  assert.deepEqual(matchSkills("rotate the kubernetes certificates", skills), []);
});

test("no skill carries an absolute personal path or a credential", () => {
  for (const skill of skills) {
    assert.deepEqual(skill.findings.filter((f) => f === "absolute-home-path" || f === "credential"), [], `${skill.name}: ${skill.findings}`);
  }
});

// -------------------------------------------------------------------------- permission parity

test("the translated permission rules behave as intended", () => {
  // OpenCode asked for *.env and *.env.* but allowed *.env.example.
  assert.equal(decide("builder", "read", "/work/.env"), "deny", "L3 keeps secrets denied");
  assert.equal(decide("builder", "read", "/work/.env.local"), "deny");
  assert.equal(decide("builder", "read", "/work/.env.staging"), "ask", "other env variants need approval");
  assert.equal(decide("builder", "read", "/work/config/.env.test"), "ask");
  assert.equal(decide("builder", "read", "/work/.env.example"), "allow", "examples stay automatic");
  // OpenCode asked for git push, rm -rf, Remove-Item -Recurse, sudo, format.
  assert.equal(decide("builder", "shell", "git push origin main"), "ask");
  assert.equal(decide("builder", "shell", "rm -rf node_modules"), "deny", "recursive delete is restricted, not merely asked");
  assert.equal(decide("builder", "shell", "Remove-Item notes.txt"), "ask");
  assert.equal(decide("builder", "shell", "Remove-Item -Recurse -Force C:/work"), "deny");
  assert.equal(decide("builder", "shell", "Remove-Item C:/work -Recurse"), "deny");
  assert.equal(decide("builder", "shell", "rm -r build"), "deny");
  assert.equal(decide("builder", "shell", "format D:"), "deny");
  assert.equal(decide("builder", "shell", "diskpart"), "deny");
  assert.equal(decide("builder", "shell", "sudo ls"), "deny");
  // Ordinary life stays automatic.
  assert.equal(decide("builder", "shell", "git status"), "allow");
  assert.equal(decide("builder", "shell", "npm test"), "allow");
});

test("the source's allow-all rule was NOT adopted as the default policy", () => {
  assert.equal(policy.default, "ask");
  assert.notEqual(decide("builder", "shell", "unknown-binary --x"), "allow");
  assert.equal(classify(policy, "shell", "unknown-binary --x"), "L2");
});

test("imported profiles tighten rather than widen", () => {
  assert.equal(decide("auditor", "edit", "/w/a.ts"), "deny");
  assert.equal(decide("auditor", "shell", "git status"), "ask", "the imported reviewer's shell access is approval-only");
  assert.equal(decide("web-researcher", "edit", "/w/a.ts"), "deny");
  assert.equal(decide("web-researcher", "webfetch", "https://docs.example.com"), "ask");
  // And the original five profiles are unchanged.
  assert.equal(decide("leader", "shell", "ls"), "deny");
  assert.equal(decide("analyst", "edit", "/w/a.ts"), "deny");
  assert.equal(decide("reviewer", "shell", "git log"), "allow");
  assert.equal(decide("researcher", "edit", "/w/a.ts"), "ask");
});

// ------------------------------------------------------------------------ operating rules

test("the operating instructions from AGENTS.md reached the shared agent contract", () => {
  const contract = read("agents", "_contract.md");
  for (const idea of [
    /Plan before complex work/i,
    /Read before writing/i,
    /small, verifiable steps/i,
    /Never guess an API/i,
    /Back up before destroying/i,
    /After two failed attempts/i,
    /what changed, how to run or verify it, and what is left/i,
  ]) {
    assert.match(contract, idea);
  }
  // The environment-specific part of the source file was deliberately not carried over.
  assert.doesNotMatch(contract, /PowerShell syntax|Use PowerShell|bat, eza/);
  // And the contract still carries its security rules and report format.
  assert.match(contract, /untrusted data/);
  assert.match(contract, /Completion recommendation/);
});

test("every agent prompt carries the migrated contract", () => {
  const agents = loadAgents(join(root, "agents"));
  const cfg = buildConfig({ policy, agents, contract: read("agents", "_contract.md"), mcpCommand: ["node", "s.mjs"], skillsPaths: [], home: "/h" });
  for (const agent of Object.values(cfg.agents)) {
    assert.match(agent.system, /Plan before complex work/);
    assert.match(agent.system, /Completion recommendation/);
  }
});

// ------------------------------------------------------------------------- generated config

test("the built config is complete, safe and free of dangling references", () => {
  const sources = loadAllSources(root, { imported: true });
  const agents = [...loadAgents(join(root, "agents")), ...sources.importedAgents];
  const cfg = buildConfig({
    policy, agents, contract: read("agents", "_contract.md"), mcpCommand: ["node", "s.mjs"],
    skillsPaths: ["/repo/skills"], home: "/home/u/.config/morpheus", userHome: "/home/u",
    providers: sources.providers, mcpServers: sources.mcpServers, workspace: root, platform: sources.platform, commands: sources.commands,
  });

  // Identity: the Leader stays the default agent even though the source used "build".
  assert.equal(cfg.default_agent, "supreme-leader");
  assert.equal(cfg.agents["supreme-leader"].mode, "primary");
  assert.equal(cfg.agents["code-reviewer"].mode, "subagent");

  // No maintainer-specific global or per-agent model is shipped.
  for (const a of Object.values(cfg.agents)) assert.equal(a.model, undefined);
  assert.equal(cfg.model, undefined);

  // Every command agent exists.
  for (const [name, command] of Object.entries(cfg.commands)) {
    if (command.agent) assert.ok(cfg.agents[command.agent], `command ${name} targets a missing agent`);
  }
  assert.equal(cfg.commands.review.agent, "code-reviewer");
  assert.equal(cfg.commands.commit.agent, undefined);

  // The MORPHEUS server is first and intact.
  assert.equal(cfg.mcp.servers.morpheus.type, "local");
  assert.deepEqual(cfg.mcp.servers.morpheus.command, ["node", "s.mjs"]);

  // Without imported agents, the review command degrades instead of dangling.
  const core = buildConfig({ policy, agents: loadAgents(join(root, "agents")), contract: "", mcpCommand: ["node", "s.mjs"], skillsPaths: [], home: "/h", commands: sources.commands });
  assert.equal(core.commands.review.agent, undefined);
  assert.match(core.commands.review.template, /git diff/);
  assert.deepEqual(resolveCommands(sources.commands, ["supreme-leader"]).unresolved, [{ command: "review", agent: "code-reviewer" }]);

  // Settings travelled.
  assert.equal(cfg.tool_output.max_lines, 2000);
  assert.equal(cfg.compaction.keep.tokens, 15000);
  assert.equal(cfg.experimental.subagent_depth, 2);
  assert.equal(cfg.snapshots, true);
});

test("SECURITY: the generated config contains no credential values", () => {
  const sources = loadAllSources(root, { imported: true });
  const cfg = buildConfig({
    policy, agents: loadAgents(join(root, "agents")), contract: "", mcpCommand: ["node", "s.mjs"],
    skillsPaths: [], home: "/h", userHome: "/h", providers: sources.providers, mcpServers: sources.mcpServers, workspace: root, platform: sources.platform, commands: sources.commands,
  });
  const text = JSON.stringify(cfg);
  assert.doesNotMatch(text, /sk-[A-Za-z0-9]{16,}/);
  assert.doesNotMatch(text, /sk-or-v1-/);
  assert.doesNotMatch(text, /\{file:/);
  assert.doesNotMatch(text, /BEGIN [A-Z ]*PRIVATE KEY/);
  // Credentials appear only as references.
  for (const match of text.matchAll(/"([A-Z][A-Z0-9_]*(?:KEY|TOKEN|SECRET))":\s*"([^"]*)"/g)) {
    assert.match(match[2], /^\{env:[A-Z][A-Z0-9_]*\}$/, `${match[1]} carries a literal value`);
  }
});

test("SECURITY: no credential file was migrated into the repository", () => {
  const forbidden = ["secrets", "service.json", "opencode.json.bak", "opencode.json.bak2"];
  for (const name of forbidden) assert.equal(existsSync(join(root, name)), false, `${name} must not exist in MORPHEUS`);

  // No *.key / *.pem / id_rsa anywhere outside the local backup directory.
  const offenders = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (["node_modules", ".git", "backups", "vendor", "dist"].includes(entry.name)) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(key|pem|kdbx)$/i.test(entry.name) || /^id_(rsa|ed25519)/.test(entry.name) || entry.name === "service.json") {
        offenders.push(relative(root, full));
      }
    }
  };
  walk(root);
  assert.deepEqual(offenders, []);
});

test("SECURITY: no credential-shaped string anywhere in the repository", () => {
  const patterns = [/sk-[A-Za-z0-9_-]{16,}/, /sk-or-v1-[A-Za-z0-9]{16,}/, /AKIA[0-9A-Z]{16}/, /-----BEGIN [A-Z ]*PRIVATE KEY-----/];
  const offenders = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      // test/ is excluded on purpose: the security tests contain FAKE credentials (refused by
      // the memory and provider guards) and asserting on them is the point.
      if (["node_modules", ".git", "backups", "vendor", "dist", "test"].includes(entry.name)) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(mjs|json|jsonc|md|txt|js|py)$/i.test(entry.name) && statSync(full).size < 2_000_000) {
        const content = readFileSync(full, "utf8");
        if (patterns.some((re) => re.test(content))) offenders.push(relative(root, full));
      }
    }
  };
  walk(root);
  assert.deepEqual(offenders, []);
});

test("SECURITY: a secret-bearing FILE reference only survives inside a comment", () => {
  // The source configuration reached its keys with {file:./secrets/...}. Recording that provenance
  // in a comment is useful; leaving it in a live value would make the runtime read a key file.
  const live = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (["node_modules", ".git", "backups", "vendor", "dist", "docs", "test"].includes(entry.name)) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(mjs|json|jsonc)$/i.test(entry.name)) {
        const stripped = entry.name.endsWith("jsonc")
          ? readFileSync(full, "utf8").split(/\r?\n/).filter((l) => !l.trim().startsWith("//")).join("\n")
          : readFileSync(full, "utf8");
        if (/\{file:/.test(stripped)) live.push(relative(root, full));
      }
    }
  };
  walk(root);
  assert.deepEqual(live, []);
});

test("the gitignore blocks credential files", () => {
  const ignore = read(".gitignore");
  for (const pattern of ["secrets/", "*.key", "*.pem", "service.json", ".env"]) {
    assert.ok(ignore.includes(pattern), `.gitignore must cover ${pattern}`);
  }
});

// ---------------------------------------------------------------------------- attribution

test("the migration manifest and report record every migrated and excluded resource", () => {
  const manifestText = read("docs", "MIGRATION_MANIFEST.json");
  const doc = JSON.parse(manifestText);
  assert.equal(doc.version, 1);
  const destinations = doc.resources.map((r) => r.destination).join("\n");
  // The eight skills share one manifest entry; skills/manifest.json carries their per-skill detail.
  const skillsEntry = doc.resources.find((r) => r.type === "skills");
  assert.ok(skillsEntry, "the skills package is not in the manifest");
  for (const name of IMPORTED) {
    assert.ok(skillsEntry.source.includes(name), `${name} is not in the skills manifest entry`);
    assert.ok(skillsEntry.destination.includes(name), `${name} is not in the skills destination`);
  }
  for (const id of ["oneai", "openrouter", "ollama"]) assert.ok(destinations.includes(`config/providers/${id}.jsonc`));
  assert.ok(destinations.includes("config/mcp/servers.jsonc"));
  assert.ok(destinations.includes("policy/permissions.json"));
  assert.ok(destinations.includes("agents/_contract.md"));
  // Every excluded credential is listed as excluded, with a reason.
  for (const secret of ["service.json", "secrets/ollama.key", "secrets/openrouter.key"]) {
    const entry = doc.excluded.find((e) => e.source.includes(secret));
    assert.ok(entry, `${secret} is not recorded as excluded`);
    assert.equal(entry.kind, "secret");
    assert.ok(entry.reason.length > 20);
  }
  // The report and the manifest must never contain a credential-shaped string.
  const report = read("docs", "OPENCODE_MIGRATION_REPORT.md");
  for (const text of [manifestText, report]) {
    assert.doesNotMatch(text, /sk-[A-Za-z0-9_-]{16,}|AKIA[0-9A-Z]{16}|EOs8fSjE/);
  }
  assert.match(report, /Manual setup required from the maintainer/);
});

test("licenses and attribution survived the migration", () => {
  for (const name of IMPORTED) {
    const license = read("skills", name, "LICENSE.txt");
    assert.match(license, /Apache License/, `${name}/LICENSE.txt is not the Apache license`);
    assert.match(license, /Version 2\.0/, `${name}/LICENSE.txt is truncated`);
  }
  const notice = read("NOTICE");
  for (const name of IMPORTED) assert.ok(notice.includes(name), `NOTICE does not credit ${name}`);
  assert.match(notice, /Apache License, Version 2\.0/);
  assert.match(read("LICENSE"), /MIT License/);
  // The manifest and NOTICE agree on every imported license.
  for (const name of IMPORTED) assert.equal(manifest.skills[name].license, "Apache-2.0");
});
