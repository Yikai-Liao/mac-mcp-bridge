#!/usr/bin/env node
import { createFsShim } from "./lib/shim-fs.mjs";
import { createShellShim } from "./lib/shim-shell.mjs";
import { createStdioProxy } from "./lib/stdio-proxy.mjs";

const [, , cmd, ...args] = process.argv;
if (!cmd) {
  console.error("Usage: filter-stdio.mjs <command> [args...]");
  process.exit(1);
}

const mode = (process.env.MCP_SHIM_MODE || "").trim().toLowerCase();
const allowedTools = new Set(
  (process.env.MCP_ALLOWED_TOOLS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
);

let shim = null;
if (mode === "fs") {
  shim = createFsShim(process.env);
} else if (mode === "shell") {
  shim = createShellShim(process.env);
}

createStdioProxy({
  cmd,
  args,
  env: process.env,
  allowedTools,
  shim,
  debugErrors: process.env.MCP_SHIM_DEBUG === "1",
});
