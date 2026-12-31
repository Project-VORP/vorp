/**
 * delta.ts — Delta-sync negotiation protocol (rung 2).
 *
 * Sits ABOVE the transport: a sender announces a file's content-defined chunk
 * manifest, the receiver replies with which chunks it's missing (everything
 * else it already holds in its content-addressed store), and only the missing
 * bytes cross the wire. Re-sending a 4 GB file that changed 1% moves ~40 MB.
 *
 * This module is pure protocol + dependency-injected storage, so it unit-tests
 * against an in-memory store and a simulated channel pair — no Tauri, no two
 * machines. The desktop app supplies Rust-backed `DeltaStore` / chunk reads.
 *
 * Wire types are namespaced at 0x10+ so they never collide with the streaming
 * engine's types (0,1,2,4,5,6). An old client that doesn't speak delta simply
 * never replies HAVE; the sender times out and falls back to the engine.
 */

// ─── Types (mirror the Rust manifest shape) ──────────────────────────────────

export interface DeltaChunkRef {
  hash: string;
  offset: number;
  len: number;
}

export interface DeltaManifest {
  fileName: string;
  fileSize: number;
  chunkerVersion: number;
  chunks: DeltaChunkRef[];
}

/** Content-addressed store, injected. Tauri-backed in the app, in-memory in tests. */
export interface DeltaStore {
  /** Which of these hashes are already held? Parallel to input order. */
  have(hashes: string[]): Promise<boolean[]>;
  /** Persist a received chunk (implementation verifies hash). */
  put(hash: string, data: ArrayBuffer): Promise<void>;
  /** Write the output file by pulling every manifest chunk from the store. */
  assemble(manifest: DeltaManifest, outPath: string): Promise<string>;
}

/** Minimal channel abstraction — an RTCDataChannel satisfies this. */
export interface DeltaChannel {
  send(data: ArrayBuffer): void;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  onmessage: ((ev: { data: any }) => void) | null;
  readyState?: string;
}

export interface DeltaProgress {
  bytesDone: number;
  total: number;
  pct: number;
}

// ─── Wire protocol ────────────────────────────────────────────────────────────

const MSG_MANIFEST = 0x10; // sender→recv  [0x10][json manifest]
const MSG_HAVE     = 0x11; // recv→sender  [0x11][json {missing:number[]}]
const MSG_CHUNK    = 0x12; // sender→recv  [0x12][idx:u32][bytes]
const MSG_DONE     = 0x13; // sender→recv  [0x13]
const MSG_ACK      = 0x14; // recv→sender  [0x14]  (assembled OK)
const MSG_NACK     = 0x15; // recv→sender  [0x15][json {error}]  (assembly failed)
const MSG_ABORT    = 0x16; // sender→recv  [0x16]  (sender bailed after HAVE — too little overlap to be worth P2P; receiver should fall back)

const CHUNK_HDR = 5; // type(1) + idx(4)

function jsonMsg(type: number, obj: unknown): ArrayBuffer {
  const json = new TextEncoder().encode(JSON.stringify(obj));
  const buf = new ArrayBuffer(1 + json.byteLength);
  new DataView(buf).setUint8(0, type);
  new Uint8Array(buf, 1).set(json);
  return buf;
}

function chunkMsg(idx: number, data: ArrayBuffer): ArrayBuffer {
  const buf = new ArrayBuffer(CHUNK_HDR + data.byteLength);
  const v = new DataView(buf);
  v.setUint8(0, MSG_CHUNK);
  v.setUint32(1, idx, false);
  new Uint8Array(buf, CHUNK_HDR).set(new Uint8Array(data));
  return buf;
}

function tagOnly(type: number): ArrayBuffer {
  const buf = new ArrayBuffer(1);
  new DataView(buf).setUint8(0, type);
  return buf;
}

/** True if the first byte is a delta-protocol message (for the receiver router). */
export function isDeltaMessage(buf: ArrayBuffer): boolean {
  if (buf.byteLength < 1) return false;
  const t = new DataView(buf).getUint8(0);
  return t >= MSG_MANIFEST && t <= MSG_ABORT;
}

function asArrayBuffer(data: unknown): ArrayBuffer | null {
  if (data instanceof ArrayBuffer) return data;
  if (ArrayBuffer.isView(data)) return data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer;
  return null;
}

// ─── Sender ───────────────────────────────────────────────────────────────────

