# Agent Deployment Guide (`mac-mcp-bridge`)

This file is a deterministic runbook for AI coding agents (**Claude Code, Codex, Cursor, Antigravity, Gemini CLI**, etc.) deploying `mac-mcp-bridge` on a user's macOS machine.

---

## Mandatory Rules for Agents

1. **Never print secrets to chat logs**: Do NOT output the contents of `~/.config/mac-mcp/auth.env` or `~/.config/mac-mcp/cloudflared.token` unless the user explicitly asks to copy the Bearer token into their MCP client or Cloudflare Dashboard.
2. **Never commit secrets or generated configs**: All machine-local secrets and rendered configs live outside this repo in `~/.config/mac-mcp/` (`0700`/`0600`).
3. **Ask before expanding privilege**: Default `--root` is `~/mcp-workspace`. Only pass `--root "$HOME"` if the user explicitly requests full home-directory access. Remind the user that enabling `shell` (`MCP_SHELL_SECURITY_MODE=permissive`) allows arbitrary command execution as their macOS user; offer `--fs-only` if they only need file access.
4. **Keep tool descriptions neutral**: Never add words like `firewall`, `WAF`, `bypass`, `blocked`, or `base64` fallback phrasing to MCP tool descriptions — some hosted models (including Gemini) can enter safety-reasoning loops when tool schemas mention bypassing security controls.

---

## Step 1: Confirm 3 User Preferences Before Installing

Ask the user (briefly, in one message) if not already specified:

1. **Mode**: `local` (`http://127.0.0.1:8765`) or `cloudflare` (public Cloudflare Tunnel + Zero Trust MCP Portal)?
2. **Tool scope**: `fs + shell` (7 tools, full user-level shell access) or `--fs-only` (4 filesystem tools only)?
3. **Allowed root directory**: `~/mcp-workspace` (recommended default) or `$HOME` (full home directory)?
4. *(Only if `cloudflare` mode)*: What hostname will point to the tunnel (e.g. `mac-mcp.example.com`), and do they already have the Cloudflare Tunnel connector token?

---

## Step 2: Check Prerequisites

Run a single shell check:

```bash
uname -m
node -v || true
which uv python3 cloudflared || true
```

Requirements:
- **Node.js `>= 20`**: If missing, ask the user before running `brew install node` (or install via their preferred version manager). Prefer stable paths (`~/.local/share/fnm/aliases/default/bin/node`, `~/.volta/bin/node`, `/opt/homebrew/bin/node`, `/usr/local/bin/node`), **never** ephemeral `fnm_multishells` paths.
- **`uv` or Python `>= 3.12`**: If neither is available, install `uv` (`brew install uv`).
- **`cloudflared`** *(only for `cloudflare` mode)*: `brew install cloudflared`.

---

## Step 3: Clone & Run Non-Interactive Setup

Clone into a stable directory (e.g. `~/mac-mcp-bridge`), **not** `/tmp`:

```bash
git clone https://github.com/Yikai-Liao/mac-mcp-bridge.git ~/mac-mcp-bridge
cd ~/mac-mcp-bridge
```

### Option A — Local-Only Mode

```bash
./bin/mac-mcp setup \
  --mode local \
  --root "$HOME/mcp-workspace" \
  --port 8765 \
  --json
```

Add `--fs-only` if the user chose filesystem-only, or replace `--root` if they explicitly chose another directory.

### Option B — Cloudflare Tunnel + MCP Portal Mode

If the user provides their Cloudflare Tunnel connector token, write it securely (`umask 077`, `chmod 600`) directly to `~/.config/mac-mcp/cloudflared.token` (never pass raw tokens on long-lived command lines):

```bash
mkdir -p ~/.config/mac-mcp && chmod 700 ~/.config/mac-mcp
# Save token to ~/.config/mac-mcp/cloudflared.token with chmod 600
```

Then run:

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

> Always default to `--tunnel-protocol http2` (TCP). Do **not** use `quic` on machines running Clash / FlClash / Surge / Mihomo TUN proxies, because UDP NAT timeouts and FakeIP DNS cause frequent drops.

---

## Step 4: Verify End-to-End Health

Run both the unit tests and live doctor checks:

```bash
./bin/mac-mcp test
./bin/mac-mcp doctor
```

