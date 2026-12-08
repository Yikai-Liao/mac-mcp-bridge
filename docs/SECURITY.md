# Security & Threat Model

Read this carefully before exposing a personal macOS machine to any remote AI client.

---

## 1. Threat Model & Capability Scope

| Mode | Capabilities Exposed | Containment |
|---|---|---|
| `--fs-only` | `read_text_file`, `write_file`, `append_file`, `edit_file` | Strictly bounded to `--root` (default `~/mcp-workspace`) by `@modelcontextprotocol/server-filesystem` |
| Default (`fs` + `shell`) | Above + `shell_execute`, `process_get_execution`, `read_execution_output` | **Full macOS user-level execution.** `MCP_SHELL_SECURITY_MODE=permissive` is required so compound shell commands do not fail with `Sampling not supported` on headless gateways. Restricting `fs` to a subfolder does **not** restrict `shell`. |

### Practical Recommendations
- Start with `--fs-only` if you only need an AI client to read/edit files.
- If you enable `shell`, treat the MCP endpoint as equivalent to **SSH access to your Mac user account**:
  - Protect it with **both** the local Bearer Token **and** Cloudflare Zero Trust Access (OAuth 2.1 with email/SSO/MFA).
  - Never disable Bearer authentication or bind `mcp-proxy` to `0.0.0.0`.
  - Consider using a dedicated macOS user account if you want OS-level isolation from your primary keychain/SSH keys.

---

## 2. Built-In Hardening Controls

1. **Loopback-only listener**: `mcp-proxy` binds to `127.0.0.1` only.
2. **Constant-time Bearer authentication**: Every route (`/servers/*/mcp`, `/status`, `/healthz`) requires `Authorization: Bearer <token>` validated with `hmac.compare_digest`.
3. **Host / DNS-rebinding protection**: `mcp-proxy` rejects unexpected `Host` headers (`421`) and defaults to **empty CORS (`--allow-origin`)** unless explicitly configured.
4. **Secret isolation**:
   - Secrets live outside the git repository in `~/.config/mac-mcp/` (`chmod 700`): `auth.env` (`chmod 600`) and optional `cloudflared.token` (`chmod 600`).
   - `scripts/start-mcp.sh` parses `config.env` and `auth.env` via a strict key-value loop (never `source`), exports only an explicit allowlist of standard shell env vars, and `mcp-proxy` strips `MCP_PROXY_AUTH_TOKEN` before spawning stdio children.
   - `cloudflared` reads its token via `--token-file` so it never appears in `ps aux`.
5. **Fail-closed tool allowlist & batch rejection**:
   - Both `fs` and `shell` enforce `MCP_ALLOWED_TOOLS` in `src/lib/stdio-proxy.mjs` (not just upstream denylists).
   - JSON-RPC batch arrays are rejected with `-32600` so callers cannot smuggle disallowed tool calls inside a batch.
6. **Owner-only logs & temp files**:
   - `start-mcp.sh` runs with `umask 077`, sets `/tmp/mcp-shell-files` to `0700`, sweeps temp output files older than 24h, and keeps `mcp-shell-server` logs inside `~/.local/state/mac-mcp/logs/`.
   - Error message snippets are omitted from stderr logs unless `MCP_SHIM_DEBUG=1` is explicitly enabled.

---

## 3. Token Rotation

To rotate `MCP_PROXY_AUTH_TOKEN` at any time:

```bash
./bin/mac-mcp rotate-token
```

If using Cloudflare Zero Trust MCP Servers, copy the new token and update the `Authorization: Bearer ...` header on each server:

```bash
grep '^MCP_PROXY_AUTH_TOKEN=' ~/.config/mac-mcp/auth.env | cut -d= -f2- | pbcopy
```

---

## 4. macOS TCC Permissions

macOS restricts background LaunchAgents from accessing protected folders (`~/Desktop`, `~/Documents`, `~/Downloads`, iCloud Drive) unless granted permission. If `read_text_file` or `shell_execute` returns `Operation not permitted` on those folders, grant access in **System Settings → Privacy & Security → Files and Folders** (or **Full Disk Access**) for the Node binary listed in `~/.config/mac-mcp/config.env` (`NODE_BIN`). Using `~/mcp-workspace` avoids TCC prompts entirely.
