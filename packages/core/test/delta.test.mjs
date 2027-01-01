// Standalone test for the delta-sync protocol. Run `pnpm -C packages/core test`
// (which does a `tsc` build first), then exercises sender+receiver over a
// simulated in-process channel pair with an in-memory store.
//
// Verifies the core invariant: on a re-send where the receiver already holds
// most chunks, only the MISSING chunk bytes cross the wire.

import assert from "node:assert";
import { deltaSend, deltaReceive } from "../dist/delta.js";

// ─── In-memory content-addressed store ───────────────────────────────────────
function makeStore() {
  const map = new Map(); // hash -> Uint8Array
  return {
    map,
    async have(hashes) { return hashes.map(h => map.has(h)); },
    async put(hash, data) { map.set(hash, new Uint8Array(data)); },
    async assemble(manifest, outPath) {
      const out = new Uint8Array(manifest.fileSize);
      for (const c of manifest.chunks) {
        const bytes = map.get(c.hash);
        assert(bytes, `assemble: missing ${c.hash}`);
        out.set(bytes, c.offset);
      }
      map.__lastAssembled = out;
      return outPath;
    },
  };
}

// ─── Simulated channel pair (bytes counted) ──────────────────────────────────
function makeChannelPair() {
  const a = { onmessage: null, readyState: "open", sentBytes: 0 };
  const b = { onmessage: null, readyState: "open", sentBytes: 0 };
  a.send = (buf) => { a.sentBytes += buf.byteLength; queueMicrotask(() => b.onmessage && b.onmessage({ data: buf })); };
  b.send = (buf) => { b.sentBytes += buf.byteLength; queueMicrotask(() => a.onmessage && a.onmessage({ data: buf })); };
  return { sender: a, receiver: b };
}

// ─── Build a manifest + source bytes ─────────────────────────────────────────
import crypto from "node:crypto";
function blake(bytes) {
  // Stand-in hash for the test (store is content-keyed; only consistency matters).
  return crypto.createHash("sha256").update(Buffer.from(bytes)).digest("hex");
}
function manifestFor(chunks, fileName) {
  let offset = 0;
  const refs = chunks.map(c => { const r = { hash: blake(c), offset, len: c.length }; offset += c.length; return r; });
  const size = offset;
  return { manifest: { fileName, fileSize: size, chunkerVersion: 1, chunks: refs }, total: size };
}

function bytes(seed, n) {
  const a = new Uint8Array(n);
  let x = seed >>> 0;
  for (let i = 0; i < n; i++) { x = (x * 1664525 + 1013904223) >>> 0; a[i] = x & 0xff; }
  return a;
}

