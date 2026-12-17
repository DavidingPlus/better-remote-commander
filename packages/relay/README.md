# brc-relay

Relay server for **Better Remote Commander** — the self-hosted bridge between AI clients (Claude, ChatGPT) and your
machines running [`brc-agent`](https://www.npmjs.com/package/brc-agent). One process, SQLite, your domain.

Doors it exposes:
- `/mcp` — remote MCP (Streamable HTTP) with OAuth 2.0 (PKCE, dynamic client registration) or API-key bearer auth
- `/admin`, `/device/verify`, `/auth/clients`, `/auth/apikeys` — browser dashboard: pair / pause / remove devices, OAuth clients, API keys, audit log
- `/ws` — agent WebSocket (agents connect outbound; nothing to open on their side)

## Install & run

```bash
npm i -g brc-relay
PUBLIC_URL=https://brc.example.com BRC_ADMIN_PASSWORD=change-me BRC_SESSION_SECRET=random-string TRUST_PROXY=loopback brc-relay
```
Put it behind any HTTPS reverse proxy or tunnel that forwards WebSockets (Caddy, nginx, Cloudflare Tunnel, ngrok).
Use `TRUST_PROXY=loopback` when the proxy connects over loopback, or specify its IP address or subnet.
Docker Compose profiles for VPS / Cloudflare Tunnel / ngrok are in the repository.

## Configuration

| Env | Meaning |
|---|---|
| `PUBLIC_URL` | public base URL with an optional deployment path; drives the OAuth issuer, browser links, and agent URLs |
| `PORT`, `HOST` | listen address (default 3000 / 0.0.0.0) |
| `TRUST_PROXY` | trusted proxy address or subnet, such as `loopback` for a same-host proxy. The legacy `true`/`1` settings trust all proxies |
| `BRC_ADMIN_USER`, `BRC_ADMIN_PASSWORD` | dashboard login (single-user) |
| `BRC_SESSION_SECRET` | cookie signing secret |
| `BRC_DB` | SQLite file (default `data/relay.sqlite`) |

For a subpath such as `https://brc.example.com/relay`, forward requests under `/relay/` to the
upstream with that prefix stripped, including the WebSocket upgrade. Forward the exact public
discovery paths `/.well-known/oauth-authorization-server/relay` and
`/.well-known/oauth-protected-resource/relay/mcp` to the relay's existing metadata endpoints. See the
[Nginx example](https://github.com/DavidingPlus/better-remote-commander/blob/master/deploy/nginx-subpath.conf)
for the mappings. The agent uses the public base URL, and MCP clients use that URL with `/mcp` appended.

## Connect clients

- **Claude**: Settings → Connectors → add `https://brc.example.com/mcp` → sign in → Allow
- **ChatGPT (MCP)**: same URL as a connector

Full docs: https://github.com/shahidx0x/better-remote-commander · License MIT.
