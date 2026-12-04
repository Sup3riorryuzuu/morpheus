#!/usr/bin/env node
// MORPHEUS entry point. Everything of substance is in src/cli/main.mjs, so that the same code path
// can be called in-process by the end-to-end tests instead of being tested through a subprocess.
import { main } from "../src/cli/main.mjs";

process.exitCode = await main(process.argv.slice(2));
