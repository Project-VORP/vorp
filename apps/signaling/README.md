# @vorp/signaling

WebSocket signaling server for VORP. Handles WebRTC peer discovery, room management, proximity-based user detection ("Flow"), and relays SDP offers/answers/ICE candidates between peers. No file data passes through this server.

Deployed on [Cloudflare Workers](https://workers.cloudflare.com/) as a Durable Object at `wss://vorp-signal.adtyapnda.workers.dev`.

## How It Works

1. Both peers connect to the signaling server over WebSocket and register with a user ID.
2. The sender creates a room and sends a `flow-request` to the target user.
3. The receiver accepts, joins the room, and the server relays the WebRTC handshake.
4. Once ICE negotiation completes, the P2P DataChannel is established and the signaling server is no longer involved.

## Message Protocol

All messages are JSON (`{ type, ...payload }`).

### Client → Server

| Type | Payload | Description |
|---|---|---|
| `register` | `userId, username, tag, discovery, friendIds, lat, lng` | Register presence; evicts any existing session for the same user |
| `get-nearby` | — | Request list of users within 500 m who have discovery enabled |
| `flow-request` | `toUserId, roomId, senderName, senderId, fileName, fileSize, mimeType` | Send a file transfer invitation to another user |
| `flow-accept` | `toUserId, roomId` | Accept an incoming flow request |
| `flow-decline` | `toUserId, roomId` | Decline an incoming flow request |
| `flow-cancel` | `toUserId, roomId` | Cancel a pending outgoing request |
| `flow-block` | `targetUserId` | Block a user from sending requests |
| `flow-unblock` | `targetUserId` | Remove a block |
| `create-room` | `roomId` | Create a new signaling room (sender side) |
| `join-room` | `roomId` | Join an existing room (receiver side) |
| `offer` | `sdp` | Forward SDP offer to the other peer in the room |
| `answer` | `sdp` | Forward SDP answer to the other peer in the room |
| `ice-candidate` | `candidate` | Forward an ICE candidate to the other peer |
| `ping` | — | Keepalive ping; server replies with `pong` |

### Server → Client

| Type | Payload | Description |
|---|---|---|
| `registered` | `userId` | Confirms successful registration |
| `nearby-users` | `users[]`, `noLocation?` | List of nearby online users |
| `flow-request` | `roomId, senderName, senderId, fileName, fileSize, mimeType` | Incoming transfer request |
| `flow-delivered` | `roomId` | Confirms the request was delivered to the target |
| `flow-accepted` | `roomId` | Target accepted the request |
| `flow-declined` | `roomId` | Target declined the request |
| `flow-cancelled` | `roomId` | Sender cancelled the request |
| `flow-blocked` | `targetUserId` | Confirms a block was applied |
| `flow-error` | `reason, message` | Flow could not be delivered (`offline`, `blocked`, `rate-limited`) |
| `room-created` | `roomId` | Room successfully created |
| `room-joined` | `roomId` | Successfully joined a room |
| `peer-joined` | — | The other peer joined the room (sent to the creator) |
| `peer-disconnected` | — | The other peer disconnected mid-session |
| `evicted` | — | Another session for the same user connected; this connection is being closed |
| `offer` / `answer` / `ice-candidate` | _(passthrough)_ | Forwarded directly from the other peer |
| `pong` | — | Response to a `ping` |
| `error` | `message` | Protocol error |

## Proximity / Flow

Users who register with `lat`/`lng` can call `get-nearby` to discover other online users within 500 m. Discovery respects three visibility modes:

- `everyone` — visible to all nearby users
- `connections` — visible only to users in the caller's `friendIds` list
- `hidden` — never appears in nearby results

Rate limiting: a user can send at most 10 `flow-request` messages per minute.

## Ping Heartbeat

Cloudflare's edge network can also drop idle WebSockets. The desktop client sends a `{ type: "ping" }` message every 8 seconds to keep the connection alive — server-side it's a no-op, no `pong` is needed.

## Pending Message Queue

If a sender fires `flow-request` / `flow-accept` / `flow-decline` while the recipient is mid-reconnect or briefly offline, the Durable Object queues the message under `pending:<userId>` in `ctx.storage`. On the recipient's next `register` the queue is flushed. Entries are dedup'd by `msgId`, capped at 50 per user, and TTL'd at 5 minutes via an alarm-scheduled sweep.

## Prestage delivery ack

`prestage-ack` `{ toUserId, hash, ok, error? }` goes from the receiver to the sender once a prestaged file has been put back together (or failed). The server relays it as `{ type: "prestage-ack", fromUserId, fromUsername, hash, ok, error? }` with the sender fields taken from the verified session. It goes to friends only and is never queued for someone who is offline.

## Sharding (`SIGNAL_SHARDS`)

Each user has one home Durable Object, `u:<fnv1a(userId) % N>`. Their socket, friend/block lists, offline queue, rate limits and the rooms they create all live there. A message to another user goes to that user's home shard over an internal call (`/__internal/rpc`, which the Worker never exposes), and the friendship and block checks run on that side. A join or offer from a user whose shard doesn't host the room is passed on to the room creator's shard.

- Unset or `1` means a single object called `global`, which is how it worked before sharding.
- With N > 1 the Worker routes an upgrade by its `?uid=<userId>` query (new desktop builds send it). A connection without `uid` (older builds) is bridged: the Worker holds the socket, reads the first `register` frame, and pipes it to the right shard. If the verified user belongs to a different shard than the one the socket landed on, the socket is closed with code 4012.
- `/health`, `/debug` and `/broadcast` ask every shard and add the results together. The per-IP connection cap applies per shard.
- When the API can't be reached, a locally verified token is still refused if its `tokenVersion` is older than the newest one the API has confirmed for that user, so a password change still signs old devices out.

## Running Locally

```bash
cd apps/signaling
pnpm dev   # wrangler dev
```

## Deploying

```bash
cd apps/signaling
pnpm deploy  # wrangler deploy
```

Wrangler config in `wrangler.toml` declares the `SignalingServer` Durable Object binding. The `/health` endpoint returns `{ status, users, rooms, userIds }` and `/debug` lists every connected socket.
