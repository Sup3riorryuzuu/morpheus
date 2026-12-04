// MORPHEUS Skills Engine.
//
// MORPHEUS previously relied entirely on the runtime's own skill loader: a SKILL.md under
// skills/ either worked or silently did not, with no metadata, no provenance, no risk report and
// no way to match a task to a skill. This module adds the missing layer, on top of the same
// on-disk format the runtime reads, so nothing has to be rewritten:
//
//   discover  - find every <root>/skills/<name>/SKILL.md
//   read      - parse frontmatter (name, description, license, ...) and validate it
//   classify  - provenance (builtin | imported | user), risk, dependencies, scripts
//   match     - rank skills against a task description so selection is automatic
//   load      - return the instruction body an agent receives
//   track     - per-skill usage counters, stored outside the repository
//
// Provenance comes from skills/manifest.json for built-in and imported skills; anything else is a
// user-created skill. Pure logic plus local file reads: nothing here executes a skill script.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { basename, extname, join, relative } from "node:path";

export class SkillError extends Error {
  constructor(message) {
    super(message);
    this.name = "SkillError";
  }
}

export const ORIGINS = ["builtin", "imported", "user"];
export const RISKS = ["low", "medium", "high"];

const NAME_RE = /^[a-z][a-z0-9-]*$/;
const FRONTMATTER_KEYS = ["name", "description", "license", "version", "author", "allowed-tools", "metadata", "compatibility"];
const SCANNABLE = new Set([".md", ".txt", ".py", ".js", ".mjs", ".sh", ".json", ".yml", ".yaml", ".html"]);
const MAX_SCAN_BYTES = 512 * 1024;

const SECRET_SHAPES = [
  /sk-[A-Za-z0-9_-]{16,}/,
  /sk-or-v1-[A-Za-z0-9]{16,}/,
  /AKIA[0-9A-Z]{16}/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
];

// Signs that a skill's scripts reach outside the process sandbox of "read a file and edit it".
const SPAWN_PATTERNS = [/\bsubprocess\b/, /\bos\.system\b/, /\bshell\s*=\s*True\b/, /\bshutil\.which\(/,
  // Libraries that shell out to an external binary (LibreOffice, poppler) on our behalf.
  /\bpdf2image\b/, /\bsoffice\b/, /\bpdftoppm\b/];
const NETWORK_PATTERNS = [/\bplaywright\b/i, /\bwebbrowser\b/, /\burllib\.request\b/, /\bhttp\.client\b/, /\banthropic\b/, /\brequests\.(get|post)\b/];

function endsWithUnescapedQuote(value) {
  let backslashes = 0;
  for (let i = value.length - 1; i >= 0 && value[i] === "\\"; i--) backslashes += 1;
  return value.endsWith('"') && backslashes % 2 === 0;
}

function unescapeQuoted(value) {
  let out = "";
  for (let i = 0; i < value.length; i++) {
    if (value[i] === "\\" && (value[i + 1] === '"' || value[i + 1] === "\\")) {
      out += value[i + 1];
      i += 1;
      continue;
    }
    out += value[i];
  }
  return out;
}

/**
 * Parse a SKILL.md frontmatter block and body.
 * Supports plain scalars and double-quoted scalars (including escaped quotes and values that wrap
 * onto following lines). Unknown keys are rejected so a typo cannot silently disable a skill.
 */
export function parseFrontmatter(text, source = "SKILL.md") {
  const match = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*\r?\n?([\s\S]*)$/.exec(text);
  if (!match) throw new SkillError(`${source}: missing frontmatter block`);
  const lines = match[1].split(/\r?\n/);
  const meta = {};
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim() || line.trim().startsWith("#")) continue;
    const idx = line.indexOf(":");
    if (idx < 1) throw new SkillError(`${source}: bad frontmatter line "${line}"`);
    const key = line.slice(0, idx).trim();
    if (!FRONTMATTER_KEYS.includes(key)) throw new SkillError(`${source}: unknown frontmatter key "${key}"`);
    if (key in meta) throw new SkillError(`${source}: duplicate frontmatter key "${key}"`);
    let raw = line.slice(idx + 1).trim();
    if (raw.startsWith('"')) {
      raw = raw.slice(1);
      let guard = 0;
      while (!endsWithUnescapedQuote(raw)) {
        if (++i >= lines.length) throw new SkillError(`${source}: unterminated quoted value for "${key}"`);
        if (++guard > 40) throw new SkillError(`${source}: quoted value for "${key}" is unreasonably long`);
        raw += " " + lines[i].trim();
      }
      meta[key] = unescapeQuoted(raw.slice(0, -1));
    } else {
      meta[key] = raw;
    }
  }
  // Continuation lines consumed above must not be re-read as keys.
  return { meta, body: match[2].trim() };
}

