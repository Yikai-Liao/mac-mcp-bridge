/**
 * Filesystem MCP shim adapter for @modelcontextprotocol/server-filesystem.
 *
 * - Strips outputSchema / structuredContent to cut response size in half.
 * - Adds 1-based line ranges (start_line / end_line) and max_chars to read_text_file.
 * - Cleanly truncates at line boundaries with accurate continuation hints.
 * - Caps edit_file diff output.
 */

export function parsePositiveInt(val, fallback) {
  if (val === undefined || val === null || val === "" || typeof val === "boolean") {
    return fallback;
  }
  const n = Number(val);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.trunc(n);
}

export function parseStrictInt(val, fieldName, { min = 1, max = 10_000_000 } = {}) {
  if (typeof val === "boolean" || val === null || val === "" || typeof val === "object") {
    throw new Error(`${fieldName} must be an integer`);
  }
  const n = typeof val === "number" ? val : typeof val === "string" && /^-?\d+$/.test(val.trim()) ? Number(val.trim()) : NaN;
  if (!Number.isInteger(n)) {
    throw new Error(`${fieldName} must be an integer`);
  }
  if (n < min || n > max) {
    throw new Error(`${fieldName} must be between ${min} and ${max}`);
  }
  return n;
}

export function splitLines(text) {
  if (text === "") return [];
  const lines = text.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  return lines;
}

export function truncateTextByLine(
  text,
  maxChars,
  { baseLine = 1, totalLinesInFile = null, totalCharsInFile = null, isTailSlice = false } = {}
) {
  const lines = splitLines(text);
  const totalSliceLines = lines.length;
  const totalLines = totalLinesInFile ?? totalSliceLines;
  const totalChars = totalCharsInFile ?? text.length;

  if (text.length <= maxChars) {
    return {
      text,
      truncated: false,
      shownStart: baseLine,
      shownEnd: totalSliceLines > 0 ? baseLine + totalSliceLines - 1 : baseLine,
      totalLines,
      totalChars,
    };
  }

  const acc = [];
  let charCount = 0;
  let partialLine = false;
  let partialLineTotalChars = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const addLen = line.length + (acc.length > 0 ? 1 : 0);
    if (charCount + addLen > maxChars) {
      if (acc.length === 0) {
        acc.push(line.slice(0, maxChars));
        charCount = maxChars;
        partialLine = true;
        partialLineTotalChars = line.length;
      }
      break;
    }
    acc.push(line);
    charCount += addLen;
  }

  const shownStart = baseLine;
  const shownEnd = baseLine + Math.max(1, acc.length) - 1;
  const body = acc.join("\n");
  const nextLine = shownEnd + 1;

  let notice;
  if (isTailSlice) {
    notice = `\n\n[TRUNCATED: tail output exceeded ${maxChars} chars (showed ${body.length}/${totalChars} chars). Use a smaller 'tail', a larger 'max_chars', or 'start_line'/'end_line'.]`;
  } else if (partialLine) {
    const afterNote =
      nextLine <= totalLines
        ? ` Remaining characters on line ${shownStart} were omitted; call read_text_file with start_line=${nextLine} for subsequent lines.`
        : "";
    notice = `\n\n[TRUNCATED: line ${shownStart} exceeded ${maxChars} chars (showed ${body.length}/${partialLineTotalChars} chars of line ${shownStart}; file has ${totalLines} lines).${afterNote}]`;
  } else if (nextLine <= totalLines) {
    notice = `\n\n[TRUNCATED: showed lines ${shownStart}-${shownEnd} of ${totalLines} (${body.length}/${totalChars} chars). Call read_text_file with start_line=${nextLine} to continue.]`;
  } else {
    notice = `\n\n[TRUNCATED: showed ${body.length}/${totalChars} chars.]`;
  }

  return {
    text: body + notice,
    truncated: true,
    shownStart,
    shownEnd,
    totalLines,
    totalChars,
  };
}