export interface DeltaSendOptions {
  manifest: DeltaManifest;
  /** Read `len` bytes at `offset` from the source file (Tauri read in the app). */
  readChunk: (offset: number, len: number) => Promise<ArrayBuffer>;
  channel: DeltaChannel;
  onProgress?: (p: DeltaProgress) => void;
  /** How long to wait for the receiver's HAVE before declaring it a non-delta peer. */
  handshakeTimeoutMs?: number;
  /** How long to wait for the final ACK after DONE. */
  ackTimeoutMs?: number;
  /**
   * Delta-worth-it gate. Called once, right after the receiver's HAVE reveals how
   * much it already holds. Return false to ABORT the P2P transfer before any
   * chunk bytes move — the caller then falls back to the S3 release (whose eager
   * upload is already paid for, and whose egress usually beats a home upload for
   * a mostly-novel file). Return true (or omit) to proceed with the delta stream.
   * `dedupRatio` is the fraction of the file the receiver already has [0,1].
   */
  onHandshake?: (info: { missingBytes: number; totalBytes: number; dedupRatio: number }) => boolean;
}

export type DeltaSendResult =
  | { ok: true; bytesSent: number; chunksSent: number; chunksDeduped: number }
  | { ok: false; reason: "no-handshake" | "nack" | "channel-closed"; error?: string }
  | { ok: false; reason: "low-dedup"; dedupRatio: number; missingBytes: number };

/**
 * Run the sender side. Resolves `{ok:false, reason:"no-handshake"}` if the peer
 * never replies HAVE (old client / not delta-capable) — the caller should then
 * fall back to the normal engine send.
 */
export async function deltaSend(opts: DeltaSendOptions): Promise<DeltaSendResult> {
  const { manifest, readChunk, channel } = opts;
  const handshakeTimeoutMs = opts.handshakeTimeoutMs ?? 8000;
  const ackTimeoutMs = opts.ackTimeoutMs ?? 30000;

  return new Promise<DeltaSendResult>((resolve) => {
    let settled = false;
    let haveTimer: ReturnType<typeof setTimeout> | null = null;
    let ackTimer: ReturnType<typeof setTimeout> | null = null;
    const finish = (r: DeltaSendResult) => {
      if (settled) return;
      settled = true;
      if (haveTimer) { clearTimeout(haveTimer); haveTimer = null; }
      if (ackTimer) { clearTimeout(ackTimer); ackTimer = null; }
      resolve(r);
    };

    haveTimer = setTimeout(() => {
      finish({ ok: false, reason: "no-handshake" });
    }, handshakeTimeoutMs);

    const totalMissingBytesRef = { v: 0 };
    let sentBytes = 0;
    let chunksSent = 0;
    let chunksDeduped = 0;

    channel.onmessage = async (ev) => {
      // Already resolved (e.g. handshake timed out and the caller fell back to
      // another path): a late HAVE must not start streaming chunks anyway.
      if (settled) return;
      const buf = asArrayBuffer(ev.data);
      if (!buf || !isDeltaMessage(buf)) return;
      const type = new DataView(buf).getUint8(0);

      if (type === MSG_HAVE) {
        if (haveTimer) { clearTimeout(haveTimer); haveTimer = null; }
        let missing: number[];
        try {
          missing = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 1))).missing as number[];
        } catch { finish({ ok: false, reason: "no-handshake" }); return; }
        // Indices come from the peer. An out-of-range one used to throw below
        // (after the handshake timer was cleared), leaving this promise
        // pending forever.
        if (!Array.isArray(missing) || !missing.every(i => Number.isInteger(i) && i >= 0 && i < manifest.chunks.length)) {
          finish({ ok: false, reason: "nack", error: "bad HAVE from receiver" });
          return;
        }

        const total = manifest.fileSize;
        chunksDeduped = manifest.chunks.length - missing.length;
        totalMissingBytesRef.v = missing.reduce((s, i) => s + manifest.chunks[i].len, 0);
        const dedupedBytes = total - totalMissingBytesRef.v;

        // Delta-worth-it gate. The receiver has told us what it's missing; if it
        // already holds enough of the file, P2P delta moves only the changed
        // bytes and clearly wins. If it's mostly novel, bail BEFORE sending any
        // chunk — tell the receiver to fall back (MSG_ABORT) and let the caller
        // route to S3 instead. Checked here, after HAVE, so the decision uses the
        // real overlap rather than a guess.
        if (opts.onHandshake) {
          const dedupRatio = total > 0 ? dedupedBytes / total : 0;
          if (!opts.onHandshake({ missingBytes: totalMissingBytesRef.v, totalBytes: total, dedupRatio })) {
            try { channel.send(tagOnly(MSG_ABORT)); } catch { /* receiver will time out and fall back anyway */ }
            finish({ ok: false, reason: "low-dedup", dedupRatio, missingBytes: totalMissingBytesRef.v });
            return;
          }
        }

        sentBytes = 0;
        chunksSent = 0;
        opts.onProgress?.({ bytesDone: dedupedBytes, total, pct: total > 0 ? (dedupedBytes / total) * 100 : 100 });

        // Stream each missing chunk. Sequential read+send with a soft
        // backpressure cap on the channel's send buffer.
        try {
          for (const idx of missing) {
            if (channel.readyState && channel.readyState !== "open") {
              finish({ ok: false, reason: "channel-closed" }); return;
            }
            const ref = manifest.chunks[idx];
            const bytes = await readChunk(ref.offset, ref.len);
            channel.send(chunkMsg(idx, bytes));
            sentBytes += ref.len;
            chunksSent++;
            opts.onProgress?.({
              bytesDone: dedupedBytes + sentBytes,
              total,
              pct: total > 0 ? ((dedupedBytes + sentBytes) / total) * 100 : 100,
            });
            await maybeBackpressure(channel);
          }
          channel.send(tagOnly(MSG_DONE));
          ackTimer = setTimeout(() => finish({ ok: false, reason: "nack", error: "ack timeout" }), ackTimeoutMs);
        } catch (e) {
          finish({ ok: false, reason: "channel-closed", error: String((e as Error)?.message || e) });
        }
        return;
      }

      if (type === MSG_ACK) {
        finish({
          ok: true,
          bytesSent: sentBytes,
          chunksSent,
          chunksDeduped,
        });
        return;
      }

      if (type === MSG_NACK) {
        if (ackTimer) { clearTimeout(ackTimer); ackTimer = null; }
        let error = "assembly failed";
        try { error = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 1))).error || error; } catch { /* ignore */ }
        finish({ ok: false, reason: "nack", error });
        return;
      }
    };

    // Kick off: announce the manifest.
    try {
      channel.send(jsonMsg(MSG_MANIFEST, manifest));
    } catch (e) {
      finish({ ok: false, reason: "channel-closed", error: String((e as Error)?.message || e) });
    }
  });
}

