# @vorp/core

Shared P2P transfer logic for VORP. Framework-agnostic TypeScript — works in browsers, Tauri WebViews, and Node 20+. Consumed by `@vorp/desktop` as a workspace dependency.

## Build

```bash
pnpm build        # tsc → dist/
pnpm dev          # tsc --watch
```

Output is ESM (`dist/index.js`) with bundled type declarations (`dist/index.d.ts`).

## Modules

### `transfer` — `sendFile` / `receiveFile`

The top-level transfer API. Operates over `RTCDataChannel` arrays.

**Wire format**

```
Channel 0 ("vorp-control"):  JSON control messages
  { type: "meta", file: FileMetadata, key: string }   ← AES key + file info
  { type: "done" }                                     ← all chunks sent

Channels 1..N ("vorp-data-N"):  raw binary frames
  [ 4 bytes big-endian chunk index ][ AES-GCM encrypted chunk ]
```

The sender distributes chunks across data channels in round-robin order. The receiver decrypts and reorders by chunk index, then reassembles.

**Key types**

```ts
interface FileMetadata {
  name: string;
  size: number;
  mimeType: string;
  chunkCount: number;
  chunkSize: number;
  channelCount: number;
}

interface TransferProgress {
  chunksCompleted: number;
  totalChunks: number;
  bytesTransferred: number;
  totalBytes: number;
  percent: number;
}

sendFile(opts: SendOptions): Promise<SendResult>
receiveFile(opts: ReceiveOptions): Promise<ReceiveResult>
```

### `chunker` — chunk math

```ts
optimalChunkSize(fileSize: number): number   // 64 KB < 1 MB, 256 KB otherwise
optimalParallelism(fileSize: number): number // 1 / 3 / 5 / 8 channels by file size
getChunkCount(fileSize, chunkSize): number
sliceChunk(data, index, chunkSize): { chunk, meta: ChunkMeta }
reassemble(chunks: ArrayBuffer[], totalSize: number): ArrayBuffer
```

Chunk sizes are capped at 256 KB to stay within browser SCTP message size limits (encrypted chunk + 4-byte header).

### `crypto` — AES-256-GCM

Thin wrapper around the Web Crypto API.

```ts
generateKey(): Promise<CryptoKey>
exportKey(key): Promise<string>      // base64-encoded raw key
importKey(base64): Promise<CryptoKey>
encrypt(data: ArrayBuffer, key): Promise<ArrayBuffer>   // prepends 12-byte IV
decrypt(data: ArrayBuffer, key): Promise<ArrayBuffer>
```

The encryption key is generated fresh for each transfer, exported to base64, and sent to the receiver via the control channel as part of the `meta` message. The key travels over the encrypted P2P DataChannel (DTLS), not through the signaling server.

### `peer` — `PeerConnection`

Wraps `RTCPeerConnection` with multi-channel support and ICE candidate queuing.

```ts
new PeerConnection(signaling: SignalingLike, events?: PeerEvents)

// Sender: create N ordered DataChannels and send an SDP offer
createOffer(channelCount?: number): Promise<RTCDataChannel[]>
// channel[0] = "vorp-control", channel[1..] = "vorp-data-N"

close(): void
```

ICE candidates that arrive before the remote description is set are queued and drained automatically once `setRemoteDescription` completes.

STUN/TURN configuration includes Google's public STUN servers and OpenRelay TURN servers (port 80, 443, TCP, TLS) for NAT traversal.

### `signaling` — `SignalingClient`

Minimal WebSocket client for exchanging WebRTC signals with the signaling server.

```ts
new SignalingClient(url: string)

connect(): Promise<void>
send(msg: SignalMessage): void
onMessage(handler: SignalHandler): () => void   // returns unsubscribe fn
disconnect(): void
```

`SignalMessage` covers `create-room`, `join-room`, `offer`, `answer`, `ice-candidate`, `peer-joined`, and `error`.

### `adaptive` — `AdaptiveBandit`

Contextual epsilon-greedy bandit that learns the best `(chunkSize, parallelism)` action for a given network context. Used internally by `sendFile` to tune throughput across transfers.

**Action space:** 5 chunk sizes (64 KB → 1 MB) × 7 parallelism levels (1 → 16) = 35 actions.

**Context features:** estimated bandwidth (Mbps), average RTT (ms), loss rate, file size (MB), buffer pressure.

**Reward:** `1.0 × throughput − 0.3 × latency − 2.0 × retransmissionRate` (all normalized).

The Q-table is persisted to `localStorage` under the key `vorp_adaptive_agent` so learned state survives across sessions.

```ts
getAgent(): AdaptiveBandit     // singleton, loads from localStorage
saveAgent(): void              // persists current state

probeNetworkContext(channels, fileSize, stats?): NetworkContext
```
