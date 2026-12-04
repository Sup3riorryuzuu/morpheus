// Layered memory store on SQLite (node:sqlite, experimental in Node 22).
// Layers: working | session | user | project | knowledge.
// Properties from the spec: provenance (source + confirmed/provisional), deduplication,
// project isolation, expiry, user-controlled deletion/export, and secret rejection.
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

export const LAYERS = ["working", "session", "user", "project", "knowledge"];
export const SOURCES = ["user", "tool", "inference", "external"];
export const STATUSES = ["confirmed", "provisional"];

export class MemoryError extends Error {
  constructor(message) {
    super(message);
    this.name = "MemoryError";
  }
}

// Conservative patterns for credentials that must never land in memory.
const SECRET_PATTERNS = [
  /\bsk-[A-Za-z0-9_-]{16,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{30,}/,
  /\bAIza[0-9A-Za-z_-]{30,}/,
  /\bxox[abp]-[A-Za-z0-9-]{10,}/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\b(?:api[_-]?key|secret|token|password|passwd)\s*[:=]\s*\S{8,}/i,
  /\bBearer\s+[A-Za-z0-9._~+/-]{20,}/,
];

export function containsSecret(text) {
  return SECRET_PATTERNS.some((re) => re.test(text));
}

const normalize = (s) => s.trim().replace(/\s+/g, " ").toLowerCase();
const hash = (s) => createHash("sha256").update(normalize(s)).digest("hex");

function assertTimestamp(now) {
  if (typeof now !== "number" || !Number.isFinite(now) || !Number.isSafeInteger(now)) {
    throw new MemoryError("timestamp must be a finite safe integer");
  }
}

function normalizeLimit(limit, maximum, name = "limit") {
  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw new MemoryError(`${name} must be a positive safe integer`);
  }
  return Math.min(limit, maximum);
}

