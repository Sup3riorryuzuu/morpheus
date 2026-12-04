import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryStore, MemoryError, containsSecret } from "../src/mcp/tools/memory.mjs";

const T0 = 1_700_000_000_000;
const fresh = () => new MemoryStore(":memory:");

test("save, list and search with provenance", () => {
  const m = fresh();
  const { id } = m.save({ layer: "user", content: "Prefers concise reports", source: "user", status: "confirmed", tags: ["style"] }, T0);
  const found = m.search({ query: "concise reports" }, T0);
  assert.equal(found.length, 1);
  assert.equal(found[0].id, id);
  assert.equal(found[0].source, "user");
  assert.equal(found[0].status, "confirmed");
  assert.deepEqual(found[0].tags, ["style"]);
  assert.equal(m.list({}, T0).length, 1);
});

test("duplicates are merged, and confirmed is never downgraded", () => {
  const m = fresh();
  const a = m.save({ layer: "user", content: "Uses Arch Linux", source: "user", status: "confirmed" }, T0);
  const b = m.save({ layer: "user", content: "  uses   ARCH linux ", source: "inference", status: "provisional" }, T0 + 5);
  assert.equal(b.deduplicated, true);
  assert.equal(a.id, b.id);
  assert.equal(m.list({}, T0 + 10).length, 1);
  assert.equal(m.list({}, T0 + 10)[0].status, "confirmed");
});

test("project isolation: project memory is invisible without naming the project", () => {
  const m = fresh();
  m.save({ layer: "project", project: "alpha", content: "alpha uses SQLite", source: "user" }, T0);
  m.save({ layer: "project", project: "beta", content: "beta uses Postgres", source: "user" }, T0);
  m.save({ layer: "user", content: "likes SQLite", source: "user" }, T0);
  assert.equal(m.search({ query: "sqlite", project: "alpha" }, T0).length, 2); // alpha project + user layer
  assert.equal(m.search({ query: "postgres", project: "alpha" }, T0).length, 0);
  assert.equal(m.search({ query: "postgres" }, T0).length, 0); // no project named
  assert.equal(m.search({ query: "postgres", project: "beta" }, T0).length, 1);
  assert.equal(m.list({ layer: "project" }, T0).length, 0);
});

test("same text in different projects is stored separately", () => {
  const m = fresh();
  const a = m.save({ layer: "project", project: "a", content: "uses Rust", source: "user" }, T0);
  const b = m.save({ layer: "project", project: "b", content: "uses Rust", source: "user" }, T0);
  assert.notEqual(a.id, b.id);
});

test("temporary layers expire; durable ones do not; sweep removes expired rows", () => {
  const m = fresh();
  m.save({ layer: "working", content: "scratch value", source: "tool" }, T0);
  m.save({ layer: "knowledge", content: "Avogadro constant is 6.022e23 per mol", source: "external", tags: ["chemistry"] }, T0);
  assert.equal(m.list({}, T0 + 1000).length, 2);
  const later = T0 + 2 * 3600 * 1000;
  assert.equal(m.list({}, later).length, 1);
  assert.equal(m.sweep(later), 1);
  assert.equal(m.exportAll().length, 1);
});

test("SECURITY: credentials are refused", () => {
  const m = fresh();
  for (const secret of [
    "my key is sk-abcdefghijklmnopqrstuvwxyz123456",
    "AKIAABCDEFGHIJKLMNOP",
    "api_key = 9f8e7d6c5b4a3921",
    "-----BEGIN PRIVATE KEY-----\nabc",
    "Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123",
    "password: hunter2hunter2",
  ]) {
    assert.ok(containsSecret(secret), secret);
    assert.throws(() => m.save({ layer: "user", content: secret, source: "user" }, T0), /secret/);
  }
  assert.equal(m.exportAll().length, 0);
  assert.ok(!containsSecret("The API design uses tokens of 3 kinds"));
});

test("validation", () => {
  const m = fresh();
  assert.throws(() => m.save({ layer: "bogus", content: "x y", source: "user" }), MemoryError);
  assert.throws(() => m.save({ layer: "user", content: "x y", source: "bogus" }), MemoryError);
  assert.throws(() => m.save({ layer: "project", content: "needs project", source: "user" }), /project name/);
  assert.throws(() => m.save({ layer: "user", project: "p", content: "x y", source: "user" }), /only valid for the project layer/);
  assert.throws(() => m.save({ layer: "user", content: "", source: "user" }), /non-empty/);
  assert.throws(() => m.save({ layer: "user", content: "x".repeat(4001), source: "user" }), /4000/);
  assert.throws(() => m.save({ layer: "user", content: "ok text", source: "user", tags: ["has space"] }), /tags/);
});


test("rejects malformed TTLs, tags, limits, ids and timestamps", () => {
  const m = fresh();
  const base = { layer: "user", content: "bounded memory value", source: "user" };

  for (const ttl_seconds of [-1, NaN, Infinity, 1.5, "60"]) {
    assert.throws(() => m.save({ ...base, ttl_seconds }, T0), /ttl_seconds/);
  }
  assert.throws(() => m.save({ ...base, ttl_seconds: Number.MAX_SAFE_INTEGER }, T0), /too large/);
  assert.throws(() => m.save({ ...base, tags: [""] }, T0), /tags/);
  assert.throws(() => m.save({ ...base, tags: ["same", "same"] }, T0), /tags/);
  assert.throws(() => m.save({ ...base, tags: ["x".repeat(65)] }, T0), /tags/);
  assert.throws(() => m.save({ ...base, tags: Array.from({ length: 33 }, (_, i) => `t${i}`) }, T0), /tags/);
  assert.throws(() => m.save({ ...base, project: "p" }, T0), /only valid for the project layer/);
  assert.throws(() => m.save({ ...base, layer: "project", project: "   " }, T0), /project name/);
  assert.throws(() => m.save(base, NaN), /timestamp/);

  assert.throws(() => m.search({ query: "memory", limit: 0 }), /positive safe integer/);
  assert.throws(() => m.search({ query: "memory", limit: 1.5 }), /positive safe integer/);
  assert.throws(() => m.list({ limit: "10" }), /positive safe integer/);
  assert.throws(() => m.list({}, Infinity), /timestamp/);
  assert.throws(() => m.confirm(0), /positive safe integer/);
  assert.throws(() => m.delete(-1), /positive safe integer/);
});

test("confirm and delete give the user control", () => {
  const m = fresh();
  const { id } = m.save({ layer: "user", content: "provisional fact", source: "inference" }, T0);
  assert.equal(m.exportAll()[0].status, "provisional");
  m.confirm(id);
  assert.equal(m.exportAll()[0].status, "confirmed");
  assert.throws(() => m.confirm(9999), /no memory/);
  assert.deepEqual(m.delete(id), { id, deleted: true });
  assert.deepEqual(m.delete(id), { id, deleted: false });
  assert.equal(m.exportAll().length, 0);
});

test("persists to disk across instances", () => {
  const dir = mkdtempSync(join(tmpdir(), "morpheus-mem-"));
  try {
    const path = join(dir, "nested", "m.db");
    const a = new MemoryStore(path);
    a.save({ layer: "user", content: "durable preference", source: "user" });
    a.close();
    const b = new MemoryStore(path);
    assert.equal(b.search({ query: "durable" }).length, 1);
    b.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
