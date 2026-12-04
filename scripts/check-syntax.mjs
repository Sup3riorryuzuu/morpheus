#!/usr/bin/env node
// Cross-platform syntax check for every first-party .mjs file.
import { readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { spawnSync } from "node:child_process";

const root = process.cwd();
const ignored = new Set([".git", "backups", "dist", "node_modules", "vendor"]);
const files = [];
function walk(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!ignored.has(entry.name)) walk(join(dir, entry.name));
    } else if (entry.isFile() && entry.name.endsWith(".mjs")) {
      files.push(join(dir, entry.name));
    }
  }
}
walk(root);
files.sort();
let failures = 0;
for (const file of files) {
  const result = spawnSync(process.execPath, ["--check", file], { encoding: "utf8" });
  if (result.status !== 0) {
    failures++;
    process.stderr.write(`FAIL ${relative(root, file)}\n${result.stderr || result.stdout}`);
  }
}
if (failures) {
  console.error(`\n${files.length - failures}/${files.length} modules passed; ${failures} failed.`);
  process.exit(1);
}
console.log(`${files.length}/${files.length} JavaScript modules passed syntax checks.`);
