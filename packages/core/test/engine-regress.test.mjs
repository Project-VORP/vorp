// Regression tests for transfer-engine bugs. Run after `tsc`.

import assert from "node:assert";
import { EngineSender, EngineReceiver } from "../dist/engine.js";
import { receiveFileStreamed } from "../dist/transfer.js";
import { deltaSend, deltaReceive } from "../dist/delta.js";

const CHUNK = 256 * 1024;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Channel pair. `filter(buf, ep)` returns false to drop a message.
function makePair(filter = () => true) {
  const mk = () => {
    let _onmessage = null;
    const listeners = {};
    const ep = {
      readyState: "open", bufferedAmount: 0, bufferedAmountLowThreshold: 0, binaryType: "arraybuffer",
      _peer: null,
      addEventListener(ev, fn) { (listeners[ev] ||= new Set()).add(fn); },
      removeEventListener(ev, fn) { listeners[ev]?.delete(fn); },
      get onmessage() { return _onmessage; },
      set onmessage(fn) { _onmessage = fn; },
      send(buf) {
        if (ep.readyState !== "open") throw new Error("closed");
        if (!filter(buf, ep)) return;
        const peer = ep._peer;
        setTimeout(() => { if (peer && peer.onmessage) peer.onmessage({ data: buf }); }, 0);
      },
      close() {
        for (const e of [ep, ep._peer]) {
          if (e.readyState === "closed") continue;
          e.readyState = "closed";
          for (const fn of e._listeners.close || []) fn();
        }
      },
      _listeners: listeners,
    };
    return ep;
  };
  const a = mk(), b = mk();
  a._peer = b; b._peer = a;
  return [a, b];
}

const isChunk = (buf, idx) => {
  const v = new DataView(buf);
  return v.getUint8(0) === 1 && buf.byteLength > 5 && v.getUint32(1, false) === idx;
};

