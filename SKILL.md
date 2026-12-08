---
name: mac-mcp-bridge
description: Install, configure, verify, or troubleshoot a hardened macOS filesystem + shell Streamable HTTP MCP gateway (local-only or Cloudflare Tunnel + Zero Trust MCP Portal for Gemini Web App, Claude, etc.). Use when a user wants to expose their Mac's files and shell as an MCP server, set up mac-mcp-bridge, or debug Cloudflare Tunnel / MCP Portal connectivity.
---

# mac-mcp-bridge Deployment Skill

Deploy and verify [Yikai-Liao/mac-mcp-bridge](https://github.com/Yikai-Liao/mac-mcp-bridge) on macOS with minimal friction and strong security defaults.

## Mandatory Safety Rules

1. **Never print secrets**: Never echo `~/.config/mac-mcp/auth.env` or `~/.config/mac-mcp/cloudflared.token` into chat unless the user explicitly asks to copy the Bearer token.
2. **Never commit secrets**: All secrets and generated runtime configs stay outside the git repo in `~/.config/mac-mcp/` (`0700`/`0600`).
3. **Confirm privilege scope first**: Default root is `~/mcp-workspace`. Only pass `--root "$HOME"` when explicitly requested. Warn the user that enabling `shell` grants full user-level shell execution; offer `--fs-only` if they only need file access.
4. **Keep MCP tool descriptions neutral**: Never insert words like `firewall`, `WAF`, `bypass`, `blocked`, or `base64` fallback wording into tool schemas.

## Step 1: Ask the User 3 Quick Questions

Before running setup, confirm:
1. **Mode**: `local` (`http://127.0.0.1:8765`) or `cloudflare` (public Cloudflare Tunnel + Zero Trust MCP Portal)?
2. **Tools**: `fs + shell` (7 tools) or `--fs-only` (4 filesystem tools only)?
3. **Allowed root directory**: `~/mcp-workspace` (recommended default) or `$HOME`?
4. *(If `cloudflare`)*: Public tunnel hostname (e.g. `mac-mcp.example.com`) and whether they already have the Cloudflare Tunnel connector token.

## Step 2: Check Prerequisites

```bash
uname -m
node -v || true
which uv python3 cloudflared || true
```

- Requires **Node.js `>= 20`** (prefer stable paths: `~/.local/share/fnm/aliases/default/bin/node`, `~/.volta/bin/node`, `/opt/homebrew/bin/node`, `/usr/local/bin/node`; never ephemeral `fnm_multishells`).
- Requires **`uv`** (`brew install uv`) or **Python `3.12`/`3.13`**.
- Requires **`cloudflared`** (`brew install cloudflared`) only in `cloudflare` mode.

## Step 3: Clone & Run Non-Interactive Setup

```bash
git clone https://github.com/Yikai-Liao/mac-mcp-bridge.git ~/mac-mcp-bridge
cd ~/mac-mcp-bridge
```

**Local-only mode:**
```bash
./bin/mac-mcp setup \
  --mode local \
  --root "$HOME/mcp-workspace" \
  --port 8765 \
  --json
```
*(Add `--fs-only` for filesystem-only mode.)*

**Cloudflare Tunnel mode:**
Save the user's Cloudflare Tunnel connector token with `chmod 600` to `~/.config/mac-mcp/cloudflared.token`, then run:
```bash
./bin/mac-mcp setup \
  --mode cloudflare \
  --root "$HOME/mcp-workspace" \
  --port 8765 \
  --public-host "mac-mcp.example.com" \
  --tunnel-protocol http2 \
  --tunnel-loglevel warn \
  --json
```

> Always default to `--tunnel-protocol http2` (TCP) rather than `quic` (UDP), which drops packets over Clash / Surge / Mihomo TUN proxies.

## Step 4: Verify End-to-End

```bash
./bin/mac-mcp test
./bin/mac-mcp doctor
```

Confirm all unit tests pass and `doctor` reports `[PASS]` for permissions (`0700`/`0600`), unauthenticated `401`, authenticated `/status 200`, `fs` (4 tools), and `shell` (3 tools + `shell_execute(timeout_seconds=10)`).

## Step 5: Cloudflare Zero Trust MCP Portal Checklist (If `cloudflare` Mode)

Guide the user through [`docs/CLOUDFLARE_PORTAL.md`](https://github.com/Yikai-Liao/mac-mcp-bridge/blob/main/docs/CLOUDFLARE_PORTAL.md):
1. **Tunnel Public Hostname**: `<public-host>` → `http://127.0.0.1:8765`.
2. **Copy Bearer Token to clipboard**:
   `grep '^MCP_PROXY_AUTH_TOKEN=' ~/.config/mac-mcp/auth.env | cut -d= -f2- | pbcopy`
3. **Zero Trust → Access → AI Controls → MCP Servers**:
   - Add `fs` (`https://<public-host>/servers/fs/mcp`) and `shell` (`https://<public-host>/servers/shell/mcp`).
   - Auth header: `Authorization: Bearer <token>`.
   - Attach an **Allow** Access Policy to **each server** and click **Sync capabilities**.
4. **Zero Trust → MCP Portals**:
   - Create portal `https://<portal-host>/mcp`, attach both servers, and add an **Allow** Access Policy on the **Portal itself**.
5. **Preventive WAF Skip Rule** (Zone → Security → Security Rules, Position 1):
   - Match `(http.host in {"<public-host>" "<portal-host>"})` → Action `Skip` (Managed Rules / Bot Fight / Browser Integrity Check).
6. **Connect AI client** (e.g. Gemini Web App): Add `https://<portal-host>/mcp` and complete OAuth 2.1 login.
7. **TUN/VPN users (Clash / FlClash / Surge / Mihomo)**:
   - Add `+.argotunnel.com` to `dns.fake-ip-filter` (and optionally `DOMAIN-SUFFIX,argotunnel.com,DIRECT`).
   - Run `./bin/mac-mcp restart` whenever toggling TUN mode on/off so `cloudflared` flushes stale `198.18.x.x` FakeIPs.

## Useful Commands

```bash
./bin/mac-mcp status              # Check LaunchAgent status
./bin/mac-mcp logs 80             # Tail MCP and tunnel logs
./bin/mac-mcp restart             # Restart LaunchAgents
./bin/mac-mcp rotate-token        # Rotate Bearer token
./bin/mac-mcp uninstall [--purge] # Cleanly remove LaunchAgents (and optionally config/logs)
```
