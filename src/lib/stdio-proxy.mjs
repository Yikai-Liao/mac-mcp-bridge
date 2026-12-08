/**
 * Generic stdio JSON-RPC 2.0 proxy for MCP servers with:
 * - Fail-closed tool allowlist (MCP_ALLOWED_TOOLS)
 * - JSON-RPC batch rejection (-32600) so allowlist cannot be bypassed
 * - Typed request ID tracking + cancellation/TTL eviction
 * - Clean signal forwarding (SIGTERM/SIGINT) and drain-before-exit
 * - Stream error handling (child, stdin, stdout)
 */

import { spawn } from "node:child_process";
import readline from "node:readline";

const PENDING_TTL_MS = 15 * 60 * 1000;

export function idKey(id) {
  if (id === undefined || id === null) return null;
  return `${typeof id}:${String(id)}`;
}

export function createStdioProxy({
  cmd,
  args,
  env = process.env,
  allowedTools = new Set(),
  shim = null,
  stdin = process.stdin,
  stdout = process.stdout,
  stderr = process.stderr,
  debugErrors = false,
}) {
  const listToolIds = new Map(); // idKey -> timestamp
  const pendingCalls = new Map(); // idKey -> { name, reqBytes, createdAt, ... }

  let childExited = false;
  let childStdoutClosed = false;
  let exitCode = 0;
  let exitSignal = null;
  let shuttingDown = false;
  let killTimer = null;

  const child = spawn(cmd, args, {
    stdio: ["pipe", "pipe", "inherit"],
    env,
  });

  if (shim?.start) {
    shim.start();
  }

  function safeWrite(stream, data) {
    if (!stream || stream.destroyed || !stream.writable) return;
    try {
      stream.write(data);
    } catch {
      // Ignore EPIPE during teardown
    }
  }

  function writeOut(obj) {
    safeWrite(stdout, JSON.stringify(obj) + "\n");
  }

  function sendError(id, code, message) {
    if (id !== undefined) {
      writeOut({
        jsonrpc: "2.0",
        id,
        error: { code, message },
      });
    }
  }

  function logStderr(line) {
    safeWrite(stderr, line + "\n");
  }

  // Periodic eviction of stale pending entries to avoid unbounded memory growth.
  const evictionTimer = setInterval(() => {
    const cutoff = Date.now() - PENDING_TTL_MS;
    for (const [k, ts] of listToolIds.entries()) {
      if (ts < cutoff) listToolIds.delete(k);
    }
    for (const [k, info] of pendingCalls.entries()) {
      if (info.createdAt < cutoff) pendingCalls.delete(k);
    }
  }, 5 * 60 * 1000);
  if (typeof evictionTimer.unref === "function") {
    evictionTimer.unref();
  }

  function cleanupTimers() {
    clearInterval(evictionTimer);
    if (killTimer) {
      clearTimeout(killTimer);
      killTimer = null;
    }
    if (shim?.stop) {
      shim.stop();
    }
  }

  function maybeExit() {
    if (!childExited || !childStdoutClosed) return;
    cleanupTimers();
    if (exitSignal) {
      process.kill(process.pid, exitSignal);
      return;
    }
    process.exit(exitCode ?? 0);
  }

  child.on("error", (err) => {
    logStderr(`${new Date().toISOString()} [shim:${shim?.mode || "raw"}] child spawn error: ${err.message}`);
    cleanupTimers();
    process.exit(1);
  });

  child.stdin.on("error", (err) => {
    if (err.code !== "EPIPE" && err.code !== "ERR_STREAM_DESTROYED") {
      logStderr(`${new Date().toISOString()} [shim:${shim?.mode || "raw"}] child stdin error: ${err.message}`);
    }
  });

  stdout.on("error", (err) => {
    if (err.code !== "EPIPE" && err.code !== "ERR_STREAM_DESTROYED") {
      logStderr(`${new Date().toISOString()} [shim:${shim?.mode || "raw"}] stdout error: ${err.message}`);
    }
  });

  function forwardShutdown(sig) {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      child.kill(sig);
    } catch {
      // Child already dead
    }
    killTimer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // Ignore
      }
    }, 3000);
    if (typeof killTimer.unref === "function") {
      killTimer.unref();
    }
  }

  const onSigTerm = () => forwardShutdown("SIGTERM");
  const onSigInt = () => forwardShutdown("SIGINT");
  process.on("SIGTERM", onSigTerm);
  process.on("SIGINT", onSigInt);

  const rlIn = readline.createInterface({ input: stdin });
  rlIn.on("line", (line) => {
    if (!line.trim()) {
      safeWrite(child.stdin, line + "\n");
      return;
    }

    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      safeWrite(child.stdin, line + "\n");
      return;
    }

    // Reject JSON-RPC batch arrays so MCP_ALLOWED_TOOLS cannot be bypassed.
    if (Array.isArray(msg)) {
      sendError(null, -32600, "JSON-RPC batch requests are not supported");
      return;
    }

    if (!msg || typeof msg !== "object") {
      safeWrite(child.stdin, line + "\n");
      return;
    }

    if (msg.method === "notifications/cancelled") {
      const cancelledKey = idKey(msg.params?.requestId);
      if (cancelledKey !== null) {
        pendingCalls.delete(cancelledKey);
        listToolIds.delete(cancelledKey);
      }
      safeWrite(child.stdin, line + "\n");
      return;
    }

    if (msg.method === "tools/list") {
      const k = idKey(msg.id);
      if (k !== null) {
        listToolIds.set(k, Date.now());
      }
      safeWrite(child.stdin, line + "\n");
      return;
    }

    if (msg.method === "tools/call" && msg.params?.name) {
      const name = String(msg.params.name);
      if (allowedTools.size > 0 && !allowedTools.has(name)) {
        sendError(msg.id, -32601, `Tool disabled: ${name}`);
        return;
      }

      const argsObj =
        msg.params.arguments && typeof msg.params.arguments === "object" && !Array.isArray(msg.params.arguments)
          ? { ...msg.params.arguments }
          : {};
      const callInfo = {
        name,
        reqBytes: Buffer.byteLength(line, "utf8"),
        createdAt: Date.now(),
      };

      let modified = false;
      try {
        if (shim?.preprocessCall) {
          modified = Boolean(shim.preprocessCall(name, argsObj, callInfo));
        }
      } catch (err) {
        sendError(msg.id, -32602, err instanceof Error ? err.message : String(err));
        return;
      }

      const k = idKey(msg.id);
      if (k !== null) {
        pendingCalls.set(k, callInfo);
      }

      if (modified) {
        msg.params.arguments = argsObj;
        safeWrite(child.stdin, JSON.stringify(msg) + "\n");
        return;
      }
    }

    safeWrite(child.stdin, line + "\n");
  });

  rlIn.on("close", () => {
    if (!child.stdin.destroyed) {
      child.stdin.end();
    }
  });

  const rlOut = readline.createInterface({ input: child.stdout });
  rlOut.on("line", (line) => {
    if (!line.trim()) {
      safeWrite(stdout, line + "\n");
      return;
    }

    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      safeWrite(stdout, line + "\n");
      return;
    }

    const k = msg && typeof msg === "object" ? idKey(msg.id) : null;

    if (k !== null && listToolIds.has(k)) {
      listToolIds.delete(k);
      if (Array.isArray(msg.result?.tools)) {
        let tools = msg.result.tools;
        if (allowedTools.size > 0) {
          tools = tools.filter((t) => allowedTools.has(t.name));
        }
        if (shim?.augmentTool) {
          tools = tools.map((t) => shim.augmentTool(t));
        }
        msg.result.tools = tools;
        writeOut(msg);
        return;
      }
      safeWrite(stdout, line + "\n");
      return;
    }

    if (k !== null && pendingCalls.has(k)) {
      const callInfo = pendingCalls.get(k);
      pendingCalls.delete(k);
      if (shim?.postprocessResponse) {
        shim.postprocessResponse(msg, callInfo);
      }
      const outStr = JSON.stringify(msg);
      const isErr = Boolean(msg.error || msg.result?.isError);
      let errNote = "";
      if (isErr && debugErrors) {
        const rawErr =
          msg.error?.message ||
          msg.result?.content?.find((c) => c?.type === "text" && typeof c.text === "string")?.text ||
          "";
        if (rawErr) {
          errNote = ` msg=${JSON.stringify(rawErr.replace(/\s+/g, " ").slice(0, 160))}`;
        }
      }
      logStderr(
        `${new Date().toISOString()} [shim:${shim?.mode || "raw"}] ${callInfo.name} req=${callInfo.reqBytes}B resp=${Buffer.byteLength(outStr, "utf8")}B err=${isErr}${errNote}`
      );
      safeWrite(stdout, outStr + "\n");
      return;
    }

    safeWrite(stdout, line + "\n");
  });

  rlOut.on("close", () => {
    childStdoutClosed = true;
    maybeExit();
  });

  child.on("close", (code, signal) => {
    childExited = true;
    exitCode = code;
    exitSignal = signal;
    process.removeListener("SIGTERM", onSigTerm);
    process.removeListener("SIGINT", onSigInt);
    maybeExit();
  });

  return { child };
}
