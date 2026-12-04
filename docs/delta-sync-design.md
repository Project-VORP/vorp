# Delta Sync — Design

Status: proposal / pre-implementation
Author: VORP
Target: VORP desktop (Tauri + `@vorp/core`)

## Goal

Make repeat sends near-instant by transmitting only the parts of a file the
recipient doesn't already have. The canonical demo:

> Send v2 of a 4 GB video to someone you already sent v1 to → only the changed
> chunks move (a few MB), not 4 GB.

This is the honest, physics-respecting core of "predictive state streaming":
we never move a byte the recipient can already reconstruct from data it holds.
It does **not** try to predict novel content — a brand-new file to a brand-new
contact is still a full transfer (see Non-goals).

## Mechanism in one paragraph

Split the file into **content-defined chunks**, hash each chunk, and send the
recipient the ordered list of hashes (the **manifest**). The recipient checks
each hash against a local **content-addressed chunk store**, replies with the
set it's missing, and the sender transmits only those chunks. The recipient
reassembles the file from its store plus the newly received chunks.

This is the rsync/restic/casync family of techniques, wrapped into VORP's P2P +
queue transport.

## Why content-defined chunking (not fixed-size)

Fixed-size blocks break on insertion: add one frame at the start of a video and
every subsequent block boundary shifts, so every block hash changes — zero
dedup. Content-defined chunking (CDC) places boundaries based on a rolling hash
of the *content*, so an edit only changes the chunks around the edit; the rest
keep their hashes and dedup correctly.

Algorithm: **FastCDC** (gear-hash rolling window).
- Target average chunk: 64 KB
- Min: 16 KB, Max: 256 KB
- Parameters (gear table, mask bits) are **pinned and versioned** — chunking
  must be byte-for-byte deterministic across machines and app versions, or the
  hashes won't match and dedup silently fails.

Chunk hash: **BLAKE3**, 256-bit. Fast (multi-GB/s), and a hash match is treated
as a content match (collision probability ~2^-128; same assumption git/IPFS/
restic rely on).

## Components

### 1. Chunker — Rust (`src-tauri`), exposed via Tauri command

Chunking + hashing a 4 GB file by slicing in JS is too slow and memory-heavy.
Do it in Rust, streaming from disk:

```
chunk_file(path: String) -> Manifest
  Manifest = {
    fileName, fileSize,
    chunks: [{ hash: string, offset: u64, len: u32 }]
  }
```

- Streams the file through FastCDC, hashing each chunk with BLAKE3.
- ~GB/s throughput; a 4 GB file chunks in a few seconds. Acceptable, and can be
  cached (see "Manifest caching").

### 2. Chunk store — Rust, content-addressed on disk

```
<config>/vorp/chunkstore/<hash[0:2]>/<hash>
```

- Stores raw chunk bytes keyed by BLAKE3 hash (sharded by hash prefix to avoid
  huge directories).
- In-memory `HashSet<hash>` index built on startup for O(1) "do I have this?".
- Size cap (default 4 GB, configurable), **LRU eviction** by last-access time.
- Commands:
  - `chunks_have(hashes: string[]) -> bool[]` — which of these do I hold?
  - `chunks_put(hash, bytes)` — store a received chunk
  - `chunk_assemble(manifest, outPath)` — write the output file by pulling each
    manifest entry from the store (chunks must all be present by this point)

### 3. Negotiation protocol (new wire messages)

Rides on the **existing transport** (WebRTC data channels for P2P, S3 for queue).

```
MANIFEST  sender → recipient   { fileName, fileSize, chunks:[{hash,offset,len}] }
HAVE      recipient → sender   bitmap of chunk indices already in recipient store
CHUNK     sender → recipient   { hash, data }   (only for missing indices)
DONE      sender → recipient   transfer complete
```

Flow:
1. Sender runs `chunk_file`, gets manifest.
2. Sender sends `MANIFEST`.
3. Recipient runs `chunks_have` on the manifest hashes, returns `HAVE` bitmap.
4. Sender streams `CHUNK` for every index not in `HAVE`.
5. Recipient `chunks_put`s each, then `chunk_assemble`s the file at the
   configured receive folder.