`./bin/mac-mcp doctor` verifies:
- `~/.config/mac-mcp` is `0700` and `auth.env` is `0600`
- LaunchAgent `gui/$(id -u)/local.mac-mcp` is `running`
- Unauthenticated `GET /status` returns **HTTP 401**
- Authenticated `GET /status` shows expected servers as `configured`
- `POST /servers/fs/mcp` `tools/list` returns exactly the 4 allowlisted tools
- `POST /servers/shell/mcp` `tools/list` returns exactly the 3 allowlisted tools, and `shell_execute` with `timeout_seconds: 10` succeeds cleanly
- If `MCP_PUBLIC_HOST` is set, verifies public HTTPS reachability

---

## Step 5: Guide the User Through Cloudflare Portal & Client Connection (If `cloudflare` Mode)

Give the user clear, concise instructions from [`docs/CLOUDFLARE_PORTAL.md`](docs/CLOUDFLARE_PORTAL.md):

1. **Cloudflare Tunnel Public Hostname**: Route `<public-host>` → `http://127.0.0.1:8765`.
2. **Cloudflare Zero Trust → Access → AI Controls → MCP Servers**:
   - Add two HTTP MCP servers:
     - `fs`: `https://<public-host>/servers/fs/mcp`
     - `shell`: `https://<public-host>/servers/shell/mcp` *(omit if `--fs-only`)*
   - Set **Authentication** to **Custom Header / Bearer Token**: `Authorization: Bearer <token from ~/.config/mac-mcp/auth.env>` (tell the user how to copy it safely with `grep MCP_PROXY_AUTH_TOKEN ~/.config/mac-mcp/auth.env | cut -d= -f2- | pbcopy`).
   - Attach an **Allow** Access Policy to **each MCP Server** (e.g., user's email).
   - Click **Sync capabilities** on each server and confirm 4 `fs` tools + 3 `shell` tools appear.
3. **Cloudflare Zero Trust → MCP Portals**:
   - Create a Portal (e.g. `https://portal.example.com/mcp`), attach both MCP servers, and attach an **Allow** Access Policy to the **Portal itself** (missing policies on either the Portal OR the servers causes OAuth/tool errors!).
4. **Preventive Cloudflare WAF Skip Rule** *(recommended)*:
   - In Cloudflare Zone → Security → Security Rules, add a position-1 **Skip** rule matching `http.host in {"<public-host>" "<portal-host>"}` skipping Managed Rules / Bot Fight / Browser Integrity Check so large code payloads in `write_file` / `shell_execute` are never false-positived.
5. **Connect Client (e.g. Gemini Web App)**:
   - Add MCP Server URL `https://<portal-host>/mcp` and complete the OAuth 2.1 sign-in flow.
6. **If the Mac runs a TUN VPN/proxy (Clash / FlClash / Surge / Mihomo)**:
   - Recommend adding `+.argotunnel.com` to `dns.fake-ip-filter` and optionally `DOMAIN-SUFFIX,argotunnel.com,DIRECT` so `cloudflared` gets all 4 Cloudflare edge HA connections instead of 2 FakeIP connections.

---

## Common Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| `cloudflared` logs `timeout: no recent network activity` or `only 2 HA connections` | QUIC (UDP) over TUN/Clash FakeIP proxy | Ensure `--tunnel-protocol http2` is active; add `+.argotunnel.com` to `fake-ip-filter` |
| `cloudflared` logs `dial tcp 198.18.x.x:7844: i/o timeout` after disabling TUN proxy | Running `cloudflared` cached stale FakeIPs (and/or a dead primary DNS blocks refresh) | Run `./bin/mac-mcp restart` after toggling TUN on/off, and verify all nameservers in `scutil --dns` respond cleanly |
| `401 Unauthorized` from Cloudflare Portal | Token mismatch after rotation | Copy token from `~/.config/mac-mcp/auth.env` into Cloudflare MCP Server headers |
| Tool schema changes not reflected in client | Cloudflare caches tool definitions | Click **Sync capabilities** on each server in Cloudflare Zero Trust |
| `Operation not permitted` on Desktop / Documents / Downloads | macOS TCC privacy permissions | Grant Full Disk Access (or folder permission) to the Node binary / Terminal in System Settings → Privacy & Security |
| Client disconnects after ~24 hours idle | Cloudflare MCP Portal 24h session timeout | Re-authenticate the MCP server in the AI client |

---

## Rollback / Uninstall

```bash
./bin/mac-mcp uninstall          # Stop and remove LaunchAgents (keeps ~/.config/mac-mcp)
./bin/mac-mcp uninstall --purge  # Also delete ~/.config/mac-mcp, state, and logs
```