async function run() {
  // ── 1. chunk 0 lost: sender must not declare success early ──────────────
  // The receiver's SACK encodes cumulative=-1 as 0xFFFFFFFF; read unsigned,
  // the sender treated every chunk as acked and finished with a hole.
  {
    let dropped = false;
    const [s, r] = makePair((buf) => {
      if (!dropped && isChunk(buf, 0)) { dropped = true; return false; }
      return true;
    });
    const size = 20 * CHUNK + 7;
    const src = new Uint8Array(size).map((_, i) => (i * 7) & 0xff);
    const out = new Uint8Array(size);
    let completed = false;
    new EngineReceiver([r], {
      sink: { async setup() {}, async write(off, d) { out.set(new Uint8Array(d), off); }, async close() { return "x"; } },
      onComplete: () => { completed = true; },
    });
    await new EngineSender([s]).send(Object.assign(new Blob([src]), { name: "a" }), { stallTimeoutMs: 10000 });
    await sleep(50);
    assert.ok(dropped, "test setup: chunk 0 was dropped");
    assert.ok(completed, "receiver must have the whole file once send() resolves");
    assert.deepEqual(out, src);
    console.log("✓ regress 1: late chunk 0 → sender waits for it, file intact");
  }

  // ── 2. every channel closes mid-transfer → send() rejects ───────────────
  {
    let n = 0;
    const [s, r] = makePair((buf) => { if (new Uint8Array(buf)[0] === 1 && ++n === 10) queueMicrotask(() => s.close()); return true; });
    new EngineReceiver([r], { sink: { async setup() {}, async write() {}, async close() { return "x"; } } });
    let err = null;
    try {
      await new EngineSender([s]).send(Object.assign(new Blob([new Uint8Array(40 * CHUNK)]), { name: "b" }), { stallTimeoutMs: 5000 });
    } catch (e) { err = e; }
    assert.ok(err && /closed/.test(err.message), "send must reject, got " + err);
    console.log("✓ regress 2: all channels closed → send() rejects instead of resolving");
  }

  // ── 3. empty file in sink mode: close only after setup ──────────────────
  {
    const [s, r] = makePair();
    let opened = false, closedBeforeOpen = false, result = null;
    const done = new Promise((res, rej) => {
      new EngineReceiver([r], {
        sink: {
          async setup() { await sleep(50); opened = true; },
          async write() {},
          async close() { if (!opened) closedBeforeOpen = true; return "empty.txt"; },
        },
        onComplete: (x) => { result = x; res(); },
        onError: rej,
      });
    });
    await new EngineSender([s]).send(Object.assign(new Blob([]), { name: "empty.txt" }));
    await done;
    assert.equal(closedBeforeOpen, false, "close() must not run before setup() finished");
    assert.equal(result.fileSize, 0);
    console.log("✓ regress 3: 0-byte file → setup then close");
  }

  // ── 4. sender closes the connection while the file is being flushed ─────
  {
    const [s, r] = makePair();
    const p = receiveFileStreamed({
      channels: [r],
      sink: {
        async setup() {}, async write() {},
        async close() { await sleep(100); return "/done.bin"; },   // slow fsync
      },
    });
    await new EngineSender([s]).send(Object.assign(new Blob([new Uint8Array(3 * CHUNK)]), { name: "c" }));
    s.close();   // what the app does right after send() resolves
    const res = await p;
    assert.equal(res.savedPath, "/done.bin");
    console.log("✓ regress 4: close during final flush → still delivered, not rejected");
  }

  // ── 5. malformed PARITY / CHUNK from the wire don't throw or complete ───
  {
    const [s, r] = makePair();
    let completed = false;
    new EngineReceiver([r], { onComplete: () => { completed = true; } });
    const meta = new TextEncoder().encode(JSON.stringify({ fileName: "m", fileSize: 2 * CHUNK, totalChunks: 2, chunkSize: CHUNK }));
    const mbuf = new Uint8Array(1 + meta.length); mbuf[0] = 0; mbuf.set(meta, 1);
    r.onmessage({ data: mbuf.buffer });
    // Parity for a stripe beyond the file, claiming 255 members.
    const par = new ArrayBuffer(6 + CHUNK); const pv = new DataView(par);
    pv.setUint8(0, 5); pv.setUint32(1, 8, false); pv.setUint8(5, 255);
    r.onmessage({ data: par });
    // Oversized chunk 1.
    const big = new ArrayBuffer(5 + CHUNK + 100); const bv = new DataView(big);
    bv.setUint8(0, 1); bv.setUint32(1, 1, false);
    r.onmessage({ data: big });
    await sleep(10);
    assert.equal(completed, false);
    console.log("✓ regress 5: bogus parity / oversized chunk ignored");
  }

  // ── 6. delta: DONE arrives while the last store.put is still running ────
  {
    const a = { onmessage: null, readyState: "open" }, b = { onmessage: null, readyState: "open" };
    a.send = (buf) => queueMicrotask(() => b.onmessage && b.onmessage({ data: buf }));
    b.send = (buf) => queueMicrotask(() => a.onmessage && a.onmessage({ data: buf }));
    const map = new Map();
    const store = {
      async have(h) { return h.map((x) => map.has(x)); },
      async put(h, d) { await sleep(30); map.set(h, d); },   // IPC-like latency
      async assemble() { return "out"; },
    };
    const manifest = { fileName: "d", fileSize: 20, chunkerVersion: 1, chunks: [{ hash: "h1", offset: 0, len: 10 }, { hash: "h2", offset: 10, len: 10 }] };
    const recvP = deltaReceive({ channel: b, store, outPath: () => "out" });
    const sendRes = await deltaSend({ manifest, channel: a, readChunk: async (o, l) => new ArrayBuffer(l) });
    const recvRes = await recvP;
    assert.ok(sendRes.ok, JSON.stringify(sendRes));
    assert.equal(recvRes.bytesReceived, 20);
    console.log("✓ regress 6: delta DONE during pending put → waits, completes");
  }

  // ── 7. delta: out-of-range HAVE index → resolves instead of hanging ─────
  {
    const a = { onmessage: null, readyState: "open" };
    a.send = (buf) => {
      if (new Uint8Array(buf)[0] !== 0x10) return;
      const have = new TextEncoder().encode(JSON.stringify({ missing: [99] }));
      const m = new Uint8Array(1 + have.length); m[0] = 0x11; m.set(have, 1);
      queueMicrotask(() => a.onmessage({ data: m.buffer }));
    };
    const manifest = { fileName: "d", fileSize: 10, chunkerVersion: 1, chunks: [{ hash: "h1", offset: 0, len: 10 }] };
    const res = await Promise.race([
      deltaSend({ manifest, channel: a, readChunk: async (o, l) => new ArrayBuffer(l) }),
      sleep(2000).then(() => "hung"),
    ]);
    assert.notEqual(res, "hung");
    assert.equal(res.ok, false);
    console.log("✓ regress 7: bad HAVE index → clean failure, no hang");
  }

  console.log("\nALL ENGINE REGRESSION TESTS PASSED");
  process.exit(0);
}

run().catch((e) => { console.error("FAILED:", e); process.exit(1); });