### 4. Full-transfer fallback

If the `HAVE` bitmap is all-zero (brand-new content, or recipient on an old
build that doesn't speak the protocol), this degrades to a normal transfer —
every chunk is "missing", so we send all of them. No special-casing; the same
code path just sends everything. Old clients that don't understand `MANIFEST`
fall back to the current transfer engine entirely (version-gated handshake).

## Key decisions

| Decision | Choice | Why |
|---|---|---|
| Chunk algorithm | FastCDC | Insertion-resilient, fast, well-understood |
| Avg chunk size | 64 KB (16K–256K) | Balance dedup granularity vs per-chunk + manifest overhead |
| Hash | BLAKE3-256 | Fast, collision-safe at this scale |
| Where chunking runs | Rust, streaming | JS too slow/heavy for multi-GB files |
| Store location | `<config>/vorp/chunkstore` | Per-user, survives reinstall |
| Eviction | LRU, 4 GB cap (configurable) | Bounded disk use |
| Plaintext vs encrypted chunks | Plaintext for received files | Recipient already has the file; encryption is only needed for the pre-staging phase (separate design) |
| Dedup scope | Global content-addressed store | Free cross-file + cross-sender dedup |

## Manifest overhead (the one number to watch)

A 4 GB file at 64 KB avg = ~65,536 chunks × 32-byte hash = **~2 MB manifest**.

For a file that's 99% unchanged, the manifest can dominate the transfer. Three
mitigations, in order of preference:

1. **Adaptive chunk size by file size** — bump avg chunk to 256 KB–1 MB for
   files over ~500 MB. Fewer chunks → smaller manifest, at the cost of coarser
   dedup. For large media this is the right trade.
2. **Compress the manifest** — hashes are high-entropy so gains are modest, but
   the offset/len columns compress well.
3. **Manifest diffing** — if the recipient has a prior manifest for a similar
   file, exchange only the manifest delta. Phase 2; adds complexity.

Even at 2 MB, that's a ~2000× reduction for a 4 GB file. Acceptable for v1;
adaptive sizing closes most of the gap.

## Manifest caching

Re-chunking an unchanged file on every send is wasteful. Cache the manifest
keyed by `(path, mtime, size)` so resending an untouched file is instant. Bust
on mtime change.

## Integration points (existing code)

- **Sender (`App.tsx` send paths)** — before transfer, call `chunk_file`, send
  `MANIFEST`, await `HAVE`, then feed only missing chunks into the existing
  `EngineSender` / queue uploader.
- **Receiver (`@vorp/core` engine + `recv_*` Rust commands)** — the offset-based
  `recv_write` already in place is the assembly primitive. `chunk_assemble`
  pulls store hits; `recv_write` lands the new chunks. Same disk-streaming path,
  no full-file-in-memory.
- **Queue path** — manifest stored alongside the queue row; missing chunks
  uploaded to S3 as today.

## Rollout phases

- **1a** — FastCDC + BLAKE3 + manifest in Rust; pure, unit-tested (deterministic
  output for a fixed input).
- **1b** — chunk store (have/put/assemble) + LRU eviction.
- **1c** — P2P negotiation (MANIFEST/HAVE/CHUNK) + full-transfer fallback +
  version handshake with old clients.
- **1d** — queue-path support.
- **Demo gate** — send a file, change ~1%, resend between two machines; verify
  on-wire bytes ≈ 1% of file size. That's the proof.

## Risks / open questions

- **Determinism** — FastCDC params + gear table must be pinned and identical on
  every client, forever (or versioned in the manifest). A mismatch = silent
  dedup failure. Add a manifest `chunkerVersion` field.
- **Manifest overhead on huge files** — mitigated by adaptive chunk size; needs
  tuning against real files.
- **Chunk-store disk pressure** — 4 GB cap + LRU; expose the cap in Settings.
- **CPU on chunking** — BLAKE3 + FastCDC are fast, but a 4 GB chunk pass is a few
  seconds. Run off the UI thread; cache the manifest.
- **Determinism of assembly under partial store hits** — assembly must verify
  every manifest hash is present (store hit or freshly received) before writing;
  fail loudly if a chunk is missing rather than producing a corrupt file.
- **Send-side memory** — this finally forces the sender onto a chunk-streaming
  path (good — it also fixes the current >100 MB JS-heap send limit).

## Non-goals (be honest in the pitch)

- **No prediction of novel bytes.** First send of a new file to a new contact =
  full transfer. Delta only helps repeat sends and overlapping content. (Shannon:
  novel entropy must be transmitted.)
- **No perceptual/progressive streaming** here — that's a separate, media-only,
  per-format design (phase 2).
- **No generative/seed transfer** — niche, parked.

## What this unlocks next

Delta sync is the substrate for the two follow-ons:
- **Encrypted pre-staging** — run the MANIFEST/HAVE/CHUNK exchange *in the
  background before the user hits send*, with chunks stored encrypted; "send"
  becomes "release the key." Near-zero perceived send time for predicted
  recipients.
- **Perceptual streaming** — order chunk delivery so perceptually-important
  data lands first (media-specific).

---

# Phase 3: Prediction layer (the "AI")

## What it is — and what it is NOT

The model's job is **prediction, not reconstruction.** It does not generate or
synthesize file content (impossible — Shannon). It predicts *which files you're
about to send to whom*, so the pre-staging engine can move the **real**
(encrypted) bytes ahead of time. Correct prediction → the file is already fully
on the destination before "send" is clicked → send = release key = instant.

Pitch discipline: say **"VORP predicts what you'll send and ships it ahead of
time,"** never "AI reconstructs your file." Same outcome, defensible.

## The model

- **Type:** lightweight, on-device, continuously learning. Start with
  gradient-boosted trees or a small MLP — tiny, fast, no cloud, no GPU.
- **Input features** (per candidate file × recipient at a given moment):
  - recipient identity + how often you send to them
  - file type / extension
  - time-of-day, day-of-week
  - recency of file edit; is the file currently in active editing
  - historical send cadence to this recipient (e.g. weekly)
  - file size bucket
- **Output:** ranked `(file, recipient)` pairs with a confidence score.
- **Action:** for pairs above a confidence threshold, trigger the Phase-2
  encrypted pre-staging exchange in the background.

## Failure mode (must be graceful)

A wrong prediction = some wasted background bandwidth, nothing more. It must
**never** break or delay a real transfer:
- If a file was pre-staged and *not* sent → the encrypted chunks expire from the
  recipient's store via the normal LRU eviction; they were never readable.
- If a file was *not* pre-staged but the user sends it → falls straight back to
  on-demand delta sync (Phase 1). Normal speed, no error.

So the model is a pure optimizer on top of a system that already works without
it. We can ship the plumbing first and turn the model on later.

## Start as a heuristic, graduate to a model

Don't build the model first — build the **rails** (Phase 1 + 2) and a dumb
heuristic predictor:

> "You've sent to this recipient on N of the last M $weekday evenings, and a
> file of this type is currently open in an editor → pre-stage it."

A frequency/recency heuristic captures ~80% of the value and validates that
pre-staging actually feels instant. Only once that's proven do we replace the
heuristic with the trained model to combine more signals. The interface between
"predictor" and "pre-stage engine" is the same either way: predictor emits
`(file, recipient, confidence)`, engine acts on it.

## Cost / privacy guardrails

- **Bandwidth:** pre-staging is speculative — cap it (e.g. only on
  unmetered/Wi-Fi networks, only top-K predictions, configurable in Settings).
- **Privacy:** pre-staged chunks are encrypted; the recipient cannot read them
  until the key is released at real send time. Pre-staging to someone is *not*
  the same as sending to them — nothing is disclosed until you commit.
- **On-device only:** the model trains and runs locally on your behavior. No
  behavior data leaves the device.

## Build order (whole arc)

1. **Phase 1** — delta sync engine (chunk / store / negotiate). The rails.
2. **Phase 2** — encrypted pre-staging (run the exchange in the background,
   "send" = release key). Manual or heuristic trigger.
3. **Phase 3a** — heuristic predictor (frequency/recency).
4. **Phase 3b** — replace heuristic with the lightweight learned model.

Each phase works and ships on its own. The "AI" is the last 10% that makes the
first 90% feel like magic — not a dependency for any of it.

---

# Build roadmap (locked 2026-05-21)

1. **Local-outbox hybrid** (delivery foundation) — section below.
2. **Delta sync** (rung 2) — the chunk/store/negotiate engine specced at the
   top of this doc.
3. **Reality-synchronization rungs** — shared-corpus compression → speculative
   pre-generation → deterministic generation, as far up the ladder as physics +
   hardware allow.

Reliability fixes (v0.6.43 transfer log, v0.6.45 backgrounded-peer engine fix,
v0.6.47 ring fix, v0.6.48 offline-gate) precede all of this — transfers must be
boringly reliable before the big builds.

---

# Build 1: Local-outbox hybrid (replace the default S3 hop)

## Goal

Files normally **never touch a server**. When you send to an offline friend,
the file stays on *your* disk; VORP delivers it peer-to-peer the moment the
recipient is online. S3 is kept ONLY as a last-resort backstop so we don't lose
the "send and forget" guarantee when two people are rarely online together.

Makes "your files never touch our servers" literally true for the ~95% case,
and gives us observability into exactly why the rare S3 fallback happened.

## Flow

```
Send to friend Y:
  if Y online and P2P reachable -> send P2P now (existing path)
  else:
    -> add to LOCAL OUTBOX: { id, filePath, recipientId, fileName, size, addedAt }
       (a reference on disk - file is NOT copied, NOT uploaded)
    -> UI: "Waiting to send to Y - will deliver when they're online"

On friend-online(Y)  (signaling presence event, already wired):
  -> for each outbox item for Y: attempt P2P delivery
  -> on success: remove item ; on failure: keep, retry next presence event

Backstop (staleness timer):
  -> if pending > FALLBACK_AFTER (e.g. 24h) and P2P never succeeded, relay via
     S3 so it still arrives, stamping WHY onto the row (see observability).
```

## Components

- **Outbox store (Rust)** — `<config>/vorp/outbox.json`: pending sends (path +
  recipient + metadata, no file copies). `outbox_add` / `outbox_list` /
  `outbox_remove` / `outbox_mark_failed`. Survives restarts (the tray-resident
  sender keeps trying across sessions). Re-validates the source file exists on
  each attempt; marks failed + notifies if it was moved/deleted.
- **Presence-triggered delivery (JS)** — hook the existing `friend-online`
  handler: drain that friend's outbox via `sendFileToFriend`'s P2P path.
- **Staleness -> S3 backstop (JS + existing queue API)** — periodic check
  (reuse the 20 s poll) escalates long-pending items to the S3 queue path.
- **UI** — an "Outgoing / waiting" list, cancellable; reuse transfer-log styling.

## Observability (the "see why it fell back in AWS" ask)

On S3 escalation the client includes `fallbackReason` + `fallbackFrom` +
`clientVersion` in the `/queue/send` body; the server
(`apps/api/src/routes/queue.ts`) stamps them onto the DynamoDB queue row.
Scanning `vorp-file-queue` in the AWS console then shows each backstopped file
*with the reason it couldn't go P2P*; the existing `s3Key` points to the object.
Server change deploys via Netlify's repo build (`netlify.toml`) on push.
(Optional later: mirror to `vorp-audit` for history, since queue rows are
deleted on `/accept`.)

## The honest tradeoff (accepted: hybrid)

Pure local-outbox needs both machines on+connected simultaneously at least once.
The S3 backstop removes that as a hard failure. 95% pure-P2P, 5% backstop,
100% delivered.
