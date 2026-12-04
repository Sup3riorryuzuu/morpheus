#!/usr/bin/env node
// Test fixture: an MCP server that dies immediately, to exercise connection-error handling.
process.stderr.write("boom: fixture refused to start (missing dependency)\n");
process.exit(3);