// Soft backpressure: if the channel exposes bufferedAmount, wait for it to
// drain below a cap before sending more. RTCDataChannel does; the test stub
// doesn't, so this is a no-op there.
async function maybeBackpressure(channel: DeltaChannel): Promise<void> {
  const ch = channel as unknown as { bufferedAmount?: number; bufferedAmountLowThreshold?: number; addEventListener?: (e: string, cb: () => void, o?: object) => void; removeEventListener?: (e: string, cb: () => void) => void };
  const HIGH = 4 * 1024 * 1024;
  if (typeof ch.bufferedAmount !== "number" || ch.bufferedAmount < HIGH || !ch.addEventListener) return;
  ch.bufferedAmountLowThreshold = 1 * 1024 * 1024;
  await new Promise<void>((resolve) => {
    const done = () => { ch.removeEventListener?.("bufferedamountlow", done); resolve(); };
    ch.addEventListener!("bufferedamountlow", done);
    ch.addEventListener!("close", done, { once: true });
  });
}

// ─── Receiver ───────────────────────────────────────────────────────────────

export interface DeltaReceiveOptions {
  channel: DeltaChannel;
  store: DeltaStore;
  /** Where to write the assembled file. */
  outPath: (manifest: DeltaManifest) => string;
  onProgress?: (p: DeltaProgress) => void;
  /** Optional already-buffered first MANIFEST message (from the router peek). */
  firstMessage?: ArrayBuffer;
}

export interface DeltaReceiveResult {
  savedPath: string;
  fileName: string;
  fileSize: number;
  bytesReceived: number;
}

/**
 * Run the receiver side. Resolves once the file is assembled and ACKed, or
 * rejects on protocol/assembly failure.
 */
