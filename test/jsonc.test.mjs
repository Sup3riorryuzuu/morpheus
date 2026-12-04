import { test } from "node:test";
import assert from "node:assert/strict";
import { parseJsonc, stripJsonc, JsoncError } from "../src/config/jsonc.mjs";

test("JSONC: strips line and block comments, keeps values", () => {
  const text = `{
    // a comment
    "a": 1, /* inline */
    "b": "x", // trailing
  }`;
  assert.deepEqual(parseJsonc(text), { a: 1, b: "x" });
});

test("JSONC: trailing commas in arrays and nested objects are tolerated", () => {
  assert.deepEqual(parseJsonc('{"a":[1,2,],}'), { a: [1, 2] });
});

test("JSONC: comment markers inside strings are preserved", () => {
  const parsed = parseJsonc('{"url":"https://example.com/a//b","note":"/* not a comment */"}');
  assert.equal(parsed.url, "https://example.com/a//b");
  assert.equal(parsed.note, "/* not a comment */");
});

test("JSONC: escaped quotes do not end the string", () => {
  assert.deepEqual(parseJsonc('{"a":"say \\"hi\\" // still string"}'), { a: 'say "hi" // still string' });
});

test("JSONC: refuses unterminated comment, string and escape", () => {
  assert.throws(() => stripJsonc("{ /* nope"), JsoncError);
  assert.throws(() => stripJsonc('{"a": "nope}'), /unterminated string/);
  assert.throws(() => stripJsonc('{"a": "x\\'), JsoncError);
});

test("JSONC: invalid JSON reports the source name", () => {
  assert.throws(() => parseJsonc("{ nope }", "config/test.jsonc"), /config\/test\.jsonc/);
});
