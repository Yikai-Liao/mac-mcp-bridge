/**
 * Shell MCP shim adapter for @mako10k/mcp-shell-server.
 *
 * - Keeps tool descriptions concise and neutral.
 * - Clamps foreground wait times below gateway timeouts (default 45s) and ensures
 *   foreground_timeout_seconds <= timeout_seconds in adaptive mode.
 * - Enforces a response size cap while preserving valid JSON and output_id.
 * - Raises read_execution_output default chunk size from 8KB to 24KB.
 */

import fs from "node:fs";
import path from "node:path";
import { parsePositiveInt } from "./shim-fs.mjs";

const UPSTREAM_DEFAULT_FG_SECONDS = 20;
const UPSTREAM_DEFAULT_TIMEOUT_SECONDS = 60;

function toFiniteNumber(val) {
  if (val === undefined || val === null || val === "" || typeof val === "boolean") {
    return undefined;
  }
  const n = Number(val);
  return Number.isFinite(n) ? n : undefined;
}

function clampInt(val, min, max, fallback) {
  const n = toFiniteNumber(val);
  if (n === undefined) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

/**
 * Trim large string fields (`stdout`, `stderr`, `content`) inside a parsed shell
 * response object so JSON.stringify(parsed) stays <= maxChars while preserving
 * valid JSON and critical metadata fields such as `output_id` and `execution_id`.
 */
export function truncateShellJsonObject(parsed, maxChars) {
  let modified = false;

  if (typeof parsed.command === "string" && parsed.command.length > 500) {
    const origLen = parsed.command.length;
    parsed.command =
      parsed.command.slice(0, 500) + `... [command truncated in response: ${origLen} chars]`;
    modified = true;
  }

  let serialized = JSON.stringify(parsed, null, 2);
  if (serialized.length <= maxChars) {
    return { text: serialized, modified };
  }

  // First try compact JSON to save indentation overhead.
  serialized = JSON.stringify(parsed);
  if (serialized.length <= maxChars) {
    return { text: serialized, modified: true };
  }

  const hasStdout = typeof parsed.stdout === "string" && parsed.stdout.length > 0;
  const hasStderr = typeof parsed.stderr === "string" && parsed.stderr.length > 0;
  const hasContent = typeof parsed.content === "string" && parsed.content.length > 0;

  const targetKeys = [];
  if (hasStdout) targetKeys.push("stdout");
  if (hasStderr) targetKeys.push("stderr");
  if (!hasStdout && !hasStderr && hasContent) targetKeys.push("content");

  if (targetKeys.length === 0) {
    return { text: serialized, modified: true };
  }

  const originals = {};
  for (const k of targetKeys) {
    originals[k] = parsed[k];
  }

  // Measure JSON size of all non-output metadata fields.
  const skeleton = { ...parsed };
  for (const k of targetKeys) skeleton[k] = "";
  const overhead = JSON.stringify(skeleton).length;

  const noticeTemplateLen = 110;
  let available = Math.max(256, maxChars - overhead - targetKeys.length * noticeTemplateLen);

  // Iteratively trim until JSON-escaped serialized form fits within maxChars.
  for (let attempt = 0; attempt < 6; attempt++) {
    const weights = {};
    if (targetKeys.length === 2) {
      // stdout + stderr: cap stderr to 35% if both are large, give remainder to stdout.
      const stderrShare = Math.min(originals.stderr.length, Math.floor(available * 0.35));
      const stdoutShare = Math.max(128, available - stderrShare);
      weights.stdout = Math.min(originals.stdout.length, stdoutShare);
      weights.stderr = Math.min(originals.stderr.length, Math.max(128, available - weights.stdout));
    } else {
      const k = targetKeys[0];
      weights[k] = Math.min(originals[k].length, available);
    }

    for (const k of targetKeys) {
      const orig = originals[k];
      const keep = Math.max(0, weights[k]);
      if (orig.length > keep) {
        const suffix =
          k === "content"
            ? `\n... [RESPONSE_TRUNCATED: showed ${keep}/${orig.length} chars]`
            : `\n... [RESPONSE_TRUNCATED: showed ${keep}/${orig.length} chars; use read_execution_output(output_id)]`;
        parsed[k] = orig.slice(0, keep) + suffix;
        if (k === "content") parsed.is_truncated = true;
      } else {
        parsed[k] = orig;
      }
    }

    serialized = JSON.stringify(parsed);
    if (serialized.length <= maxChars) {
      return { text: serialized, modified: true };
    }

    // Account for JSON escaping expansion (e.g. quotes, newlines, unicode escapes).
    const ratio = maxChars / serialized.length;
    available = Math.max(64, Math.floor(available * ratio * 0.85));
  }

  return { text: serialized, modified: true };
}

export function sweepStaleOutputFiles(outputDir, maxAgeHours) {
  if (!outputDir || maxAgeHours <= 0) return;
  try {
    if (!fs.existsSync(outputDir)) return;
    const cutoff = Date.now() - maxAgeHours * 3600 * 1000;
    for (const entry of fs.readdirSync(outputDir)) {
      const fullPath = path.join(outputDir, entry);
      try {
        const st = fs.statSync(fullPath);
        if (st.isFile() && st.mtimeMs < cutoff) {
          fs.unlinkSync(fullPath);
        }
      } catch {
        // Ignore individual file races
      }
    }
  } catch {
    // Ignore missing/inaccessible dir
  }
}

export function createShellShim(env = process.env) {
  const inlineMaxChars = parsePositiveInt(env.MCP_SHELL_INLINE_MAX_CHARS, 16000);
  const maxResponseChars = parsePositiveInt(env.MCP_SHELL_MAX_RESPONSE_CHARS, 36000);
  const maxFgSeconds = parsePositiveInt(env.MCP_SHELL_MAX_FG_SECONDS, 45);
  const readDefaultSize = parsePositiveInt(env.MCP_SHELL_READ_DEFAULT_SIZE, 24000);
  const readMaxSize = Math.max(readDefaultSize, parsePositiveInt(env.MCP_SHELL_READ_MAX_SIZE, 48000));
  const tmpRetentionHours = parsePositiveInt(env.MCP_TMP_RETENTION_HOURS, 24);
  const outputDir = env.MCP_SHELL_OUTPUT_DIR || "/tmp/mcp-shell-files/output";

  let sweepTimer = null;

  return {
    mode: "shell",

    start() {
      sweepStaleOutputFiles(outputDir, tmpRetentionHours);
      sweepTimer = setInterval(() => {
        sweepStaleOutputFiles(outputDir, tmpRetentionHours);
      }, 6 * 3600 * 1000);
      if (typeof sweepTimer.unref === "function") {
        sweepTimer.unref();
      }
    },

    stop() {
      if (sweepTimer) {
        clearInterval(sweepTimer);
        sweepTimer = null;
      }
    },

    augmentTool(tool) {
      if (tool.name === "shell_execute" && tool.inputSchema?.properties) {
        const props = tool.inputSchema.properties;
        for (const dropKey of [
          "comment",
          "force_user_confirm",
          "create_terminal",
          "terminal_shell",
          "terminal_dimensions",
          "session_id",
        ]) {
          delete props[dropKey];
        }
        if (props.command) {
          props.command.description =
            'Shell command to execute (e.g., "ls -la", "git status", "python3 script.py").';
        }
        if (props.timeout_seconds) {
          props.timeout_seconds.description =
            "Maximum total execution time in seconds (1-300, default 60).";
        }
        if (props.foreground_timeout_seconds) {
          props.foreground_timeout_seconds.maximum = maxFgSeconds;
          props.foreground_timeout_seconds.default = Math.min(
            UPSTREAM_DEFAULT_FG_SECONDS,
            maxFgSeconds
          );
          props.foreground_timeout_seconds.description = `Initial wait window in seconds for adaptive mode (1-${maxFgSeconds}, default ${Math.min(
            UPSTREAM_DEFAULT_FG_SECONDS,
            maxFgSeconds
          )}) before switching to background.`;
        }
        tool.description =
          `Execute a shell command in the local environment. Inline stdout/stderr returns up to ${inlineMaxChars} chars; ` +
          "larger output is saved to output_id for chunked reading via read_execution_output. " +
          `Commands taking longer than ${maxFgSeconds}s automatically continue in background mode (check status with process_get_execution).`;
      } else if (tool.name === "read_execution_output" && tool.inputSchema?.properties) {
        if (tool.inputSchema.properties.size) {
          tool.inputSchema.properties.size.default = readDefaultSize;
          tool.inputSchema.properties.size.maximum = readMaxSize;
          tool.inputSchema.properties.size.description = `Number of bytes to read (1-${readMaxSize}, default ${readDefaultSize}).`;
        }
      }
      return tool;
    },

    preprocessCall(name, argsObj) {
      let modified = false;

      if (name === "shell_execute") {
        const totalTimeout =
          toFiniteNumber(argsObj.timeout_seconds) ?? UPSTREAM_DEFAULT_TIMEOUT_SECONDS;
        const requestedFg = toFiniteNumber(argsObj.foreground_timeout_seconds);

        if (argsObj.execution_mode === "foreground" && totalTimeout > maxFgSeconds) {
          argsObj.execution_mode = "adaptive";
          const targetFg = requestedFg ?? Math.min(40, maxFgSeconds);
          argsObj.foreground_timeout_seconds = Math.max(
            1,
            Math.floor(Math.min(targetFg, maxFgSeconds, totalTimeout))
          );
          modified = true;
        } else if (
          argsObj.execution_mode === undefined ||
          argsObj.execution_mode === "adaptive"
        ) {
          const effectiveFg = requestedFg ?? UPSTREAM_DEFAULT_FG_SECONDS;
          const fgCap = Math.max(1, Math.floor(Math.min(maxFgSeconds, totalTimeout)));
          if (effectiveFg > fgCap) {
            argsObj.foreground_timeout_seconds = fgCap;
            modified = true;
          } else if (argsObj.foreground_timeout_seconds !== undefined && requestedFg === undefined) {
            // Non-numeric foreground_timeout_seconds: drop so upstream uses default or clean validation.
            delete argsObj.foreground_timeout_seconds;
            modified = true;
          }
        }
      } else if (name === "read_execution_output") {
        const desired = clampInt(argsObj.size, 1, readMaxSize, readDefaultSize);
        if (argsObj.size !== desired) {
          argsObj.size = desired;
          modified = true;
        }
      }

      return modified;
    },

    postprocessResponse(msg) {
      if (!msg.result || !Array.isArray(msg.result.content)) return;
      const block = msg.result.content.find((c) => c?.type === "text" && typeof c.text === "string");
      if (!block) return;

      if (block.text.trimStart().startsWith("{")) {
        try {
          const parsed = JSON.parse(block.text);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            const { text, modified } = truncateShellJsonObject(parsed, maxResponseChars);
            if (modified) {
              block.text = text;
            }
            if (block.text.length <= maxResponseChars) {
              return;
            }
          }
        } catch {
          // Fall through to plain-text cap
        }
      }

      if (block.text.length > maxResponseChars) {
        const origLen = block.text.length;
        block.text =
          block.text.slice(0, maxResponseChars) +
          `\n... [RESPONSE_TRUNCATED: showed ${maxResponseChars}/${origLen} chars]`;
      }
    },
  };
}