async function run() {
  // ── Test 1: first send (receiver has nothing) → all chunks transferred ──
  {
    const C = [bytes(1, 1000), bytes(2, 1000), bytes(3, 1000), bytes(4, 1000)];
    const { manifest } = manifestFor(C, "v1.bin");
    const { sender, receiver } = makeChannelPair();
    const store = makeStore();
    const recvP = deltaReceive({ channel: receiver, store, outPath: () => "out.bin" });
    const sendRes = await deltaSend({
      manifest, channel: sender,
      readChunk: async (off, len) => {
        // serve from concatenated source
        const all = Buffer.concat(C.map(Buffer.from));
        return all.buffer.slice(all.byteOffset + off, all.byteOffset + off + len);
      },
    });
    const recvRes = await recvP;
    assert(sendRes.ok, "first send should succeed: " + JSON.stringify(sendRes));
    assert.equal(recvRes.bytesReceived, manifest.fileSize, "first send transfers whole file");
    assert.deepEqual([...store.map.__lastAssembled], [...Buffer.concat(C.map(Buffer.from))], "assembled bytes match");
    console.log("✓ test 1: first send transfers all chunks");
  }

  // ── Test 2: re-send v2 where 3/4 chunks unchanged → only 1 chunk on wire ──
  {
    const v1 = [bytes(1, 4000), bytes(2, 4000), bytes(3, 4000), bytes(4, 4000)];
    const { manifest: m1 } = manifestFor(v1, "v1.bin");
    // Pre-populate the receiver's store with v1's chunks (as if v1 was received before).
    const store = makeStore();
    for (const c of v1) store.map.set(blake(c), new Uint8Array(c));

    // v2 changes only the 3rd chunk.
    const v2 = [v1[0], v1[1], bytes(99, 4000), v1[3]];
    const { manifest: m2 } = manifestFor(v2, "v2.bin");

    const { sender, receiver } = makeChannelPair();
    const recvP = deltaReceive({ channel: receiver, store, outPath: () => "out2.bin" });
    const allV2 = Buffer.concat(v2.map(Buffer.from));
    const sendRes = await deltaSend({
      manifest: m2, channel: sender,
      readChunk: async (off, len) => allV2.buffer.slice(allV2.byteOffset + off, allV2.byteOffset + off + len),
    });
    const recvRes = await recvP;
    assert(sendRes.ok, "resend should succeed");
    // Only the single changed 4000-byte chunk should have been received.
    assert.equal(recvRes.bytesReceived, 4000, `only changed chunk transfers, got ${recvRes.bytesReceived}`);
    // The chunk-bytes on the wire (sender side) should be ~4000 + small header,
    // far less than the full 16000-byte file.
    assert(sender.sentBytes < 8000, `wire bytes ${sender.sentBytes} should be << full file 16000`);
    assert.deepEqual([...store.map.__lastAssembled], [...allV2], "v2 assembled correctly from store + 1 new chunk");
    console.log(`✓ test 2: resend moved ${recvRes.bytesReceived} bytes (file is 16000) — delta works`);
  }

  // ── Test 3: non-delta peer (no HAVE) → sender reports no-handshake ──
  {
    const C = [bytes(1, 1000)];
    const { manifest } = manifestFor(C, "x.bin");
    const deadChannel = { onmessage: null, readyState: "open", send() {} }; // never replies
    const res = await deltaSend({
      manifest, channel: deadChannel,
      readChunk: async () => new ArrayBuffer(0),
      handshakeTimeoutMs: 120,
    });
    assert(!res.ok && res.reason === "no-handshake", "should fall back when peer never replies HAVE");
    console.log("✓ test 3: non-delta peer → clean no-handshake fallback");
  }

  // ── Test 4: delta-gate aborts on low overlap, proceeds on high overlap ──
  {
    // Receiver holds NONE of the file → dedupRatio 0 → gate should abort.
    const novel = [bytes(1, 4000), bytes(2, 4000), bytes(3, 4000), bytes(4, 4000)];
    const { manifest } = manifestFor(novel, "novel.bin");
    const store = makeStore(); // empty
    const { sender, receiver } = makeChannelPair();
    const recvP = deltaReceive({ channel: receiver, store, outPath: () => "novel.bin" });
    const all = Buffer.concat(novel.map(Buffer.from));
    let sawRatio = -1;
    const res = await deltaSend({
      manifest, channel: sender,
      readChunk: async (off, len) => all.buffer.slice(all.byteOffset + off, all.byteOffset + off + len),
      onHandshake: ({ dedupRatio }) => { sawRatio = dedupRatio; return dedupRatio >= 0.5; },
    });
    assert(!res.ok && res.reason === "low-dedup", `novel file should abort, got ${JSON.stringify(res)}`);
    assert.equal(sawRatio, 0, "dedupRatio should be 0 for a fully-novel file");
    // Only the MANIFEST (the handshake itself) crosses — never any chunk data.
    // A chunk is 4000 bytes, so "< one chunk" proves no payload was streamed.
    assert(sender.sentBytes < 4000, `aborted send must move only the manifest, no chunks; moved ${sender.sentBytes}`);
    // Receiver should reject (so the caller falls back), not hang.
    let receiverRejected = false;
    try { await recvP; } catch { receiverRejected = true; }
    assert(receiverRejected, "receiver must reject on abort so the caller can fall back");
    console.log(`✓ test 4a: novel file (dedup ${sawRatio}) → gate aborts, ~0 bytes on wire`);

    // Receiver holds 3/4 chunks → dedupRatio 0.75 → gate proceeds, only 1 chunk moves.
    const store2 = makeStore();
    const v1 = [bytes(1, 4000), bytes(2, 4000), bytes(3, 4000), bytes(4, 4000)];
    for (const c of v1) store2.map.set(blake(c), new Uint8Array(c));
    const v2 = [v1[0], v1[1], bytes(77, 4000), v1[3]]; // one chunk changed
    const { manifest: m2 } = manifestFor(v2, "v2b.bin");
    const { sender: s2, receiver: r2 } = makeChannelPair();
    const recvP2 = deltaReceive({ channel: r2, store: store2, outPath: () => "v2b.bin" });
    const allV2 = Buffer.concat(v2.map(Buffer.from));
    const res2 = await deltaSend({
      manifest: m2, channel: s2,
      readChunk: async (off, len) => allV2.buffer.slice(allV2.byteOffset + off, allV2.byteOffset + off + len),
      onHandshake: ({ dedupRatio }) => dedupRatio >= 0.5,
    });
    const recvRes2 = await recvP2;
    assert(res2.ok, `high-overlap resend should proceed, got ${JSON.stringify(res2)}`);
    assert.equal(recvRes2.bytesReceived, 4000, "only the one changed chunk should transfer");
    console.log("✓ test 4b: high-overlap file → gate proceeds, only changed chunk moves");
  }

  console.log("\nALL DELTA TESTS PASSED");
}

run().catch(e => { console.error("TEST FAILED:", e); process.exit(1); });
