#!/usr/bin/env node
/**
 * Postinstall patch for @mako10k/mcp-shell-server@2.8.1.
 *
 * Upstream `sanitizeString()` hardcodes a 1000-char inline truncation limit
 * without notifying the caller when inline stdout/stderr is clipped.
 * This patch makes the limit configurable via MCP_SHELL_INLINE_MAX_CHARS
 * (default 16000) and appends a clear continuation hint when clipped.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HELPERS_PATH = path.resolve(
  __dirname,
  "..",
  "node_modules",
  "@mako10k",
  "mcp-shell-server",
  "dist",
  "utils",
  "helpers.js"
);

const MARKER = "MAC_MCP_BRIDGE_SANITIZE_V1";

const ORIGINAL = `export function sanitizeString(input, maxLength = 1000) {
    return input
        .replace(/[\\x00-\\x08\\x0B\\x0C\\x0E-\\x1F\\x7F]/g, '') // 制御文字を削除
        .substring(0, maxLength);
}`;

const PATCHED = `// ${MARKER}
export function sanitizeString(input, maxLength = (Number(process.env.MCP_SHELL_INLINE_MAX_CHARS) > 0 ? Number(process.env.MCP_SHELL_INLINE_MAX_CHARS) : 16000)) {
    const cleaned = input.replace(/[\\x00-\\x08\\x0B\\x0C\\x0E-\\x1F\\x7F]/g, '');
    if (cleaned.length <= maxLength) {
        return cleaned;
    }
    return (
        cleaned.substring(0, maxLength) +
        \`\\n... [INLINE_TRUNCATED: showed \${maxLength}/\${cleaned.length} chars. Use read_execution_output with output_id to read full output]\`
    );
}`;

if (!fs.existsSync(HELPERS_PATH)) {
  console.error(`patch-shell.mjs: ${HELPERS_PATH} not found (skipping)`);
  process.exit(0);
}

const content = fs.readFileSync(HELPERS_PATH, "utf8");
if (content.includes(MARKER)) {
  process.exit(0);
}

if (!content.includes(ORIGINAL)) {
  console.error(
    "patch-shell.mjs: expected sanitizeString signature not found in @mako10k/mcp-shell-server/dist/utils/helpers.js.\n" +
      "Make sure @mako10k/mcp-shell-server is pinned to 2.8.1 or update scripts/patch-shell.mjs."
  );
  process.exit(1);
}

const updated = content.replace(ORIGINAL, PATCHED);
const tmpPath = `${HELPERS_PATH}.tmp.${process.pid}`;
fs.writeFileSync(tmpPath, updated, "utf8");
fs.renameSync(tmpPath, HELPERS_PATH);
console.error("patch-shell.mjs: patched sanitizeString in @mako10k/mcp-shell-server/dist/utils/helpers.js");
