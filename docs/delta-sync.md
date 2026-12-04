# Delta Sync Engine

> Stop re-sending files you already sent. VORP moves only what changed.

This is the **as-built** reference for the delta-sync engine (RSC rung 2, phase 1).
For the original pre-implementation design rationale and the Phase 2/3
roadmap (pre-staging, prediction), see [delta-sync-design.md](./delta-sync-design.md).

---

## What it does

Re-send a 4 GB project after editing one folder, and VORP moves ~40 MB, not 4 GB.
Same file, ~100× less wire. Nobody else's "send" gets faster the second time —
Dropbox re-uploads, WeTransfer re-uploads, AirDrop re-sends. VORP remembers what
the other side already holds and ships only the difference.

**The demo that proves it:**

1. Send a 4 GB folder to a teammate. It takes the normal time.
2. Change one file. Hit send again.
3. It finishes in ~2 seconds.

The gap between step 1 and step 3 *is* the product.

### Where it sits in the roadmap

Delta sync is rung one of a bigger idea — *transmit only what the other side
can't already predict.* Today that means "chunks you already have." Later it's
predicted content (encrypted pre-staging, then a learned predictor). The mission:
eliminate unnecessary transfer wherever prediction is cheaper than transmission.
Ship the rung, don't pitch the asymptote.

---

## Architecture

Three layers, split so the protocol is testable without two machines or Tauri:

```
┌─ chunker.rs ──────────  content-defined chunking + manifest   (sender only)
├─ chunkstore.rs ───────  content-addressed store on disk        (receiver's memory)
└─ delta.ts ────────────  negotiation protocol over the channel  (both ends)
```

| Layer | File | Role |
|-------|------|------|
| Chunker | [`apps/desktop/src-tauri/src/chunker.rs`](../apps/desktop/src-tauri/src/chunker.rs) | Splits a file into content-defined chunks, hashes each, emits the manifest |
| Store | [`apps/desktop/src-tauri/src/chunkstore.rs`](../apps/desktop/src-tauri/src/chunkstore.rs) | Content-addressed blob store — the receiver's "what do I already hold?" memory |
| Protocol | [`packages/core/src/delta.ts`](../packages/core/src/delta.ts) | Manifest/HAVE/CHUNK negotiation; pure protocol + injected storage |

[`delta.ts`](../packages/core/src/delta.ts) is **pure protocol with
dependency-injected storage**, so it unit-tests against an in-memory store and a
simulated channel pair — no Tauri, no two machines. The desktop app supplies the
real Rust-backed chunker and store via Tauri commands.

---

## 1. Chunking — why a 1% edit stays a 1% transfer

The sender runs **FastCDC** (content-defined chunking, gear-hash rolling window)
over the file, hashing each chunk with **BLAKE3-256**. The ordered list of
`{ hash, offset, len }` is the **manifest**.

The reason this works where fixed-size blocks fail is the **boundary-shift
problem**. With fixed 64 KB blocks, inserting one byte at offset 0 shifts every
subsequent block by one byte — every block hashes differently, dedup yields
nothing. FastCDC instead places cut points where a rolling hash of the *content*
hits a target pattern. An edit only disturbs the chunks it physically touches;
the boundary re-syncs within one chunk and everything downstream keeps its old
hashes. That's the invariant the `insertion_preserves_most_chunks` test pins.

**Pinned parameters** (changing any of these requires bumping `CHUNKER_VERSION`):

| Param | Value | Why |
|-------|-------|-----|
| `MIN_SIZE` | 16 KiB | Floor on chunk size |
| `AVG_SIZE` | 64 KiB | Dedup granularity vs. manifest overhead |
| `MAX_SIZE` | 256 KiB | Ceiling |
| `CHUNKER_VERSION` | 1 | Stamped into every manifest |

At 64 KiB average, a 4 GB file → ~65k chunks → ~2 MB manifest. The whole pass is
**streaming** — `StreamCDC` plus a 1 MiB `BufReader` means a multi-GB file never
lands in memory.

**Determinism is load-bearing.** Both ends must agree byte-for-byte on chunk
boundaries for a given version. If the FastCDC params drift silently, hashes stop
matching and dedup fails *invisibly* — so any param change must bump
`CHUNKER_VERSION`, which is carried in the manifest. The
`deterministic_for_fixed_input` test also asserts chunks tile the file with no
gaps or overlaps.

```
Manifest { fileName, fileSize, chunkerVersion, chunks: [{ hash, offset, len }, …] }
```

---

## 2. The store — the receiver's "what do I already hold?"

[`chunkstore.rs`](../apps/desktop/src-tauri/src/chunkstore.rs) is a
content-addressed blob store: raw chunk bytes on disk, keyed by BLAKE3 hash,
sharded by the first 2 hex chars to keep directories small:

```
<config>/vorp/chunkstore/<hash[0:2]>/<hash>
```

Properties that matter:

- **Globally content-addressed** → dedup is free *across files and across
  senders*. If any file you ever received contained this chunk, you already
  have it.
- **`chunk_put` verifies before storing**: re-hashes the bytes, rejects on
  mismatch. A corrupt or mislabelled chunk can't poison the store. Writes go to a
  `.tmp` then atomic-rename, so a crash mid-write can't leave a half-chunk under
  a valid key.
- **LRU-bounded** (4 GiB default): an in-memory index tracks size + access time;
  `evict_if_needed` drops oldest-atime chunks past the cap. Assembling a file
  touches every chunk it used, keeping just-received files hot.
