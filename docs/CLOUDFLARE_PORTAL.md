# Cloudflare Tunnel & Zero Trust MCP Portal Guide

This guide connects your local `mac-mcp-bridge` (`http://127.0.0.1:8765`) to remote MCP clients (such as **Gemini Web App**, **Claude**, etc.) using **Cloudflare Tunnel** and **Cloudflare Zero Trust MCP Portal (OAuth 2.1)**.

---

## 1. Create a Remotely-Managed Cloudflare Tunnel

1. Open **Cloudflare Zero Trust** → **Networks** → **Tunnels** → **Create a tunnel** → **Cloudflared**.
2. Name the tunnel (e.g. `mac-mcp`) and copy the **connector token** (the long base64 string after `--token`).
3. Save the token securely on your Mac (never commit it to git):
   ```bash
   mkdir -p ~/.config/mac-mcp && chmod 700 ~/.config/mac-mcp
   umask 077
   pbpaste > ~/.config/mac-mcp/cloudflared.token
   chmod 600 ~/.config/mac-mcp/cloudflared.token
   ```
4. Under the tunnel's **Public Hostname** tab, add a route:
   - **Subdomain / Domain**: e.g. `mac-mcp.example.com`
   - **Service**: `HTTP` → `127.0.0.1:8765`
5. Run setup on your Mac:
   ```bash
   ./bin/mac-mcp setup \
     --mode cloudflare \
     --public-host mac-mcp.example.com \
     --tunnel-protocol http2
   ./bin/mac-mcp doctor
   ```

---

## 2. Register MCP Servers in Cloudflare Zero Trust

1. Copy your local Bearer token to the clipboard (without printing it to terminal history):
   ```bash
   grep '^MCP_PROXY_AUTH_TOKEN=' ~/.config/mac-mcp/auth.env | cut -d= -f2- | pbcopy
   ```
2. Open **Cloudflare Zero Trust** → **Access** → **AI Controls** → **MCP Servers** → **Add MCP Server**.
3. Create **`mac-fs`**:
   - **URL**: `https://mac-mcp.example.com/servers/fs/mcp`
   - **Authentication**: Custom Header → `Authorization: Bearer <paste token>`
   - **Access Policy**: Add an **Allow** rule matching your email (or identity group).
4. *(Skip if you used `--fs-only`)* Create **`mac-shell`**:
   - **URL**: `https://mac-mcp.example.com/servers/shell/mcp`
   - **Authentication**: Custom Header → `Authorization: Bearer <paste token>`
   - **Access Policy**: Add an **Allow** rule matching your email.
5. Click **Sync capabilities** on both servers and verify:
   - `mac-fs`: 4 tools (`read_text_file`, `write_file`, `append_file`, `edit_file`)
   - `mac-shell`: 3 tools (`shell_execute`, `process_get_execution`, `read_execution_output`)

> **Important**: Whenever you change tool names, parameters, or descriptions in the future, you must click **Sync capabilities** again in Cloudflare.

---

## 3. Create the Aggregated MCP Portal

1. Open **Cloudflare Zero Trust** → **Access** → **AI Controls** → **MCP Portals** → **Create MCP Portal**.
2. Choose a portal hostname (e.g. `portal.example.com`, giving endpoint `https://portal.example.com/mcp`).
3. Attach `mac-fs` (and `mac-shell`).
4. **Add an Allow Access Policy on the Portal itself** (matching your email).
   - *Common pitfall*: Cloudflare requires Allow policies on **both** the Portal **and** each underlying MCP Server. Missing either one causes silent auth/tool failures.

---

## 4. Connect Your AI Client (e.g. Gemini Web App)

1. In Gemini Web App (or any Streamable HTTP + OAuth 2.1 MCP client), add a new MCP server:
   - **URL**: `https://portal.example.com/mcp`
2. Complete the Cloudflare Access OAuth login prompt.
3. Note: Cloudflare MCP Portal enforces a **60-second upstream tool timeout** (handled automatically by our 45s adaptive timeout guard) and a **24-hour session inactivity timeout** (re-authenticate in your client if disconnected after 24h idle).

---

## 5. Production Hardening Tips (Battle-Tested)

### A. Add a Preventive Cloudflare WAF Skip Rule

When agents call `write_file` or `shell_execute` with source code or shell scripts, Cloudflare Managed WAF / Bot Fight Mode / Browser Integrity Check can occasionally false-positive on code payloads.

In **Cloudflare Dashboard → Your Zone → Security → Security Rules → Create rule** (Position 1):
- **Expression**:
  ```text
  (http.host in {"mac-mcp.example.com" "portal.example.com"})
  ```
- **Action**: `Skip`
- **Skip**: All remaining custom rules, All managed rules, Browser Integrity Check, Security Level / Bot Fight (keep Access/Zero Trust active — WAF Skip does **not** bypass Zero Trust Access or your local Bearer Token).

### B. Mac Running Clash / FlClash / Surge / Mihomo (TUN + FakeIP)

If your Mac runs a TUN-mode proxy:
1. **Keep `--protocol http2` (default in `mac-mcp-bridge`)**: QUIC (UDP 7844) over TUN proxy nodes frequently suffers UDP NAT timeouts and packet drops (`timeout: no recent network activity`).
2. **Restore all 4 Cloudflare HA connections**: FakeIP DNS typically returns only 2 fake IPs for `region1/region2.v2.argotunnel.com`, forcing `cloudflared` from 4 HA connections down to 2. Add to your proxy config:
   - `dns.fake-ip-filter`: add `+.argotunnel.com`
   - Routing rule (optional, if your ISP reaches Cloudflare TCP 7844 directly): `DOMAIN-SUFFIX,argotunnel.com,DIRECT`
   - Then run `./bin/mac-mcp restart` and verify `readyConnections: 4`.
3. **After toggling TUN mode on or off**: Always run `./bin/mac-mcp restart` so `cloudflared` flushes any cached `198.18.x.x` FakeIPs and re-resolves real Cloudflare edge IPs. Also check `scutil --dns` to ensure no dead/unreachable primary nameserver is blocking `cloudflared`'s DNS refresh.

### C. Expected Log Noise (`stream canceled by remote`)

In `--stateless` mode, Cloudflare MCP Portal opens a standalone `GET /mcp` SSE stream and cancels it after each tool call finishes. At `info` log level, `cloudflared` logs `stream N canceled by remote with error code 0` on every call — this is benign. `mac-mcp-bridge` defaults to `--tunnel-loglevel warn` to keep logs compact.