/**
 * Supporting resources a SKILL.md points at: `scripts/foo.py`, `references/api.md`,
 * `REFERENCE.md`. Deliberately conservative, because a document mentions many things that are
 * not files of its own: MIME types (`image/png`), npm packages (`@scope/pkg`), XML members of an
 * archive (`word/document.xml`) and example output names are not broken references.
 */
export function extractReferences(text) {
  const out = new Set();
  const add = (raw) => {
    const token = String(raw).split("#")[0].trim().replace(/^\.\//, "");
    if (!token) return;
    out.add(token);
  };
  // Markdown links are explicit, so anchors are stripped but the path is kept.
  for (const match of String(text).matchAll(/\[([^\]]*)\]\(([^)\s]+)\)/g)) add(match[2]);
  // Inline code and fenced code: only tokens that name a supporting file or directory.
  for (const match of String(text).matchAll(/`([^`\s]+)`/g)) {
    const token = match[1];
    if (token.includes("/") || /^[A-Z][A-Z0-9_-]*\.(md|txt)$/.test(token)) add(token);
  }
  return [...out].filter((ref) =>
    !/^[a-z][a-z0-9+.-]*:/i.test(ref) && // url or scheme
    !ref.startsWith("@") && !ref.startsWith("/") && !ref.startsWith("~") && !ref.startsWith("$") &&
    !ref.startsWith("{") && !ref.startsWith("#") && !ref.startsWith("./") &&
    !ref.includes(";") && !ref.includes("\\") && !/[<>*?]/.test(ref) &&
    // MIME types (image/png) are not files of the skill.
    !/^[a-z0-9.+-]+\/[a-z0-9]+$/i.test(ref) &&
    !/^\d+(\.\d+)?$/.test(ref),
  );
}

/**
 * Check a skill's declared resources on disk without reading them.
 * Only references whose first segment actually exists in the skill are probed, so illustrative
 * paths (`word/document.xml`) and generated output names stay out of the report.
 */
export function checkReferences(dir, instructions) {
  const references = extractReferences(instructions);
  const missing = [];
  const escaping = [];
  let present = null;
  try {
    present = new Set(readdirSync(dir));
  } catch {
    present = new Set();
  }
  for (const ref of references) {
    const first = ref.split("/")[0];
    // A traversal is checked even though its first segment is not a real entry.
    const traversal = first === "..";
    // A root-level document reference (REFERENCE.md) or a known subdirectory is checkable.
    if (!traversal && !present.has(first) && ref.includes("/")) continue;
    const resolved = join(dir, ref);
    const rel = relative(dir, resolved).split("\\").join("/");
    if (rel.startsWith("..")) {
      escaping.push(ref);
      continue;
    }
    if (!existsSync(resolved)) missing.push(ref);
  }
  return { references, missing, escaping };
}

function walk(dir, root = dir, acc = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walk(full, root, acc);
    else if (entry.isFile()) acc.push({ path: full, rel: relative(root, full).split("\\").join("/"), size: statSync(full).size });
  }
  return acc;
}

/** Risk for a skill given its scripts and what they appear to do. Evidence-based, not guessed. */
export function classifyRisk({ scripts, spawnsProcesses, network }) {
  if (scripts === 0) return "low";
  if (spawnsProcesses || network) return "high";
  return "medium";
}

/** Inspect a skill directory. Throws SkillError for structural or safety problems. */
export function loadSkill(dir, { origin = "user", manifest = null } = {}) {
  const dirName = basename(dir);
  const skillFile = join(dir, "SKILL.md");
  if (!existsSync(skillFile)) throw new SkillError(`${dirName}: no SKILL.md`);
  const text = readFileSync(skillFile, "utf8");
  const { meta, body } = parseFrontmatter(text, `${dirName}/SKILL.md`);

  if (!meta.name) throw new SkillError(`${dirName}: frontmatter is missing "name"`);
  if (!NAME_RE.test(meta.name)) throw new SkillError(`${dirName}: name "${meta.name}" must match ${NAME_RE}`);
  if (meta.name !== dirName) throw new SkillError(`${dirName}: frontmatter name "${meta.name}" must equal the directory name`);
  if (!meta.description) throw new SkillError(`${dirName}: frontmatter is missing "description"`);
  if (meta.description.length < 20) throw new SkillError(`${dirName}: description is too short to be matched (${meta.description.length} chars)`);
  if (meta.description.length > 1200) throw new SkillError(`${dirName}: description is too long (${meta.description.length} chars, max 1200)`);
  if (!body) throw new SkillError(`${dirName}: instruction body is empty`);
  if (!ORIGINS.includes(origin)) throw new SkillError(`${dirName}: invalid origin "${origin}"`);
  for (const re of SECRET_SHAPES) {
    if (re.test(text)) throw new SkillError(`${dirName}: SKILL.md contains what looks like a credential`);
  }

  const files = walk(dir);
  let scripts = 0;
  let spawnsProcesses = false;
  let network = false;
  const findings = [];
  for (const file of files) {
    const ext = extname(file.path).toLowerCase();
    if (ext === ".py" || ext === ".js" || ext === ".mjs" || ext === ".sh") scripts += 1;
    if (!SCANNABLE.has(ext) || file.size > MAX_SCAN_BYTES) continue;
    const content = readFileSync(file.path, "utf8");
    for (const re of SECRET_SHAPES) {
      if (re.test(content)) throw new SkillError(`${dirName}/${file.rel}: contains what looks like a credential`);
    }
    if (SPAWN_PATTERNS.some((re) => re.test(content))) {
      spawnsProcesses = true;
      if (!findings.includes("spawns-processes")) findings.push("spawns-processes");
    }
    if (NETWORK_PATTERNS.some((re) => re.test(content))) {
      network = true;
      if (!findings.includes("network-access")) findings.push("network-access");
    }
    if (/C:\\\\Users\\\\(?!<|\$|%|user\b|USERNAME)/i.test(content) || /\/home\/(?!<|\$|user\b)/i.test(content)) {
      if (!findings.includes("absolute-home-path")) findings.push("absolute-home-path");
    }
  }

  const { references, missing, escaping } = checkReferences(dir, body);
  if (missing.length && !findings.includes("missing-references")) findings.push("missing-references");
  if (escaping.length && !findings.includes("escaping-reference")) findings.push("escaping-reference");

  const licenseFile = files.find((f) => /^LICENSE(\.txt|\.md)?$/i.test(f.rel));
  if (origin === "imported" && !licenseFile) {
    throw new SkillError(`${dirName}: imported skills must keep their license file`);
  }

  return {
    name: meta.name,
    description: meta.description,
    // The manifest records the SPDX identifier established at migration time; the SKILL.md
    // `license:` field usually just points at the license file, so it is the fallback.
    license: manifest?.license ?? meta.license ?? (origin === "builtin" ? "MIT" : "NOASSERTION"),
    origin,
    instructions: body,
    dir,
    fileCount: files.length,
    sizeBytes: files.reduce((sum, f) => sum + f.size, 0),
    scripts,
    hasLicenseFile: Boolean(licenseFile),
    risk: classifyRisk({ scripts, spawnsProcesses, network }),
    spawnsProcesses,
    network,
    findings,
    references,
    missingReferences: missing,
    escapingReferences: escaping,
    dependencies: manifest?.dependencies ?? [],
    executables: manifest?.executables ?? [],
    runtimes: manifest?.runtimes ?? [],
    requiresApproval: spawnsProcesses || network || scripts > 0,
    source: manifest?.source ?? (origin === "builtin" ? "morpheus" : null),
  };
}

function assertManifest(manifest, source) {
  if (manifest === null || manifest === undefined) return { version: 1, skills: {} };
  if (typeof manifest !== "object" || Array.isArray(manifest)) throw new SkillError(`${source}: manifest must be an object`);
  for (const key of Object.keys(manifest)) {
    if (!["version", "skills"].includes(key)) throw new SkillError(`${source}: unknown key "${key}"`);
  }
  if (manifest.version !== 1) throw new SkillError(`${source}: unsupported manifest version ${manifest.version}`);
  if (!manifest.skills || typeof manifest.skills !== "object") throw new SkillError(`${source}: "skills" must be an object`);
  for (const [name, entry] of Object.entries(manifest.skills)) {
    if (!NAME_RE.test(name)) throw new SkillError(`${source}: invalid skill name "${name}"`);
    for (const key of Object.keys(entry)) {
      if (!["origin", "source", "license", "dependencies", "executables", "runtimes", "note"].includes(key)) {
        throw new SkillError(`${source}: ${name}: unknown key "${key}"`);
      }
    }
    if (!ORIGINS.includes(entry.origin)) throw new SkillError(`${source}: ${name}: invalid origin "${entry.origin}"`);
  }
  return manifest;
}

/**
 * Discover every skill under a root directory.
 * @returns {{skills: object[], byName: Map<string, object>}}
 */
export function discoverSkills(rootDir, { manifest = null, manifestSource = "skills/manifest.json" } = {}) {
  const parsed = assertManifest(manifest, manifestSource);
  if (!existsSync(rootDir)) throw new SkillError(`${rootDir}: no such directory`);
  const entries = readdirSync(rootDir, { withFileTypes: true }).filter((e) => e.isDirectory());
  const skills = [];
  const byName = new Map();
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const dir = join(rootDir, entry.name);
    if (!existsSync(join(dir, "SKILL.md"))) continue; // not a skill directory
    const declared = parsed.skills[entry.name];
    const skill = loadSkill(dir, { origin: declared?.origin ?? "user", manifest: declared ?? null });
    if (byName.has(skill.name)) throw new SkillError(`duplicate skill name "${skill.name}"`);
    byName.set(skill.name, skill);
    skills.push(skill);
  }
  return { skills, byName };
}

const STOPWORDS = new Set(["the", "and", "for", "with", "from", "that", "this", "into", "over", "your", "you", "use", "using", "when", "any", "all", "not", "are", "was", "have", "has", "its", "our", "their", "them", "they", "will", "can", "should", "want", "wants", "make", "made", "get", "let", "one", "per", "via", "also", "but", "out", "about", "how"]);

function tokens(text) {
  return String(text)
    .toLowerCase()
    .split(/[^a-z0-9.+#-]+/)
    .map((t) => t.replace(/^[.#-]+|[.#-]+$/g, ""))
    .filter((t) => t.length >= 3 && !STOPWORDS.has(t));
}

/**
 * Rank skills for a task. Skill names weigh more than descriptions, because a name hit
 * ("pdf", "xlsx") is a stronger signal than a mention. Returns [] when nothing matches; callers
 * must not invent a match.
 */
export function matchSkills(task, skills, { limit = 3 } = {}) {
  if (typeof task !== "string" || !task.trim()) throw new SkillError("task must be a non-empty string");
  if (!Array.isArray(skills)) throw new SkillError("skills must be an array");
  const sought = tokens(task);
  if (sought.length === 0) return [];
  const results = [];
  for (const skill of skills) {
    const nameTokens = new Set([...tokens(skill.name.replaceAll("-", " ")), ...skill.name.split("-")]);
    const descTokens = new Set(tokens(skill.description));
    let score = 0;
    const hits = [];
    for (const token of new Set(sought)) {
      if (nameTokens.has(token)) {
        score += 3;
        hits.push(token);
      } else if (descTokens.has(token)) {
        score += 1;
        hits.push(token);
      }
    }
    if (score > 0) results.push({ name: skill.name, score, hits, origin: skill.origin, risk: skill.risk });
  }
  return results.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name)).slice(0, limit);
}

/** Full skill objects for a task, in ranked order. */
export function selectSkills(task, skills, options = {}) {
  const ranked = matchSkills(task, skills, options);
  const byName = new Map(skills.map((s) => [s.name, s]));
  return ranked.map((r) => ({ ...byName.get(r.name), match: r }));
}

function usagePath(home) {
  return join(home, "skills", "usage.json");
}

/** Usage counters: { version: 1, skills: { name: { count, lastUsedAt } } }. No task text stored. */
export function readUsage(home) {
  const path = usagePath(home);
  if (!existsSync(path)) return { version: 1, skills: {} };
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    if (!parsed || typeof parsed !== "object" || typeof parsed.skills !== "object") return { version: 1, skills: {} };
    return { version: 1, skills: parsed.skills };
  } catch {
    return { version: 1, skills: {} };
  }
}

/** Record that a skill was loaded. Writes atomically; never stores task content. */
export function recordUsage(home, name, { now = new Date() } = {}) {
  if (!NAME_RE.test(String(name))) throw new SkillError(`invalid skill name "${name}"`);
  const usage = readUsage(home);
  const previous = usage.skills[name] ?? { count: 0, lastUsedAt: null };
  usage.skills[name] = { count: previous.count + 1, lastUsedAt: now.toISOString() };
  const dir = join(home, "skills");
  mkdirSync(dir, { recursive: true });
  const tmp = join(dir, `.usage-${process.pid}.tmp`);
  writeFileSync(tmp, JSON.stringify(usage, null, 2) + "\n");
  renameSync(tmp, usagePath(home));
  return usage.skills[name];
}

/** Skill search paths handed to the runtime: project skills first, then the user's own. */
export function skillPaths({ root, home }) {
  return [join(root, "skills"), join(home, "skills")];
}

/** Report-friendly summary: no instructions, no values. */
export function summarize(skills) {
  return skills.map((skill) => ({
    name: skill.name,
    origin: skill.origin,
    license: skill.license,
    risk: skill.risk,
    scripts: skill.scripts,
    files: skill.fileCount,
    dependencies: skill.dependencies,
    executables: skill.executables,
    references: skill.references?.length ?? 0,
    missingReferences: skill.missingReferences ?? [],
    findings: skill.findings,
  }));
}
