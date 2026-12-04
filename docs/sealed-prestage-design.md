# Sealed prestage — withheld-key P2P pre-staging

**Status:** Rust core landed + unit-tested (`prestage_seal.rs`). JS/signaling
wiring specced below, not yet built (needs a full app build + two-machine test).

## The idea

The file's structure flows to the recipient *before* you click Send, but they
can't open it. The moment you click, a key is released that unlocks the
pre-positioned data on their machine, and the file lands in their `~/VORP`
folder. Perceived transfer time ≈ the time to hand over one small key.

This is the speculative pre-negotiation model with the security hole closed.

## Why the plain P2P-direct path wasn't enough

`prestage_p2p.rs` already pushes a file's chunks into the recipient's chunkstore
ahead of the click and, on Send, emits `prestage-p2p-release` telling them to
assemble. But those chunks are **plaintext**. The recipient physically holds
readable content before the sender committed to sending it — the release is just
an "assemble now" nudge, not a gate. That's the gap.

## The model

Content-addressing is the trick that makes this cheap. The chunkstore keys every
chunk by `blake3(bytes)` and verifies bytes-vs-hash on put. So if we encrypt each
chunk and store it under the **ciphertext's** hash, the entire existing
push/query/dedup/LRU machinery works unchanged — it's just moving ciphertext and
doesn't know or care.

### Prestage (before the click) — sender
1. Chunk the file with FastCDC → plaintext manifest (offsets, lengths, pt hashes).
2. Generate a per-file random AES-256 key `K` + 4-byte nonce prefix `P`
   (in JS via `crypto.getRandomValues`, same as the queue path).
3. For each chunk `i`: `ct_i = AES-256-GCM(K, nonce = P‖i, pt_i)`; key the
   ciphertext by `blake3(ct_i)`.  → `p2p_seal_file` (Rust) does 1–3 and stores
   the ciphertext chunks in the sender's own chunkstore, returning the
   **sealed manifest** (`ctHash, ptHash, offset, ptLen, index` per chunk).
4. Run the *existing* chunk-query/push flow over the sealed manifest's
   `ctHash`es — the recipient stores ciphertext, verified against `ctHash`.
5. Stash `K`, `P`, and the sealed manifest in the sender-local
   `prestage-p2p.json` record (`SealEnvelope`). **The key never leaves the
   sender here.**

At this point the recipient holds ciphertext keyed by ciphertext hashes and
*nothing else* — no key, no manifest, no filename. The stage is inert.

### Release (the click) — the key handoff
1. `p2p_prestage_get(fileHash)` returns the record with its `enc` envelope.
2. Sender emits `prestage-p2p-release` carrying the **sealed manifest + K + P**
   (base64). This is the only moment key material crosses the wire.
3. Recipient calls `p2p_unseal_assemble(sealedManifest, K, P)`: preflight that
   every `ctHash` is present, then for each chunk read ciphertext → decrypt →
   verify plaintext against `ptHash` → write at `offset`. File appears in
   `~/VORP`. Peak memory is one chunk. A missing chunk fails preflight (no holed
   file); any mid-assembly error removes the partial file.

### Eviction of an un-released stage
- **Recipient side:** ciphertext lives under the chunkstore's LRU (4 GiB cap).
  It's never assembled, so its atime never gets bumped — it's the coldest thing
  in the store and the first evicted under pressure. If the click never comes,
  it quietly ages out, having never been decryptable.
- **Sender side:** the record (holding `K`) TTL-sweeps at 24 h on startup
  (`p2p_prestage_sweep_expired`). After that the key is gone and a fresh send
  re-stages. No key is ever emitted for a stage the user didn't release.
- **Partial eviction before release:** if the recipient evicted some ciphertext
  chunks before the key arrived, `p2p_unseal_assemble` fails preflight and the
  caller falls back to a normal send. (Future: recipient reports the missing
  `ctHash`es, sender re-pushes just those, then completes.)

## Security properties
- Recipient holds only ciphertext + no manifest/key before release → cannot read
  content, cannot even order chunks. True "sealed until click."
- Per-file random key + `nonce = P‖index` → no `(key, nonce)` reuse (the AES-GCM
  footgun). Fresh key per file, unique index per chunk.
- Plaintext hash verified after decrypt → a wrong key or corrupt ciphertext can
  never yield a silently-wrong file (fails loudly instead).
- Key rides the same release channel the S3 prestage already uses; the signaling
  worker already **queues the release for offline recipients**, so the key (and
  thus the ability to open the stage) is guaranteed to arrive or the stage stays
  sealed.

## Deliberate tradeoff: dedup
A per-file random key means the ciphertext of a given file differs every time
it's sealed, so **cross-file / cross-send chunk dedup does not apply to sealed
stages** (identical to the S3 prestage, which also encrypts). Delta-style dedup
still applies on the plaintext re-send path for files the recipient already holds
in the clear from a prior real transfer. Net: sealing buys the security gate at
the cost of dedup on the speculative push — an acceptable trade for pushing once,
ahead of time, over idle bandwidth. If dedup on sealed stages ever matters,
convergent encryption (key derived from plaintext hash) is the escape hatch, at
the cost of letting a recipient confirm-by-hash what they hold.

## What's built vs. pending
- **Built + tested (Rust):** `prestage_seal.rs` (`p2p_seal_file`,
  `p2p_unseal_assemble`), chunkstore `put_chunk`/`read_chunk_bytes`, shared
  `queue_crypto::build_nonce`, `SealEnvelope` on the record. Unit tests cover the
  seal→unseal roundtrip, wrong-key rejection, and missing-chunk preflight.
- **Pending (JS + signaling), needs a build + two-machine test:**
  - Prestage push: call `p2p_seal_file`, push `ctHash`es via the existing flow,
    record with the `enc` envelope.
  - `prestage-p2p-release` (App.tsx sender + WS handler + receiver): carry
    `sealedManifest + key + noncePrefix`; receiver calls `p2p_unseal_assemble`
    instead of the plaintext `chunk_assemble`.
  - Feature-flag the sealed path so legacy plaintext stages still release while
    both sides roll forward.
