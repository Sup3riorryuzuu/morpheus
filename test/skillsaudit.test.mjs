import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseJsonc } from "../src/config/jsonc.mjs";
import { discoverSkills, matchSkills, selectSkills, extractReferences, checkReferences, loadSkill } from "../src/skills/registry.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const manifest = parseJsonc(readFileSync(join(root, "skills", "manifest.json"), "utf8"), "skills/manifest.json");
const { skills, byName } = discoverSkills(join(root, "skills"), { manifest });

const IMPORTED = ["docx", "frontend-design", "mcp-builder", "pdf", "pptx", "skill-creator", "webapp-testing", "xlsx"];

test("all eight imported skills are discovered with their provenance", () => {
  for (const name of IMPORTED) {
    const skill = byName.get(name);
    assert.ok(skill, `${name} was not discovered`);
    assert.equal(skill.origin, "imported");
    assert.equal(skill.license, "Apache-2.0");
    assert.equal(skill.hasLicenseFile, true, `${name} must keep its license`);
    assert.match(skill.source, /^opencode\/skills\//);
  }
  assert.deepEqual(skills.map((s) => s.name).filter((n) => IMPORTED.includes(n)).sort(), [...IMPORTED].sort());
});

test("every imported skill has usable metadata and a non-empty instruction body", () => {
  for (const name of IMPORTED) {
    const skill = byName.get(name);
    assert.ok(skill.description.length >= 20 && skill.description.length <= 1200, `${name}: description length ${skill.description.length}`);
    assert.ok(skill.instructions.trim().length > 200, `${name}: instruction body looks empty`);
    assert.ok(skill.fileCount >= 2, `${name}: expected SKILL.md plus supporting files`);
    assert.ok(Array.isArray(skill.dependencies) && Array.isArray(skill.executables) && Array.isArray(skill.runtimes));
  }
});

test("references resolve to real supporting resources, and none escape the skill", () => {
  for (const name of IMPORTED) {
    const skill = byName.get(name);
    assert.deepEqual(skill.missingReferences, [], `${name}: broken reference(s)`);
    assert.deepEqual(skill.escapingReferences, [], `${name}: reference(s) outside the skill directory`);
  }
});

test("risk is evidence-based and every script-bearing skill requires approval", () => {
  for (const name of IMPORTED) {
    const skill = byName.get(name);
    if (skill.scripts === 0) {
      assert.equal(skill.risk, "low", `${name} has no scripts`);
      assert.equal(skill.requiresApproval, false);
    } else {
      assert.ok(["medium", "high"].includes(skill.risk));
      assert.equal(skill.requiresApproval, true, `${name} runs scripts and must require approval`);
    }
    if (skill.spawnsProcesses || skill.network) assert.equal(skill.risk, "high");
  }
  // The only script-free imported skill is the design guide.
  assert.equal(byName.get("frontend-design").scripts, 0);
  assert.equal(byName.get("frontend-design").risk, "low");
  // Seven of the eight run scripts; the audit report states this.
  assert.equal(IMPORTED.filter((n) => byName.get(n).scripts > 0).length, 7);
});

test("declared dependencies match what the manifests say", () => {
  assert.deepEqual(byName.get("pdf").executables, ["pdftoppm"]);
  assert.ok(byName.get("pdf").dependencies.includes("pypdf"));
  assert.ok(byName.get("xlsx").dependencies.includes("openpyxl"));
  assert.ok(byName.get("webapp-testing").dependencies.includes("playwright"));
  assert.ok(byName.get("mcp-builder").dependencies.includes("mcp"));
  assert.deepEqual(byName.get("frontend-design").dependencies, []);
  assert.ok(byName.get("docx").executables.includes("soffice"));
});

// One realistic request per installed skill; docs/STATUS.md claims exactly this coverage.
const MATCH_CASES = [
  ["merge these pdf files into one document", "pdf"],
  ["create a slide deck for the board meeting", "pptx"],
  ["add a formula to this spreadsheet", "xlsx"],
  ["write a Word document report", "docx"],
  ["create a new skill and evaluate its triggering", "skill-creator"],
  ["test the web app in a browser and capture screenshots", "webapp-testing"],
  ["build an MCP server for an external API", "mcp-builder"],
  ["design a distinctive landing page", "frontend-design"],
  ["apply the DESIGN.md colour palette to this dashboard", "design-md"],
  ["update the napkin runbook with what we learned from this failure", "napkin"],
  ["simplest solution, do not add another dependency", "ponytail"],
  ["review the architecture of this module and propose an implementation plan", "morpheus-architecture-review"],
  ["run a sensitivity analysis on the decision", "morpheus-decision-analysis"],
  ["apply the scientific method and check the units of this result", "morpheus-scientific-method"],
];

test("task matching selects the expected skill for a realistic request", () => {
  for (const [task, expected] of MATCH_CASES) {
    const ranked = matchSkills(task, skills, { limit: 3 });
    assert.equal(ranked[0]?.name, expected, `"${task}" selected ${ranked.map((r) => r.name).join(", ") || "nothing"}`);
  }
});

test("every installed skill has a realistic matching case", () => {
  const covered = new Set(MATCH_CASES.map(([, expected]) => expected));
  const missing = skills.map((s) => s.name).filter((name) => !covered.has(name));
  assert.deepEqual(missing, [], `no matching case for: ${missing.join(", ")}`);
});

test("design-md does not take a from-scratch design brief from frontend-design", () => {
  // Both names contain "design"; the DESIGN.md skill must only win when the file is the subject.
  const ranked = matchSkills("design a distinctive landing page", skills, { limit: 3 });
  assert.equal(ranked[0]?.name, "frontend-design", ranked.map((r) => `${r.name}(${r.score})`).join(", "));
});

test("matching invents nothing for an unrelated task", () => {
  assert.deepEqual(matchSkills("deploy the kubernetes cluster to production", skills), []);
});

test("instruction loading returns the body an agent receives", () => {
  const [selected] = selectSkills("merge these pdf files", skills);
  assert.equal(selected.name, "pdf");
  assert.match(selected.instructions, /PDF/);
  assert.ok(selected.instructions.length > 200);
  assert.equal(selected.match.score > 0, true);
});

// ------------------------------------------------------------------ reference extraction rules

test("reference extraction ignores MIME types, package specs and example outputs", () => {
  const text = [
    "Use `scripts/with_server.py` and read `REFERENCE.md`.",
    "Images are `image/png` or `image/jpeg`.",
    "Install `@modelcontextprotocol/sdk` from npm.",
    "The member `word/document.xml` is inside the zip.",
    "Example output: `report.docx`.",
  ].join("\n");
  const refs = extractReferences(text);
  assert.ok(refs.includes("scripts/with_server.py"));
  assert.ok(refs.includes("REFERENCE.md"));
  for (const noise of ["image/png", "image/jpeg", "@modelcontextprotocol/sdk", "report.docx"]) {
    assert.equal(refs.includes(noise), false, `${noise} is not a supporting resource`);
  }
  // An archive member is tokenized but never reported as missing, because `word/` is not a
  // directory of the skill.
  assert.deepEqual(checkReferences(join(root, "skills", "pdf"), "Member `word/document.xml`.").missing, []);
});

test("a missing supporting resource is reported as a finding, not silently ignored", () => {
  const base = mkdtempSync(join(tmpdir(), "morpheus-refs-"));
  const dir = join(base, "refs");
  mkdirSync(dir);
  try {
    writeFileSync(
      join(dir, "SKILL.md"),
      "---\nname: refs\ndescription: A skill used to test supporting resource resolution.\n---\n\nRead `scripts/present.py`, not `scripts/missing.py`.\n",
    );
    mkdirSync(join(dir, "scripts"));
    writeFileSync(join(dir, "scripts", "present.py"), "print('x')\n");
    const skill = loadSkill(dir, { origin: "user" });
    assert.deepEqual(skill.references.sort(), ["scripts/missing.py", "scripts/present.py"]);
    assert.deepEqual(skill.missingReferences, ["scripts/missing.py"]);
    assert.ok(skill.findings.includes("missing-references"));
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("a reference that climbs out of the skill directory is flagged", () => {
  const { missing, escaping } = checkReferences(join(root, "skills", "pdf"), "Read `../../../etc/passwd` for details.");
  assert.deepEqual(missing, []);
  assert.deepEqual(escaping, ["../../../etc/passwd"]);
});
