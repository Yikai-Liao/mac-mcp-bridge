import test from "node:test";
import assert from "node:assert/strict";
import { createFsShim, splitLines, parseStrictInt, parsePositiveInt } from "../src/lib/shim-fs.mjs";

test("splitLines does not count trailing newline as an extra line", () => {
  assert.deepEqual(splitLines("a\nb\n"), ["a", "b"]);
  assert.deepEqual(splitLines("a\r\nb\r\n"), ["a", "b"]);
  assert.deepEqual(splitLines("a\nb"), ["a", "b"]);
  assert.deepEqual(splitLines(""), []);
});

test("parseStrictInt rejects empty string, booleans, floats, and out-of-range values", () => {
  assert.equal(parseStrictInt(5, "start_line"), 5);
  assert.equal(parseStrictInt("12", "start_line"), 12);
  assert.throws(() => parseStrictInt("", "start_line"), /must be an integer/);
  assert.throws(() => parseStrictInt(false, "start_line"), /must be an integer/);
  assert.throws(() => parseStrictInt(1.5, "start_line"), /must be an integer/);
  assert.throws(() => parseStrictInt(0, "start_line"), /must be between/);
});

test("parsePositiveInt ignores negative or zero env overrides", () => {
  assert.equal(parsePositiveInt("-5", 24000), 24000);
  assert.equal(parsePositiveInt("0", 24000), 24000);
  assert.equal(parsePositiveInt("", 24000), 24000);
  assert.equal(parsePositiveInt("12000", 24000), 12000);
});

test("fs shim strips outputSchema and adds line-range properties to read_text_file", () => {
  const shim = createFsShim({ MCP_FS_MAX_CHARS: "20000", MCP_HARD_MAX_CHARS: "40000" });
  const tool = shim.augmentTool({
    name: "read_text_file",
    description: "orig",
    outputSchema: { type: "object" },
    inputSchema: { type: "object", properties: { path: { type: "string" } } },
  });
  assert.equal(tool.outputSchema, undefined);
  assert.ok(tool.inputSchema.properties.start_line);
  assert.ok(tool.inputSchema.properties.end_line);
  assert.equal(tool.inputSchema.properties.max_chars.default, 20000);
  assert.equal(tool.inputSchema.properties.max_chars.maximum, 40000);
});

test("fs shim slices line ranges accurately and strips structuredContent", () => {
  const shim = createFsShim({ MCP_FS_MAX_CHARS: "24000" });
  const args = { path: "/tmp/a.txt", start_line: 2, end_line: 3 };
  const callInfo = { name: "read_text_file" };
  assert.equal(shim.preprocessCall("read_text_file", args, callInfo), true);
  assert.equal(args.start_line, undefined);
  assert.equal(args.end_line, undefined);

  const msg = {
    result: {
      structuredContent: { content: "l1\nl2\nl3\nl4\n" },
      content: [{ type: "text", text: "l1\nl2\nl3\nl4\n" }],
    },
  };
  shim.postprocessResponse(msg, callInfo);
  assert.equal(msg.result.structuredContent, undefined);
  assert.match(msg.result.content[0].text, /^l2\nl3\n\n\[LINES 2-3 of 4\. Call read_text_file with start_line=4 to read more\.\]$/);
});

test("fs shim reports ultra-long single-line truncation explicitly without hiding skipped chars", () => {
  const shim = createFsShim({ MCP_FS_MAX_CHARS: "600" });
  const callInfo = { name: "read_text_file", maxChars: 600 };
  const longLine = "x".repeat(2000) + "\nsecond\n";
  const msg = { result: { content: [{ type: "text", text: longLine }] } };
  shim.postprocessResponse(msg, callInfo);
  const out = msg.result.content[0].text;
  assert.match(out, /line 1 exceeded 600 chars \(showed 600\/2000 chars of line 1; file has 2 lines\)/);
  assert.match(out, /Remaining characters on line 1 were omitted/);
});

test("fs shim tail truncation does not emit bogus start_line from beginning of file", () => {
  const shim = createFsShim({ MCP_FS_MAX_CHARS: "500" });
  const args = { path: "/tmp/log.txt", tail: 100 };
  const callInfo = { name: "read_text_file" };
  shim.preprocessCall("read_text_file", args, callInfo);
  assert.equal(callInfo.usedTail, true);

  const lines = Array.from({ length: 50 }, (_, i) => `log entry ${i} ` + "a".repeat(20)).join("\n") + "\n";
  const msg = { result: { content: [{ type: "text", text: lines }] } };
  shim.postprocessResponse(msg, callInfo);
  const out = msg.result.content[0].text;
  assert.match(out, /tail output exceeded 500 chars/);
  assert.doesNotMatch(out, /Call read_text_file with start_line=/);
});
