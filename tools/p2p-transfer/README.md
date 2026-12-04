# High-Speed P2P File Transfer (WebRTC)

## Run

```bash
# Any static file server works. Recommended:
npx serve .
# or
python -m http.server 8080
```

Open `http://localhost:8080` in **two browser tabs** (or two machines on the same network).

---

## How to connect

1. **Sender tab** → click **Create Offer** → copy the JSON from the Offer box  
2. **Receiver tab** → paste JSON into Offer box → click **Create Answer** → copy Answer JSON  
3. **Sender tab** → paste Answer JSON → click **Apply Answer**  
4. Wait ~2s for ICE negotiation. Status bar turns green.  
5. **Sender** chooses a file → **Send**.

> For cross-machine use: paste offer/answer via any text channel (chat, email, etc.)  
> Add a TURN server URL to `ICE_SERVERS` in `connection.js` for NAT traversal.

---

## Architecture

```
┌─────────────────────────────────────┐
│              app.js                 │  UI + signaling glue
└────────┬────────────┬───────────────┘
         │            │
    ┌────▼────┐  ┌────▼────┐
    │ Sender  │  │Receiver │
    └────┬────┘  └────┬────┘
         │            │
    ┌────▼────────────▼────┐
    │     ChunkManager     │  binary protocol, adaptive params
    └──────────┬───────────┘
               │
    ┌──────────▼───────────┐
    │      Connection       │  4× RTCDataChannel (unordered)
    └──────────────────────┘
```

### Key optimizations (ranked by impact)

| # | Optimization | Why it matters |
|---|---|---|
| 1 | **4 parallel DataChannels** | Bypasses single-channel SCTP head-of-line blocking; multiplies effective bandwidth |
| 2 | **Sliding window** (adaptive 8–128) | Keeps pipeline full without waiting for ACK before sending next chunk |
| 3 | **bufferedAmount backpressure** | Prevents SCTP buffer overflow that would cause silent drops |
| 4 | **Adaptive chunk size** (16KB–1MB) | Large chunks on fast links (less overhead); small on lossy links (faster retries) |
| 5 | **Unordered + maxRetransmits=3** | Removes head-of-line blocking; sender handles retries at app layer |
| 6 | **Binary ArrayBuffer frames** | Zero-copy vs JSON; 9-byte header overhead per chunk |
| 7 | **NACK gap detection** | Proactively requests missing chunks before DONE signal |
| 8 | **Least-loaded channel routing** | Balances traffic across channels by bufferedAmount |

### Binary frame format

```
Byte 0      : type  (0=META 1=CHUNK 2=ACK 3=NACK 4=DONE)
Bytes 1–4   : chunk index  (uint32 big-endian)
Bytes 5–8   : total chunks (uint32 big-endian, CHUNK only)
Bytes 9+    : payload (JSON for META, raw bytes for CHUNK)
```

### Adaptive control loop (every 500ms)

```
throughput = bytesSent_delta / time_delta
bufRatio   = totalBuffered / BUFFER_THRESHOLD (8MB)

windowSize:
  bufRatio < 0.20  →  +4   (lots of headroom, ramp up)
  bufRatio < 0.50  →  +1
  bufRatio > 0.65  →  -1
  bufRatio > 0.80  →  -4   (congested, back off)

chunkSize:
  throughput > 50MB/s && bufRatio < 0.30  →  × 1.25  (up to 1MB)
  throughput < 2MB/s  || bufRatio > 0.75  →  × 0.80  (down to 16KB)
```

### Metrics tracked (live in UI)

- Throughput (MB/s) — sender and receiver sides
- % complete
- In-flight chunk count
- Current window size
- Current chunk size
- Total buffer usage
- Retry count
- Elapsed time

---

## Files

```
index.html          UI
js/connection.js    WebRTC peer + 4 DataChannels
js/chunkManager.js  Binary protocol + adaptive params
js/sender.js        Sliding window pump, retry, adapt
js/receiver.js      Dedup, ACK/NACK, assembly
js/app.js           Wires everything, handles signaling UI
```

## Extending

**Add TURN relay** (for NAT traversal across different networks):
```js
// connection.js → ICE_SERVERS
{ urls: 'turn:your.turn.server:3478', username: 'user', credential: 'pass' }
```

**Add encryption** (AES-GCM per chunk before send):
```js
// In sender._sendChunk, before building frame:
const key = await crypto.subtle.importKey('raw', sharedKey, 'AES-GCM', false, ['encrypt']);
const iv  = crypto.getRandomValues(new Uint8Array(12));
const enc = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, data);
// Prepend iv to enc, receiver strips and decrypts
```

**Resume interrupted transfer**: store received chunk indices in IndexedDB; on reconnect, receiver sends a bitmask of what it has; sender skips those indices.