export function createFsShim(env = process.env) {
  const defaultMaxChars = parsePositiveInt(env.MCP_FS_MAX_CHARS, 24000);
  const hardMaxChars = Math.max(defaultMaxChars, parsePositiveInt(env.MCP_HARD_MAX_CHARS, 48000));

  return {
    mode: "fs",

    augmentTool(tool) {
      delete tool.outputSchema;

      if (tool.name === "read_text_file" && tool.inputSchema?.properties) {
        tool.inputSchema.properties.start_line = {
          type: "integer",
          minimum: 1,
          description:
            "Optional 1-based starting line number (inclusive). Use with end_line to read a specific section of a large file. Cannot be combined with head or tail.",
        };
        tool.inputSchema.properties.end_line = {
          type: "integer",
          minimum: 1,
          description:
            "Optional 1-based ending line number (inclusive). Cannot be combined with head or tail.",
        };
        tool.inputSchema.properties.max_chars = {
          type: "integer",
          minimum: 500,
          maximum: hardMaxChars,
          default: defaultMaxChars,
          description: `Maximum characters to return (500-${hardMaxChars}, default ${defaultMaxChars}). Larger outputs are truncated cleanly at a line boundary with continuation line numbers.`,
        };
        tool.description =
          "Read text from a file within allowed directories. Supports 'head', 'tail', or 1-based line ranges ('start_line'/'end_line'). " +
          `Output is capped at 'max_chars' (default ${defaultMaxChars}, max ${hardMaxChars}); if truncated, continue with 'start_line'.`;
      } else if (tool.name === "write_file") {
        tool.description =
          "Create a new file or overwrite an existing text file within allowed directories. " +
          "For large files (>15KB), write the first chunk with write_file and append remaining chunks with append_file.";
      } else if (tool.name === "append_file") {
        tool.description =
          "Append text to the end of a file within allowed directories, creating it if needed. " +
          "Use after write_file to write large files in chunks.";
      } else if (tool.name === "edit_file") {
        tool.description =
          (tool.description || "Make line-based edits to a text file.") +
          ` Diff output is capped at ${defaultMaxChars} chars.`;
      }

      return tool;
    },

    preprocessCall(name, argsObj, callInfo) {
      let modified = false;

      if (name === "read_text_file") {
        const hasRange = argsObj.start_line !== undefined || argsObj.end_line !== undefined;
        const hasHeadTail = argsObj.head !== undefined || argsObj.tail !== undefined;
        if (hasRange && hasHeadTail) {
          throw new Error("Cannot combine start_line/end_line with head/tail");
        }
        if (argsObj.tail !== undefined) {
          callInfo.usedTail = true;
        }
        if (argsObj.start_line !== undefined) {
          callInfo.startLine = parseStrictInt(argsObj.start_line, "start_line", {
            min: 1,
            max: 10_000_000,
          });
          delete argsObj.start_line;
          modified = true;
        }
        if (argsObj.end_line !== undefined) {
          callInfo.endLine = parseStrictInt(argsObj.end_line, "end_line", {
            min: 1,
            max: 10_000_000,
          });
          delete argsObj.end_line;
          modified = true;
        }
        if (
          callInfo.startLine !== undefined &&
          callInfo.endLine !== undefined &&
          callInfo.endLine < callInfo.startLine
        ) {
          throw new Error("end_line must be >= start_line");
        }
        if (argsObj.max_chars !== undefined) {
          callInfo.maxChars = parseStrictInt(argsObj.max_chars, "max_chars", {
            min: 500,
            max: hardMaxChars,
          });
          delete argsObj.max_chars;
          modified = true;
        } else {
          callInfo.maxChars = defaultMaxChars;
        }
      }

      return modified;
    },

    postprocessResponse(msg, callInfo) {
      if (!msg.result) return;
      delete msg.result.structuredContent;
      if (msg.result.isError || !Array.isArray(msg.result.content)) return;

      if (callInfo.name === "read_text_file") {
        const block = msg.result.content.find((c) => c?.type === "text" && typeof c.text === "string");
        if (!block) return;

        const fullText = block.text;
        const allLines = splitLines(fullText);
        const totalLines = allLines.length;
        const totalChars = fullText.length;

        let sliceText = fullText;
        let baseLine = 1;
        let slicedByRange = false;

        if (callInfo.startLine !== undefined || callInfo.endLine !== undefined) {
          const start = Math.max(1, callInfo.startLine ?? 1);
          const end = Math.min(totalLines, callInfo.endLine ?? totalLines);
          if (totalLines === 0 || start > totalLines) {
            block.text = `[EMPTY RANGE: requested start_line=${start}, but file has only ${totalLines} lines.]`;
            return;
          }
          sliceText = allLines.slice(start - 1, end).join("\n");
          baseLine = start;
          slicedByRange = true;
        }

        const res = truncateTextByLine(sliceText, callInfo.maxChars ?? defaultMaxChars, {
          baseLine,
          totalLinesInFile: totalLines,
          totalCharsInFile: totalChars,
          isTailSlice: Boolean(callInfo.usedTail),
        });
        if (res.truncated) {
          block.text = res.text;
        } else if (slicedByRange) {
          const more =
            res.shownEnd < totalLines
              ? ` Call read_text_file with start_line=${res.shownEnd + 1} to read more.`
              : " (end of file)";
          block.text =
            res.text + `\n\n[LINES ${res.shownStart}-${res.shownEnd} of ${totalLines}.${more}]`;
        }
      } else if (callInfo.name === "edit_file") {
        const block = msg.result.content.find((c) => c?.type === "text" && typeof c.text === "string");
        if (block && block.text.length > defaultMaxChars) {
          const origLen = block.text.length;
          block.text =
            block.text.slice(0, defaultMaxChars) +
            `\n\n[DIFF TRUNCATED: showed ${defaultMaxChars}/${origLen} chars. File edit succeeded.]`;
        }
      }
    },
  };
}
