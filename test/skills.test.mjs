import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  parseFrontmatter, loadSkill, discoverSkills, classifyRisk, matchSkills, selectSkills,
  recordUsage, readUsage, skillPaths, summarize, SkillError,
} from "../src/skills/registry.mjs";

const fm = (name, description) => `---\nname: ${name}\ndescription: ${description}\n---\n\n# Body\n\nDo the thing.\n`;

function scaffold(skills, extra = {}) {
  const root = mkdtempSync(join(tmpdir(), "morpheus-skills-"));
  for (const [name, files] of Object.entries(skills)) {
    mkdirSync(join(root, name), { recursive: true });
    for (const [path, content] of Object.entries(files)) {
      const full = join(root, name, path);
      mkdirSync(join(full, ".."), { recursive: true });
      writeFileSync(full, content);
    }
  }
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }), extra };
}

test("frontmatter: plain and quoted values, with escaped quotes and wrapping", () => {
  const { meta, body } = parseFrontmatter('---\nname: x\ndescription: "a \\"quoted\\" word that\n wraps onto a second line"\nlicense: MIT\n---\n\nbody here');
  assert.equal(meta.name, "x");
  assert.equal(meta.description, 'a "quoted" word that wraps onto a second line');
  assert.equal(meta.license, "MIT");
  assert.equal(body, "body here");
});

test("frontmatter: unknown keys, duplicates and missing blocks are errors", () => {
  assert.throws(() => parseFrontmatter("no frontmatter"), /missing frontmatter/);
  assert.throws(() => parseFrontmatter("---\nname: x\nlicence: MIT\n---\n"), /unknown frontmatter key "licence"/);
  assert.throws(() => parseFrontmatter("---\nname: x\nname: y\n---\n"), /duplicate/);
  assert.throws(() => parseFrontmatter('---\nname: x\ndescription: "unterminated\n---\n'), /unterminated quoted value/);
  assert.throws(() => parseFrontmatter("---\nno-colon-here\n---\nbody"), /bad frontmatter line/);
});

test("a skill loads with metadata, size, scripts and a risk level", () => {
  const { root, cleanup } = scaffold({
    pdf: {
      "SKILL.md": fm("pdf", "Use whenever a PDF file must be read, merged, split or created."),
      "LICENSE.txt": "Apache License 2.0",
      "scripts/read.py": "import sys\nprint('hi')\n",
    },
  });
  try {
    const skill = loadSkill(join(root, "pdf"), { origin: "imported", manifest: { origin: "imported", license: "Apache-2.0" } });
    assert.equal(skill.name, "pdf");
    assert.equal(skill.origin, "imported");
    assert.equal(skill.license, "Apache-2.0");
    assert.equal(skill.hasLicenseFile, true);
    assert.equal(skill.fileCount, 3);
    assert.equal(skill.scripts, 1);
    assert.equal(skill.risk, "medium");
    assert.equal(skill.requiresApproval, true);
    assert.match(skill.instructions, /Do the thing/);
  } finally {
    cleanup();
  }
});

test("skill validation: name must match the directory, description must be usable", () => {
  const { root, cleanup } = scaffold({ pdf: { "SKILL.md": fm("other", "A sufficiently long description for matching purposes.") } });
  try {
    assert.throws(() => loadSkill(join(root, "pdf")), /must equal the directory name/);
  } finally {
    cleanup();
  }
  const { root: r2, cleanup: c2 } = scaffold({ tiny: { "SKILL.md": fm("tiny", "too short") } });
  try {
    assert.throws(() => loadSkill(join(r2, "tiny")), /too short/);
  } finally {
    c2();
  }
});

test("an imported skill must keep its license file", () => {
  const { root, cleanup } = scaffold({ docx: { "SKILL.md": fm("docx", "Word documents: create, edit and inspect them carefully.") } });
  try {
    assert.throws(() => loadSkill(join(root, "docx"), { origin: "imported" }), /must keep their license file/);
    assert.doesNotThrow(() => loadSkill(join(root, "docx"), { origin: "user" }));
  } finally {
    cleanup();
  }
});

test("SECURITY: a credential inside a skill is refused", () => {
  const { root, cleanup } = scaffold({ bad: { "SKILL.md": fm("bad", "A skill whose script carries a pasted credential."), "scripts/x.py": 'KEY = "sk-abcdefghijklmnopqrstuvwx"\n' } });
  try {
    assert.throws(() => loadSkill(join(root, "bad")), /looks like a credential/);
  } finally {
    cleanup();
  }
});

test("risk classification is evidence-based", () => {
  assert.equal(classifyRisk({ scripts: 0, spawnsProcesses: false, network: false }), "low");
  assert.equal(classifyRisk({ scripts: 2, spawnsProcesses: false, network: false }), "medium");
  assert.equal(classifyRisk({ scripts: 1, spawnsProcesses: true, network: false }), "high");
  assert.equal(classifyRisk({ scripts: 1, spawnsProcesses: false, network: true }), "high");
});