- A hash match **is** a content match — collision ~2⁻¹²⁸, the same bet
  git/restic/IPFS make.

`chunk_assemble` is defensive: it pre-flights that every manifest chunk is
present (fail before writing a hole), then re-verifies each chunk's hash *again*
at read time before seeking to `offset` and writing — guarding against on-disk
corruption silently producing a wrong file.

### Tauri commands

| Command | Signature | Purpose |
|---------|-----------|---------|
| `chunk_file` | `(path) -> Manifest` | Chunk + hash a file on disk |
| `chunks_have` | `(hashes[]) -> bool[]` | Which of these do I already hold? (parallel to input) |
| `chunk_put` | raw body + `x-vorp-chunk-hash` header | Store a received chunk (verifies hash) |
| `chunk_get` | `(hash) -> bytes` | Read a chunk by hash |
| `chunk_assemble` | `(manifest, outPath) -> savedPath` | Reassemble the file from the store |

---

## 3. The protocol — negotiation over the data channel

Binary framing, first byte is the message type. Namespaced at `0x10+` so it
never collides with the streaming engine's types (`0,1,2,4,5,6`):

```
0x10 MANIFEST  sender→recv   [0x10][json manifest]
0x11 HAVE      recv→sender   [0x11][json {missing: number[]}]
0x12 CHUNK     sender→recv   [0x12][idx:u32 BE][bytes]
0x13 DONE      sender→recv   [0x13]
0x14 ACK       recv→sender   [0x14]                         (assembled OK)
0x15 NACK      recv→sender   [0x15][json {error}]           (assembly failed)
0x16 ABORT     sender→recv   [0x16]                         (sender bailed: too little overlap)
```

**HAVE carries indices, not hashes** — the receiver replies with which manifest
*positions* it's missing, far smaller than echoing 32-byte hashes back.

```
sender                                   receiver
  │  ── MANIFEST ──────────────────────▶ │  store.have(hashes)  → missing[]
  │  ◀──────────────── HAVE {missing} ── │
  │                                       │
  │  [worth-it gate on dedupRatio]        │
  │     if not worth it: ── ABORT ──────▶ │  reject → caller falls back to S3
  │                                       │
  │  ── CHUNK idx,bytes ──────────────▶  │  store.put (verifies hash)
  │  ── CHUNK idx,bytes ──────────────▶  │  …
  │  ── DONE ─────────────────────────▶  │  assemble() from store
  │  ◀──────────────────────── ACK ───── │  (or NACK {error})
```

**Sender** (`deltaSend`): announces the manifest, then waits for HAVE under an 8s
`handshakeTimeoutMs`. Streams each missing chunk sequentially — `readChunk(offset,
len)` straight from the source file — with **soft backpressure**: if the
RTCDataChannel's `bufferedAmount` exceeds 4 MB, it awaits the `bufferedamountlow`
event before continuing. After DONE it waits for ACK under a 30s timeout.

**Receiver** (`deltaReceive`): parses the manifest, calls `store.have()`, replies
HAVE, then `store.put`s each arriving chunk (dropping dups via a `missingSet`). On
DONE it checks `missingSet` is empty (else NACK "incomplete"), assembles, and ACKs.

---

## Two design decisions worth knowing

### The worth-it gate

Delta isn't free — for a mostly-novel file the handshake is pure overhead, and a
home-upstream P2P send can lose to S3 egress. So after HAVE reveals the real
overlap, the sender computes `dedupRatio` and an injected `onHandshake(...)`
callback can veto. On veto it sends ABORT and returns `{ ok:false,
reason:"low-dedup" }`; the caller routes to the S3 path whose eager upload is
already paid for. **The decision uses measured overlap, not a guess.**

### Graceful degradation, no version lock

An old client that doesn't speak delta simply never replies HAVE. The sender's 8s
timer fires, returns `{ ok:false, reason:"no-handshake" }`, and the caller falls
back to the normal streaming engine. New and old clients interoperate with zero
negotiation flags.

---

## Honest caveats

- **First send is full price.** Delta only pays off on re-sends or when the
  receiver already holds overlapping content. The store has to be warm.
- **Manifest overhead scales with file size** (~2 MB per 4 GB). Negligible for
  big files, not worth it for tiny ones. Adaptive chunk sizing (design doc,
  phase 2) closes most of the gap.
- **Chunking is single-threaded and sender-side.** Hashing 4 GB with BLAKE3 is
  fast but not instant; it's on the critical path before the first byte moves.
  (BLAKE3 is SIMD-parallel internally, but the StreamCDC pass is sequential.)
- **The 2-second claim is an overlap-dependent best case.** 99% dedup on a 4 GB
  file = ~40 MB over the wire — still gated by the receiver's actual link speed
  and the assembly write. Measure it before it's on a slide.

---

## Tests

| Test | File | What it pins |
|------|------|--------------|
| `deterministic_for_fixed_input` | `chunker.rs` | Same bytes → same manifest; chunks tile with no gaps |
| `insertion_preserves_most_chunks` | `chunker.rs` | A prepend doesn't change every hash (CDC's whole point) |
| `chunk_assemble_reproduces_original_bytes` | `chunkstore.rs` | Chunk → store → reassemble round-trips byte-for-byte |
| `delta.test.mjs` | `packages/core/test/` | Protocol negotiation against in-memory store + simulated channel |
