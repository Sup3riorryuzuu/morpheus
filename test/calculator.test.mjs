import { test } from "node:test";
import assert from "node:assert/strict";
import { calculate, CalcError } from "../src/mcp/tools/calculator.mjs";

const close = (a, b, eps = 1e-12) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);

test("arithmetic and precedence", () => {
  assert.equal(calculate("1 + 2 * 3"), 7);
  assert.equal(calculate("(1 + 2) * 3"), 9);
  assert.equal(calculate("10 / 4"), 2.5);
  assert.equal(calculate("10 % 4"), 2);
  assert.equal(calculate("2 ^ 3 ^ 2"), 512); // right associative
  assert.equal(calculate("-2 ^ 2"), -4);
  assert.equal(calculate("2 ^ -1"), 0.5);
  assert.equal(calculate("1.5e3 + .5"), 1500.5);
});

test("functions and constants", () => {
  close(calculate("sqrt(2) ^ 2"), 2, 1e-12);
  close(calculate("sin(pi / 2)"), 1);
  close(calculate("ln(e)"), 1);
  assert.equal(calculate("log10(1000)"), 3);
  assert.equal(calculate("max(1, 5, 3) + min(4, 2)"), 7);
  assert.equal(calculate("fact(5)"), 120);
  close(calculate("tau"), 2 * Math.PI);
});

test("variables", () => {
  assert.equal(calculate("m * c ^ 2", { m: 2, c: 3 }), 18);
  assert.throws(() => calculate("x + 1"), /unknown name "x"/);
  assert.throws(() => calculate("1", { "bad name": 1 }), CalcError);
  assert.throws(() => calculate("1", { sqrt: 1 }), /shadows/);
  assert.throws(() => calculate("1", { x: Infinity }), /finite/);
});

test("errors are explicit, never NaN or Infinity", () => {
  assert.throws(() => calculate("1 / 0"), /division by zero/);
  assert.throws(() => calculate("sqrt(-1)"), /not a finite number/);
  assert.throws(() => calculate("ln(0)"), /not a finite number/);
  assert.throws(() => calculate("(1 + 2"), /expected "\)"/);
  assert.throws(() => calculate("1 +"), /unexpected end/);
  assert.throws(() => calculate("1 2"), /unexpected/);
  assert.throws(() => calculate("foo(1)"), /unknown function/);
  assert.throws(() => calculate("sqrt(1, 2)"), /takes 1 argument/);
  assert.throws(() => calculate(""), CalcError);
  assert.throws(() => calculate(42), CalcError);
});

test("SECURITY: no code execution through the expression", () => {
  for (const evil of ["process.exit()", "constructor", "__proto__", "this", "globalThis", "require('fs')", "(() => 1)()", "1; 2", "`1`", "toString(1)", "hasOwnProperty(1)"]) {
    assert.throws(() => calculate(evil), CalcError, evil);
  }
});

test("limits: length and nesting", () => {
  assert.throws(() => calculate("1+".repeat(600) + "1"), /longer than/);
  assert.throws(() => calculate("(".repeat(200) + "1" + ")".repeat(200)), /nested too deeply/);
  assert.throws(() => calculate("-".repeat(200) + "1"), /nested too deeply/);
});