test("process-spawning and network scripts raise findings", () => {
  const { root, cleanup } = scaffold({
    browser: {
      "SKILL.md": fm("browser", "Drives a real browser to test a local web application."),
      "run.py": "import subprocess\nfrom playwright.sync_api import sync_playwright\n",
    },
  });
  try {
    const skill = loadSkill(join(root, "browser"));
    assert.equal(skill.risk, "high");
    assert.ok(skill.findings.includes("spawns-processes"));
    assert.ok(skill.findings.includes("network-access"));
  } finally {
    cleanup();
  }
});

test("discovery skips non-skill directories and enforces unique names", () => {
  const { root, cleanup } = scaffold({
    pdf: { "SKILL.md": fm("pdf", "Use whenever a PDF file must be read, merged or created.") },
    notes: { "README.md": "not a skill" },
    xlsx: { "SKILL.md": fm("xlsx", "Use whenever a spreadsheet is the primary input or output.") },
  });
  try {
    const { skills, byName } = discoverSkills(root, { manifest: { version: 1, skills: {} } });
    assert.deepEqual(skills.map((s) => s.name), ["pdf", "xlsx"]);
    assert.equal(byName.get("pdf").origin, "user", "undeclared skills are user-created");
  } finally {
    cleanup();
  }
});

test("the manifest assigns provenance and rejects bad entries", () => {
  const { root, cleanup } = scaffold({ pdf: { "SKILL.md": fm("pdf", "Use whenever a PDF file must be read, merged or created."), "LICENSE.txt": "x" } });
  try {
    const manifest = { version: 1, skills: { pdf: { origin: "imported", license: "Apache-2.0" } } };
    const { byName } = discoverSkills(root, { manifest });
    assert.equal(byName.get("pdf").origin, "imported");
    assert.equal(byName.get("pdf").license, "Apache-2.0");
    assert.throws(() => discoverSkills(root, { manifest: { version: 2, skills: {} } }), /unsupported manifest version/);
    assert.throws(() => discoverSkills(root, { manifest: { version: 1, skills: { pdf: { origin: "stolen" } } } }), /invalid origin/);
    assert.throws(() => discoverSkills(root, { manifest: { version: 1, skills: { pdf: { origin: "imported", bogus: 1 } } } }), /unknown key "bogus"/);
  } finally {
    cleanup();
  }
});

test("matching ranks a name hit above a description mention and invents nothing", () => {
  const skills = [
    { name: "pdf", description: "Use whenever a PDF file must be read, merged or created.", origin: "imported", risk: "high" },
    { name: "frontend-design", description: "Guidance for distinctive visual design, including document layout.", origin: "imported", risk: "low" },
  ];
  const ranked = matchSkills("merge the pdf files into a document", skills);
  assert.equal(ranked[0].name, "pdf");
  assert.ok(ranked[0].score > (ranked[1]?.score ?? 0));
  assert.deepEqual(matchSkills("deploy the kubernetes cluster", skills), []);
  assert.deepEqual(matchSkills("the a of", skills), [], "stopwords alone match nothing");
  assert.throws(() => matchSkills("", skills), /non-empty string/);
});

test("selectSkills returns full skill objects in ranked order", () => {
  const skills = [{ name: "xlsx", description: "Spreadsheet work: read, edit and chart spreadsheet data.", origin: "imported", risk: "high", instructions: "body" }];
  const [selected] = selectSkills("edit the spreadsheet", skills);
  assert.equal(selected.name, "xlsx");
  assert.equal(selected.instructions, "body");
  assert.ok(selected.match.score > 0);
});

test("usage tracking counts loads and stores no task content", () => {
  const home = mkdtempSync(join(tmpdir(), "morpheus-usage-"));
  try {
    assert.deepEqual(readUsage(home), { version: 1, skills: {} });
    recordUsage(home, "pdf", { now: new Date("2026-01-01T00:00:00Z") });
    const second = recordUsage(home, "pdf", { now: new Date("2026-01-02T00:00:00Z") });
    assert.equal(second.count, 2);
    assert.equal(second.lastUsedAt, "2026-01-02T00:00:00.000Z");
    const usage = readUsage(home);
    assert.equal(usage.skills.pdf.count, 2);
    assert.equal(JSON.stringify(usage).includes("task"), false);
    assert.ok(existsSync(join(home, "skills", "usage.json")));
    assert.throws(() => recordUsage(home, "Bad Name"), /invalid skill name/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("corrupt usage state degrades to empty instead of throwing", () => {
  const home = mkdtempSync(join(tmpdir(), "morpheus-usage-bad-"));
  try {
    mkdirSync(join(home, "skills"), { recursive: true });
    writeFileSync(join(home, "skills", "usage.json"), "{not json");
    assert.deepEqual(readUsage(home), { version: 1, skills: {} });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("skill search paths and summaries", () => {
  const paths = skillPaths({ root: join("/repo"), home: join("/home/u/.config/morpheus") });
  assert.deepEqual(paths, [join("/repo", "skills"), join("/home/u/.config/morpheus", "skills")]);
  const [summary] = summarize([{ name: "pdf", origin: "imported", license: "Apache-2.0", risk: "high", scripts: 1, fileCount: 3, dependencies: [], executables: [], findings: [] }]);
  assert.equal(summary.name, "pdf");
  assert.equal(summary.instructions, undefined, "summaries never include instruction bodies");
  assert.equal(new SkillError("x").name, "SkillError");
});