export class MemoryStore {
  constructor(path = ":memory:") {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS memories (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        layer      TEXT NOT NULL,
        project    TEXT NOT NULL DEFAULT '',
        content    TEXT NOT NULL,
        tags       TEXT NOT NULL DEFAULT '',
        source     TEXT NOT NULL,
        status     TEXT NOT NULL,
        hash       TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        expires_at INTEGER,
        UNIQUE (layer, project, hash)
      );
      CREATE INDEX IF NOT EXISTS memories_scope ON memories (layer, project);
    `);
  }

  close() {
    this.db.close();
  }

  save({ layer, project = "", content, tags = [], source, status = "provisional", ttl_seconds }, now = Date.now()) {
    assertTimestamp(now);
    if (!LAYERS.includes(layer)) throw new MemoryError(`layer must be one of ${LAYERS.join(", ")}`);
    if (!SOURCES.includes(source)) throw new MemoryError(`source must be one of ${SOURCES.join(", ")}`);
    if (!STATUSES.includes(status)) throw new MemoryError(`status must be one of ${STATUSES.join(", ")}`);
    if (typeof content !== "string" || content.trim().length === 0) throw new MemoryError("content must be a non-empty string");
    if (content.length > 4000) throw new MemoryError("content longer than 4000 characters; store a summary, not raw transcripts");
    if (containsSecret(content)) throw new MemoryError("content looks like it contains a credential or secret; refusing to store it");

    if (typeof project !== "string") throw new MemoryError("project must be a string");
    project = project.trim();
    if (layer === "project" && !project) throw new MemoryError("project memory requires a project name");
    if (layer !== "project" && project) throw new MemoryError(`project is only valid for the project layer (got layer "${layer}")`);

    if (!Array.isArray(tags) || tags.length > 32 || tags.some((tag) =>
      typeof tag !== "string" || !tag.trim() || tag.length > 64 || /[,\s]/.test(tag)
    ) || new Set(tags).size !== tags.length) {
      throw new MemoryError("tags must be unique, non-empty strings of at most 64 characters without spaces or commas (max 32)");
    }

    // Temporary layers expire by default; durable ones do not. Explicit TTLs must be safe,
    // non-negative seconds so malformed input cannot create immortal or already-expired rows.
    const ttl = ttl_seconds ?? (layer === "working" ? 3600 : layer === "session" ? 86400 : undefined);
    if (ttl !== undefined && (!Number.isSafeInteger(ttl) || ttl < 0)) {
      throw new MemoryError("ttl_seconds must be a non-negative safe integer");
    }
    const expires = ttl === undefined ? null : now + ttl * 1000;
    if (expires !== null && !Number.isSafeInteger(expires)) throw new MemoryError("ttl_seconds is too large");
    const h = hash(content);

    const existing = this.db.prepare("SELECT id, status FROM memories WHERE layer=? AND project=? AND hash=?").get(layer, project, h);
    if (existing) {
      // Update instead of appending a duplicate; never downgrade confirmed -> provisional.
      const newStatus = existing.status === "confirmed" ? "confirmed" : status;
      this.db.prepare("UPDATE memories SET updated_at=?, status=?, source=?, expires_at=?, tags=? WHERE id=?")
        .run(now, newStatus, source, expires, tags.join(","), existing.id);
      return { id: Number(existing.id), deduplicated: true };
    }
    const info = this.db.prepare(
      "INSERT INTO memories (layer, project, content, tags, source, status, hash, created_at, updated_at, expires_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
    ).run(layer, project, content.trim(), tags.join(","), source, status, h, now, now, expires);
    return { id: Number(info.lastInsertRowid), deduplicated: false };
  }

  #rows({ layer, project, now }) {
    assertTimestamp(now);
    if (project !== undefined && typeof project !== "string") throw new MemoryError("project must be a string");
    project = project?.trim() ?? "";
    const clauses = ["(expires_at IS NULL OR expires_at > ?)"];
    const params = [now];
    if (layer) {
      if (!LAYERS.includes(layer)) throw new MemoryError(`layer must be one of ${LAYERS.join(", ")}`);
      clauses.push("layer = ?"); params.push(layer);
    }
    // Project rows are returned only for the named project; global layers remain visible.
    if (project) { clauses.push("(layer != 'project' OR project = ?)"); params.push(project); }
    else clauses.push("layer != 'project'");
    return this.db.prepare(`SELECT * FROM memories WHERE ${clauses.join(" AND ")} ORDER BY updated_at DESC`).all(...params);
  }

  search({ query, layer, project, limit = 10 }, now = Date.now()) {
    if (typeof query !== "string" || !query.trim()) throw new MemoryError("query must be a non-empty string");
    limit = normalizeLimit(limit, 50);
    const words = normalize(query).split(" ").filter((w) => w.length > 1);
    const scored = this.#rows({ layer, project, now })
      .map((r) => {
        const hay = normalize(`${r.content} ${r.tags.replaceAll(",", " ")}`);
        const score = words.reduce((s, w) => s + (hay.includes(w) ? 1 : 0), 0) + (r.status === "confirmed" ? 0.5 : 0);
        return { r, score };
      })
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score || b.r.updated_at - a.r.updated_at)
      .slice(0, limit);
    return scored.map(({ r }) => this.#view(r));
  }

  list({ layer, project, limit = 50 }, now = Date.now()) {
    limit = normalizeLimit(limit, 200);
    return this.#rows({ layer, project, now }).slice(0, limit).map((r) => this.#view(r));
  }

  confirm(id) {
    if (!Number.isSafeInteger(id) || id < 1) throw new MemoryError("memory id must be a positive safe integer");
    const now = Date.now();
    assertTimestamp(now);
    const info = this.db.prepare("UPDATE memories SET status='confirmed', updated_at=? WHERE id=?").run(now, id);
    if (info.changes === 0) throw new MemoryError(`no memory with id ${id}`);
    return { id, status: "confirmed" };
  }

  delete(id) {
    if (!Number.isSafeInteger(id) || id < 1) throw new MemoryError("memory id must be a positive safe integer");
    const info = this.db.prepare("DELETE FROM memories WHERE id=?").run(id);
    return { id, deleted: info.changes > 0 };
  }

  /** Remove expired rows; returns how many were removed. */
  sweep(now = Date.now()) {
    assertTimestamp(now);
    return Number(this.db.prepare("DELETE FROM memories WHERE expires_at IS NOT NULL AND expires_at <= ?").run(now).changes);
  }

  /** Full export for user review (readable, includes provenance). */
  exportAll() {
    return this.db.prepare("SELECT * FROM memories ORDER BY id").all().map((r) => this.#view(r));
  }

  #view(r) {
    return {
      id: Number(r.id), layer: r.layer, project: r.project || null, content: r.content,
      tags: r.tags ? r.tags.split(",") : [], source: r.source, status: r.status,
      created_at: new Date(Number(r.created_at)).toISOString(), updated_at: new Date(Number(r.updated_at)).toISOString(),
      expires_at: r.expires_at === null ? null : new Date(Number(r.expires_at)).toISOString(),
    };
  }
}
