#!/usr/bin/env node
// Test fixture: an MCP server that accepts input and never answers, to exercise timeouts.
import { createInterface } from "node:readline";
createInterface({ input: process.stdin, crlfDelay: Infinity }).on("line", () => {
  // deliberately silent
});
setInterval(() => {}, 1000);
