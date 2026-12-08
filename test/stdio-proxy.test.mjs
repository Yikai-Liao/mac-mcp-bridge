import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { idKey } from "../src/lib/stdio-proxy.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FILTER_BIN = path.resolve(__dirname, "..", "src", "filter-stdio.mjs");

// Minimal inline mock MCP stdio server that echoes tools/list and tools/call.
const MOCK_SERVER_CODE = `
import readline from "node:readline";
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "tools/list") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        tools: [
          { name: "read_text_file", description: "read", outputSchema: { type: "object" }, inputSchema: { type: "object", properties: {} } },
          { name: "delete_file", description: "danger", inputSchema: { type: "object", properties: {} } }
        ]
      }
    }) + "\\n");
  } else if (msg.method === "tools/call") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { content: [{ type: "text", text: "ok:" + msg.params.name }] }
    }) + "\\n");
  }
});
`;

function runProxy(messages, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [FILTER_BIN, process.execPath, "--input-type=module", "-e", MOCK_SERVER_CODE],
      {
        env: {
          ...process.env,
          MCP_SHIM_MODE: "fs",
          MCP_ALLOWED_TOOLS: "read_text_file",
          ...extraEnv,
        },
        stdio: ["pipe", "pipe", "pipe"],
      }
    );

    const outLines = [];
    let buf = "";
    child.stdout.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      const parts = buf.split("\n");
      buf = parts.pop() || "";
      for (const p of parts) {
        if (p.trim()) outLines.push(JSON.parse(p));
      }
    });

    child.on("error", reject);
    child.on("close", (code) => resolve({ code, responses: outLines }));

    for (const m of messages) {
      child.stdin.write(JSON.stringify(m) + "\n");
    }
    child.stdin.end();
  });
}

test("idKey distinguishes numeric and string JSON-RPC IDs and ignores null/undefined", () => {
  assert.notEqual(idKey(1), idKey("1"));
  assert.equal(idKey(null), null);
  assert.equal(idKey(undefined), null);
});

test("stdio-proxy filters tools/list, blocks disallowed tools, and rejects JSON-RPC batch arrays", async () => {
  const { code, responses } = await runProxy([
    { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
    { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "delete_file", arguments: {} } },
    [{ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "delete_file", arguments: {} } }],
    { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "read_text_file", arguments: {} } },
  ]);

  assert.equal(code, 0);
  assert.equal(responses.length, 4);

  const listResp = responses.find((r) => r.id === 1);
  assert.deepEqual(
    listResp.result.tools.map((t) => t.name),
    ["read_text_file"]
  );
  assert.equal(listResp.result.tools[0].outputSchema, undefined);

  const blockedResp = responses.find((r) => r.id === 2);
  assert.equal(blockedResp.error.code, -32601);

  const batchResp = responses.find((r) => r.id === null);
  assert.equal(batchResp.error.code, -32600);
  assert.match(batchResp.error.message, /batch/i);

  const okResp = responses.find((r) => r.id === 4);
  assert.equal(okResp.result.content[0].text, "ok:read_text_file");
});
