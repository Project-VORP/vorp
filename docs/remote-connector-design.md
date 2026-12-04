# VORP Remote Connector: browser AIs get the file superpower

**Status: designed, not built. Build window: after YC submission.**
Everything below reuses parts that are already shipped and field-verified.

## The problem
claude.ai (and every browser AI) cannot call localhost: browser security,
not our gap. The local bridge (`bridge.rs`, shipped v0.9.16) covers desktop
AI apps via HTTP + MCP stdio. Browser AIs need a cloud-reachable endpoint.

## The shape
A remote MCP endpoint on the existing Cloudflare worker, relaying to the
user's running app over the signaling channel their invites already ride.

```
claude.ai (connector, remote MCP over streamable HTTP)
   -> workers/api: /mcp endpoint, authenticated per user
   -> signaling worker: relay frame to the user's registered app WS
   -> desktop app: SAME bridge-request handler that serves the local door
   -> result rides back up the chain
```

## What exists already
- The app-side executor: the `bridge-request` -> `bridge_respond` relay in
  App.tsx does friends lookup + real sends today. The remote path only
  needs a second event source feeding the same handler.
- The transport: the signaling worker holds a live WS per online app and
  already queues for offline users.
- The tools: vorp_peers / vorp_send_file schemas exist in vorp-mcp.mjs;
  the remote endpoint serves the same tool list.

## What must be built
1. **Auth binding**: a per-user connector key (minted in Settings, shown
   once, stored hashed in the users table). The /mcp endpoint maps
   key -> userId. Never accept a bare userId: the signaling identity is
   spoofable today and the connector must not inherit that.
2. **Worker relay frames**: new signaling message pair
   `bridge-remote-request` / `bridge-remote-response` routed to the
   user's registered connection, 30s timeout, no worker state.
3. **App consent surface**: first remote command per session pops an
   in-app confirmation ("claude.ai wants to send report.pdf to ahzam:
   Allow / Always for this session / Deny"). Local bridge trusts the
   machine; remote must not trust the internet.
4. **Offline answer**: app not connected -> the tool call returns a clean
   "VORP isn't running on your computer" so the browser AI can say so.

## Explicitly out of scope
- Sends initiated while the user's app is offline (the file lives on
  their disk; nothing can send it).
- Any third party triggering sends: the key authorizes the OWNER's AI to
  use the OWNER's app, nothing else.
