# mac-mcp-bridge

Expose a minimal, battle-tested **macOS filesystem + shell MCP** setup over **Streamable HTTP** (`127.0.0.1:8765`), ready for local clients or remote web AI clients (such as **Gemini Web App**, **Claude**, or any OAuth/StreamableHTTP MCP client) via **Cloudflare Tunnel + Cloudflare Zero Trust MCP Portal**.

> **Zero custom MCP server rewrites**: wraps off-the-shelf `@modelcontextprotocol/server-filesystem` and `@mako10k/mcp-shell-server` behind `mcp-proxy` with a small, unit-tested stdio shim that fixes real-world payload truncation, gateway timeouts, and schema bloat.

---

## 1-Step Setup with an AI Coding Agent

Just paste this repository link into **Claude Code, Codex, Cursor, Antigravity, or Gemini CLI** and tell your agent:

**English:**
> Follow `AGENTS.md` in `https://github.com/Yikai-Liao/mac-mcp-bridge` to install and verify `mac-mcp-bridge` on my Mac. Ask me first whether I want local-only or Cloudflare Tunnel + MCP Portal mode, and which root directory to expose.

**中文：**
> 请按照 `https://github.com/Yikai-Liao/mac-mcp-bridge` 中的 `AGENTS.md` 帮我在本机 Mac 上部署并验证 `mac-mcp-bridge`。动手前先问我：只要本地模式还是接 Cloudflare Tunnel + MCP Portal、允许访问哪个目录（默认 `~/mcp-workspace`），以及是否需要 shell 工具。

Agents automatically read [`AGENTS.md`](AGENTS.md) for deterministic, non-interactive installation (`./bin/mac-mcp setup ... --json`) and end-to-end smoke testing (`./bin/mac-mcp doctor`).

---

## Security Warning (Read First)

- Enabling the `shell` server (`MCP_SHELL_SECURITY_MODE=permissive`) grants **arbitrary shell command execution as your macOS user**. Restricting the `fs` server to a subfolder does **not** sandbox `shell`.
- By default, `setup.sh` sets the root directory to `~/mcp-workspace` and binds strictly to `127.0.0.1:8765` with a randomly generated **Bearer Token** (`~/.config/mac-mcp/auth.env`, `chmod 600`).
- If you do **not** need remote shell execution, pass `--fs-only` to expose only the 4 filesystem tools.
- Never expose `mcp-proxy` directly to the internet without both the Bearer Token **and** an edge authentication layer (such as **Cloudflare Zero Trust Access / MCP Portal OAuth 2.1**).
- See [`docs/SECURITY.md`](docs/SECURITY.md) for the full threat model and hardening checklist.

---

## Architecture

```text
Remote AI Client (e.g. Gemini Web App / Claude)
   │  OAuth 2.1 + Streamable HTTP
   ▼
Cloudflare Zero Trust MCP Portal  (e.g. https://portal.example.com/mcp)
   │  Authorization: Bearer <token>
   ▼
Cloudflare Tunnel (cloudflared --protocol http2, LaunchAgent)
   │  http://127.0.0.1:8765
   ▼
mcp-proxy (--stateless, loopback-only, Bearer auth + Host validation)
   ├── /servers/fs/mcp    ──► filter-stdio.mjs (fs)    ──► @modelcontextprotocol/server-filesystem (4 tools)
   └── /servers/shell/mcp ──► filter-stdio.mjs (shell) ──► @mako10k/mcp-shell-server (3 tools)
```

### Exposed Tool Surface (7 Tools Total)

| Server | Tools (Strict Allowlist) |
|---|---|
| `fs` (`/servers/fs/mcp`) | `read_text_file`, `write_file`, `append_file`, `edit_file` |
| `shell` (`/servers/shell/mcp`) | `shell_execute`, `process_get_execution`, `read_execution_output` |

### Why This Bridge Exists (Problems Solved)

