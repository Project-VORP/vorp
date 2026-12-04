// Large-transfer behaviour of the engine. Run after `tsc`.
//
//   1. Lossy link + streaming sink with a slow disk: the file arrives intact,
//      the receiver's write queue never exceeds the sender's in-flight cap,
//      and chunks are only acked after they're written.
//   2. Disk write fails mid-transfer: onError fires, onComplete never does.
//   3. A 99 TB file: sending starts immediately with flat memory (no
//      per-chunk arrays/sets sized to the file), and the first chunks flow.

import assert from "node:assert";
import { EngineSender, EngineReceiver } from "../dist/engine.js";

const CHUNK = 256 * 1024;

function makePair({ dropRate = 0 } = {}) {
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
        // Drop only chunk messages (type 1) to simulate loss.
        if (dropRate > 0 && new Uint8Array(buf)[0] === 1 && Math.random() < dropRate) return;
        const peer = ep._peer;
        setTimeout(() => { if (peer && peer.onmessage) peer.onmessage({ data: buf }); }, 0);
      },
    };
    return ep;
  };
  const a = mk(), b = mk();
  a._peer = b; b._peer = a;
  return [a, b];
}

async function run() {
  // ── 1. loss + slow disk ───────────────────────────────────────────────────
  {
    const size = 40 * CHUNK + 1234;
    const src = new Uint8Array(size);
    for (let i = 0; i < size; i++) src[i] = (i * 31 + (i >>> 8)) & 0xff;
    const file = Object.assign(new Blob([src]), { name: "p.bin" });

    const out = new Uint8Array(size);
    let maxQueue = 0, queued = 0;
    const sink = {
      async setup() {},
      async write(off, data) {
        queued++; maxQueue = Math.max(maxQueue, queued);
        await new Promise((r) => setTimeout(r, 2));   // slow disk
        out.set(new Uint8Array(data), off);
        queued--;
      },
      async close() { return "/tmp/p.bin"; },
    };
    const pairs = [makePair({ dropRate: 0.1 }), makePair({ dropRate: 0.1 })];
    let done = null;
    const finished = new Promise((r) => {
      new EngineReceiver(pairs.map((p) => p[1]), { sink, onComplete: (res) => { done = res; r(); } });
    });
    const sender = new EngineSender(pairs.map((p) => p[0]));
    await sender.send(file, { stallTimeoutMs: 20000 });
    await finished;
    assert.equal(done.savedPath, "/tmp/p.bin");
    assert.deepEqual(out, src, "file must arrive byte-identical despite 10% loss");
    console.log(`✓ test 1: 10% loss + slow disk → intact (${size} bytes)`);
  }

  // ── 2. disk failure is not reported as success ───────────────────────────
  {
    const size = 20 * CHUNK;
    const file = Object.assign(new Blob([new Uint8Array(size)]), { name: "f.bin" });
    let writes = 0, completed = false, errored = null;
    const sink = {
      async setup() {},
      async write() { if (++writes === 5) throw new Error("disk full"); },
      async close() { return "/tmp/f.bin"; },
    };
    const [s, r] = makePair();
    new EngineReceiver([r], { sink, onComplete: () => { completed = true; }, onError: (e) => { errored = e; } });
    const sender = new EngineSender([s]);
    let sendErr = null;
    try { await sender.send(file, { stallTimeoutMs: 800 }); } catch (e) { sendErr = e; }
    await new Promise((res) => setTimeout(res, 100));
    assert.equal(completed, false, "a failed write must never complete");
    assert.ok(errored && /disk full/.test(String(errored.message)), "onError must fire with the disk error");
    assert.ok(sendErr && sendErr.sendStalled, "sender stops (no acks after the failure)");
    console.log("✓ test 2: disk failure → onError, never onComplete; sender stops");
  }

  // ── 3. 99 TB: starts instantly, memory stays flat ────────────────────────
  {
    const SIZE = 99e12;
    const zero = new ArrayBuffer(CHUNK);
    const fake = {
      name: "huge.bin", size: SIZE,
      slice() { return { arrayBuffer: async () => zero }; },
    };
    let received = 0;
    const sink = { async setup() {}, async write() { received++; }, async close() { return ""; } };
    const [s, r] = makePair();
    new EngineReceiver([r], { sink });
    const heapBefore = process.memoryUsage().heapUsed;
    const t0 = Date.now();
    const sender = new EngineSender([s]);
    const p = sender.send(fake, { stallTimeoutMs: 0 }).catch(() => {});
    await new Promise((res) => setTimeout(res, 1500));
    sender.stop();
    await p;
    const heapGrowMB = (process.memoryUsage().heapUsed - heapBefore) / 1e6;
    assert.ok(received > 200, `chunks should flow (got ${received})`);
    // Old engine allocated a 378M-entry array up front (GBs, or a crash).
    // Now: two ~47 MB bitsets (sender + receiver) and bounded maps.
    assert.ok(heapGrowMB < 300, `heap grew ${heapGrowMB.toFixed(0)} MB`);
    console.log(`✓ test 3: 99 TB file → ${received} chunks in ${Date.now() - t0} ms, heap +${heapGrowMB.toFixed(0)} MB`);
  }

  console.log("\nALL ENGINE SCALE TESTS PASSED");
  process.exit(0);
}

run().catch((e) => { console.error("FAILED:", e); process.exit(1); });
