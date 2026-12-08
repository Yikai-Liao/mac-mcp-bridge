import test from "node:test";
import assert from "node:assert/strict";
import { createShellShim, truncateShellJsonObject } from "../src/lib/shim-shell.mjs";

test("shell shim clamps foreground_timeout_seconds <= timeout_seconds when timeout_seconds < 20", () => {
  const shim = createShellShim({ MCP_SHELL_MAX_FG_SECONDS: "45" });
  const args = { command: "echo ok", timeout_seconds: 10 };
  const modified = shim.preprocessCall("shell_execute", args);
  assert.equal(modified, true);
  assert.equal(args.foreground_timeout_seconds, 10);
});

test("shell shim converts foreground timeout > 45s into adaptive mode and guards NaN", () => {
  const shim = createShellShim({ MCP_SHELL_MAX_FG_SECONDS: "45" });
  const args = { command: "sleep 90", execution_mode: "foreground", timeout_seconds: 120, foreground_timeout_seconds: "bad" };
  const modified = shim.preprocessCall("shell_execute", args);
  assert.equal(modified, true);
  assert.equal(args.execution_mode, "adaptive");
  assert.equal(args.foreground_timeout_seconds, 40);
});

test("shell shim keeps tool descriptions neutral and interpolates inline char limit", () => {
  const shim = createShellShim({ MCP_SHELL_INLINE_MAX_CHARS: "12000", MCP_SHELL_MAX_FG_SECONDS: "45" });
  const tool = shim.augmentTool({
    name: "shell_execute",
    description: "orig",
    inputSchema: {
      type: "object",
      properties: {
        command: { type: "string" },
        comment: { type: "string" },
        force_user_confirm: { type: "boolean" },
        timeout_seconds: { type: "integer" },
        foreground_timeout_seconds: { type: "integer" },
      },
    },
  });
  assert.equal(tool.inputSchema.properties.comment, undefined);
  assert.equal(tool.inputSchema.properties.force_user_confirm, undefined);
  assert.match(tool.description, /up to 12000 chars/);
  assert.doesNotMatch(tool.description, /firewall|waf|bypass|blocked|base64/i);
});

test("truncateShellJsonObject preserves valid JSON and output_id even when stderr is absent or heavily escaped", () => {
  const payload = {
    execution_id: "exec-1",
    output_id: "out-keep-me",
    status: "completed",
    stdout: 'line "quoted" \\ slash\n'.repeat(1500),
    // stderr intentionally omitted!
  };
  const { text, modified } = truncateShellJsonObject(payload, 4000);
  assert.equal(modified, true);
  assert.ok(text.length <= 4000, `Expected <= 4000, got ${text.length}`);
  const parsed = JSON.parse(text);
  assert.equal(parsed.output_id, "out-keep-me");
  assert.equal(parsed.execution_id, "exec-1");
  assert.match(parsed.stdout, /RESPONSE_TRUNCATED/);
});

test("truncateShellJsonObject handles both stdout and stderr independently", () => {
  const payload = {
    execution_id: "exec-2",
    output_id: "out-both",
    stdout: "a".repeat(20000),
    stderr: "e".repeat(20000),
  };
  const { text } = truncateShellJsonObject(payload, 6000);
  assert.ok(text.length <= 6000);
  const parsed = JSON.parse(text);
  assert.equal(parsed.output_id, "out-both");
  assert.match(parsed.stdout, /RESPONSE_TRUNCATED/);
  assert.match(parsed.stderr, /RESPONSE_TRUNCATED/);
});