1. **Eliminates silent 1,000-char shell truncation**: Upstream `@mako10k/mcp-shell-server@2.8.1` clips `stdout`/`stderr` at 1,000 chars without notice. `scripts/patch-shell.mjs` (run at `npm postinstall`) raises the inline cap to 16,000 chars (`MCP_SHELL_INLINE_MAX_CHARS`) and appends a clear `read_execution_output(output_id)` hint.
2. **Cuts filesystem response payloads by 50%**: Strips duplicate `structuredContent` and `outputSchema` from `@modelcontextprotocol/server-filesystem`, adds 1-based `start_line`/`end_line`/`max_chars` paging, and enables chunked writes (`write_file` + `append_file`).
3. **Avoids 60s gateway timeouts & parameter validation errors**: Automatically converts long `foreground` commands (>45s) into `adaptive` background mode and clamps `foreground_timeout_seconds <= timeout_seconds` (preventing upstream validation errors when `timeout_seconds < 20`).
4. **JSON-safe response truncation**: Caps oversized shell JSON responses at 36,000 chars while always preserving valid JSON and `output_id`.
5. **Reliable over TUN/VPN proxies**: Defaults `cloudflared` to `--protocol http2` (TCP) instead of QUIC (UDP), preventing UDP NAT drops and packet loss on machines running Clash / Surge / Mihomo TUN proxies.
6. **Clean host hygiene**: Keeps secrets outside git in `~/.config/mac-mcp/` (`0700`/`0600`), isolates `mcp-shell-server` logs into `~/.local/state/mac-mcp/logs/`, enforces strict JSON-RPC batch rejection + tool allowlists, and sweeps orphaned `/tmp/mcp-shell-files/output/` temp files older than 24 hours.

---

## Manual Quickstart (macOS)

### Prerequisites

- macOS (Apple Silicon or Intel)
- Node.js `>= 20` (`brew install node` or `fnm` / `volta`)
- `uv` (`brew install uv`) or Python `>= 3.12`
- Optional (for remote access): `cloudflared` (`brew install cloudflared`) + a domain on Cloudflare

### Local-Only Mode (30 seconds)

```bash
git clone https://github.com/Yikai-Liao/mac-mcp-bridge.git ~/mac-mcp-bridge
cd ~/mac-mcp-bridge

# Default: exposes ~/mcp-workspace with fs + shell on http://127.0.0.1:8765
./bin/mac-mcp setup --mode local

# Verify health, auth enforcement (401 vs 200), and MCP tools
./bin/mac-mcp doctor
```

Want filesystem-only (no shell execution)?

```bash
./bin/mac-mcp setup --mode local --fs-only
```

Want full `$HOME` access (read [`docs/SECURITY.md`](docs/SECURITY.md) first)?

```bash
./bin/mac-mcp setup --mode local --root "$HOME"
```

### Cloudflare Tunnel + MCP Portal Mode

Follow [`docs/CLOUDFLARE_PORTAL.md`](docs/CLOUDFLARE_PORTAL.md) to create a remotely-managed Cloudflare Tunnel and save its connector token, then run:

```bash
./bin/mac-mcp setup \
  --mode cloudflare \
  --public-host mac-mcp.example.com \
  --tunnel-token-file /path/to/tunnel.token

./bin/mac-mcp doctor
```

---

## Management Commands

```bash
./bin/mac-mcp status          # Show LaunchAgent status
./bin/mac-mcp doctor          # Run full auth + JSON-RPC smoke tests
./bin/mac-mcp logs 80         # Tail MCP and tunnel logs
./bin/mac-mcp restart         # Restart LaunchAgents
./bin/mac-mcp rotate-token    # Rotate Bearer token (update Cloudflare MCP Servers afterward)
./bin/mac-mcp test            # Run unit tests (node --test)
./bin/mac-mcp uninstall       # Remove LaunchAgents (add --purge to delete ~/.config/mac-mcp)
```

---

## Documentation

- [`AGENTS.md`](AGENTS.md) — Step-by-step non-interactive runbook for AI coding agents
- [`docs/CLOUDFLARE_PORTAL.md`](docs/CLOUDFLARE_PORTAL.md) — Cloudflare Tunnel, Zero Trust MCP Portal, Gemini Web App setup & troubleshooting (including WAF Skip rule and Clash/TUN tips)
- [`docs/SECURITY.md`](docs/SECURITY.md) — Threat model, secret storage, token rotation, and macOS TCC permissions