export function deltaReceive(opts: DeltaReceiveOptions): Promise<DeltaReceiveResult> {
  const { channel, store } = opts;
  return new Promise<DeltaReceiveResult>((resolve, reject) => {
    let manifest: DeltaManifest | null = null;
    let missingSet: Set<number> = new Set();
    let receivedMissing = 0;
    let dedupedBytes = 0;
    let receivedBytes = 0;
    let settled = false;
    // store.put is async (an IPC round-trip); DONE can arrive while the last
    // puts are still in flight. onDone waits for these before checking for
    // missing chunks, instead of failing a complete transfer as "incomplete".
    const pendingPuts = new Set<Promise<void>>();

    const fail = (err: string) => {
      if (settled) return;
      settled = true;
      try { channel.send(jsonMsg(MSG_NACK, { error: err })); } catch { /* ignore */ }
      reject(new Error(err));
    };

    const onManifest = async (buf: ArrayBuffer) => {
      if (manifest || settled) return;
      let parsed: DeltaManifest;
      try {
        parsed = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 1))) as DeltaManifest;
      } catch { fail("bad manifest"); return; }
      if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.chunks) ||
          !Number.isFinite(parsed.fileSize) || parsed.fileSize < 0) {
        fail("bad manifest"); return;
      }
      manifest = parsed;
      const hashes = manifest.chunks.map(c => c.hash);
      let haveFlags: boolean[];
      try { haveFlags = await store.have(hashes); } catch (e) { fail("store.have failed: " + String((e as Error)?.message || e)); return; }

      missingSet = new Set();
      dedupedBytes = 0;
      for (let i = 0; i < manifest.chunks.length; i++) {
        if (haveFlags[i]) dedupedBytes += manifest.chunks[i].len;
        else missingSet.add(i);
      }
      const missing = [...missingSet];
      opts.onProgress?.({ bytesDone: dedupedBytes, total: manifest.fileSize, pct: manifest.fileSize > 0 ? (dedupedBytes / manifest.fileSize) * 100 : 100 });
      channel.send(jsonMsg(MSG_HAVE, { missing }));
      if (missing.length === 0) {
        // Nothing to receive — sender will still send DONE; we could assemble
        // now, but we wait for DONE so the sender's state machine completes.
      }
    };

    const onChunk = async (buf: ArrayBuffer) => {
      if (!manifest || settled) return;
      if (buf.byteLength < CHUNK_HDR) { fail("truncated chunk"); return; }
      const v = new DataView(buf);
      const idx = v.getUint32(1, false);
      if (!missingSet.has(idx)) return; // dup or already-have
      const ref = manifest.chunks[idx];
      const data = buf.slice(CHUNK_HDR);
      if (data.byteLength !== ref.len) { fail("chunk length mismatch"); return; }
      missingSet.delete(idx);  // claim it now so a duplicate isn't put twice concurrently
      const put = store.put(ref.hash, data);
      pendingPuts.add(put);
      try { await put; } catch (e) { missingSet.add(idx); fail("store.put failed: " + String((e as Error)?.message || e)); return; }
      finally { pendingPuts.delete(put); }
      receivedMissing++;
      receivedBytes += ref.len;
      opts.onProgress?.({ bytesDone: dedupedBytes + receivedBytes, total: manifest.fileSize, pct: manifest.fileSize > 0 ? ((dedupedBytes + receivedBytes) / manifest.fileSize) * 100 : 100 });
    };

    const onDone = async () => {
      if (!manifest || settled) return;
      while (pendingPuts.size > 0) await Promise.allSettled([...pendingPuts]);
      if (settled) return;  // a put failed meanwhile
      if (missingSet.size > 0) {
        fail(`incomplete: ${missingSet.size} chunk(s) never arrived`);
        return;
      }
      let savedPath: string;
      try {
        savedPath = await store.assemble(manifest, opts.outPath(manifest));
      } catch (e) {
        fail("assemble failed: " + String((e as Error)?.message || e));
        return;
      }
      settled = true;
      try { channel.send(tagOnly(MSG_ACK)); } catch { /* ignore */ }
      resolve({ savedPath, fileName: manifest.fileName, fileSize: manifest.fileSize, bytesReceived: receivedBytes });
    };

    // Sender bailed after seeing our HAVE (too little overlap to be worth P2P).
    // Reject distinctly and WITHOUT a NACK — the sender has already moved on to
    // the S3 path; this just unblocks our caller so it can wait for that instead
    // of hanging until the channel dies.
    const onAbort = () => {
      if (settled) return;
      settled = true;
      reject(new Error("sender-aborted: low dedup, falling back to S3"));
    };

    channel.onmessage = (ev) => {
      const buf = asArrayBuffer(ev.data);
      if (!buf || buf.byteLength < 1) return;
      const type = new DataView(buf).getUint8(0);
      if (type === MSG_MANIFEST) void onManifest(buf);
      else if (type === MSG_CHUNK) void onChunk(buf);
      else if (type === MSG_DONE) void onDone();
      else if (type === MSG_ABORT) onAbort();
    };

    // If the router already peeked the MANIFEST off the wire, replay it.
    if (opts.firstMessage && isDeltaMessage(opts.firstMessage)) {
      const type = new DataView(opts.firstMessage).getUint8(0);
      if (type === MSG_MANIFEST) void onManifest(opts.firstMessage);
    }
  });
}
