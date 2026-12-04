// Regression tests for engine timing: minimized-window timer throttling, slow
// links, and the fewer-channels option. Run after `tsc`.
//
//   1. With every timer stretched to >= 1 s (what Chromium does to a hidden
//      window), a small transfer still finishes fast: the sender's pump wakes
//      on SACK arrival instead of a 5 ms timer.
//   2. The receiver acks from the data path (time- and count-based), not only
//      from its 50 ms interval, so acks keep flowing when that timer is
//      throttled.
//   3. A slow-but-healthy link (each chunk takes ~1 s) is NOT aborted by a
//      short base stall limit: the limit stretches with the measured rate.
//   4. A slow link that then dies still trips the stall backstop.
//   5. maxChannels: chunks only go out on the first N channels and the file
//      still arrives intact (via sendFile, which passes the option through).

import assert from "node:assert";
import { EngineSender, EngineReceiver } from "../dist/engine.js";
import { sendFile } from "../dist/transfer.js";

const CHUNK = 256 * 1024;
const realSetTimeout = globalThis.setTimeout;
const realSetInterval = globalThis.setInterval;
const realClearInterval = globalThis.clearInterval;
const sleep = (ms) => new Promise((r) => realSetTimeout(r, ms));

const file = (bytes, name = "f.bin") => Object.assign(new Blob([bytes]), { name });
const pattern = (n) => new Uint8Array(n).map((_, i) => (i * 31 + 7) & 0xff);
const msgType = (buf) => new DataView(buf).getUint8(0);

// Simulate Chromium's hidden-window throttling: any timer with a delay waits
// at least 1 s. Zero-delay timers and microtasks are left alone.
function throttleTimers() {
  globalThis.setTimeout = (fn, ms, ...a) => realSetTimeout(fn, ms > 0 ? Math.max(ms, 1000) : ms, ...a);
  globalThis.setInterval = (fn, ms, ...a) => realSetInterval(fn, Math.max(ms || 0, 1000), ...a);
  return () => { globalThis.setTimeout = realSetTimeout; globalThis.setInterval = realSetInterval; };
}

// In-process channel pair; send() delivers to the peer on a microtask.
function makePair() {
  const mk = () => {
    let _onmessage = null;
    const listeners = {};
    const ep = {
      readyState: "open", bufferedAmount: 0, bufferedAmountLowThreshold: 0, binaryType: "arraybuffer",
      _peer: null, sent: [],
      addEventListener(ev, fn) { (listeners[ev] ||= new Set()).add(fn); },
      removeEventListener(ev, fn) { listeners[ev]?.delete(fn); },
      get onmessage() { return _onmessage; },
      set onmessage(fn) { _onmessage = fn; },
      send(buf) {
        ep.sent.push(msgType(buf));
        const peer = ep._peer;
        queueMicrotask(() => { if (peer && peer.onmessage) peer.onmessage({ data: buf }); });
      },
    };
    return ep;
  };
  const a = mk(), b = mk();
  a._peer = b; b._peer = a;
  return [a, b];
}

// Sender endpoint with a rate-limited, bufferedAmount-reporting wire. Messages
// queue on the sender side and are delivered whole once `rateBps` worth of
// bytes has drained. `dieAfterBytes` freezes the wire after that many bytes
// (a peer that vanished with the channel nominally open).
function makeSlowPair(rateBps, { dieAfterBytes = Infinity } = {}) {
  const [s, r] = makePair();
  const queue = [];
  let budget = 0, drained = 0, last = performance.now();
  const listeners = {};
  s.addEventListener = (ev, fn) => { (listeners[ev] ||= new Set()).add(fn); };
  s.removeEventListener = (ev, fn) => { listeners[ev]?.delete(fn); };
  s.send = (buf) => {
    s.sent.push(msgType(buf));
    queue.push(buf);
    s.bufferedAmount += buf.byteLength;
  };
  const tick = realSetInterval(() => {
    const now = performance.now();
    budget += ((now - last) / 1000) * rateBps;
    last = now;
    while (queue.length && budget >= queue[0].byteLength && drained + queue[0].byteLength <= dieAfterBytes) {
      const buf = queue.shift();
      budget -= buf.byteLength;
      drained += buf.byteLength;
      const before = s.bufferedAmount;
      s.bufferedAmount -= buf.byteLength;
      if (before > s.bufferedAmountLowThreshold && s.bufferedAmount <= s.bufferedAmountLowThreshold) {
        for (const fn of [...(listeners.bufferedamountlow || [])]) fn();
      }
      queueMicrotask(() => r.onmessage && r.onmessage({ data: buf }));
    }
    if (!queue.length) budget = Math.min(budget, rateBps * 0.05);  // no hoarding while idle
  }, 10);
  return [s, r, () => realClearInterval(tick)];
}

async function run() {
  // ── 1. throttled timers: sender pump wakes on SACK, not a 5 ms timer ─────
  {
    const restore = throttleTimers();
    try {
      const [s, r] = makePair();
      const src = pattern(40 * CHUNK + 123);
      let got = null;
      const sender = new EngineSender([s]);
      const t0 = performance.now();
      const p = sender.send(file(src), { stallTimeoutMs: 10000 });  // attaches onmessage synchronously
      new EngineReceiver([r], { onComplete: (x) => { got = x; } });
      await p;
      const ms = performance.now() - t0;
      assert.ok(got, "receiver must complete");
      assert.deepEqual(new Uint8Array(await got.blob.arrayBuffer()), src);
      // The old idle loop slept setTimeout(5) → stretched to 1 s here.
      assert.ok(ms < 800, `send should finish without waiting on throttled timers, took ${ms.toFixed(0)} ms`);
      console.log(`✓ timing 1: timers throttled to 1 s → 10 MB send still done in ${ms.toFixed(0)} ms`);
    } finally { restore(); }
  }

  // ── 2. receiver acks from the data path, not only its interval timer ────
  {
    const restore = throttleTimers();
    try {
      const sacks = [];
      const ch = {
        readyState: "open", bufferedAmount: 0, binaryType: "arraybuffer", onmessage: null,
        addEventListener() {}, removeEventListener() {},
        send(buf) { if (msgType(buf) === 2) sacks.push(performance.now()); },
      };
      const rx = new EngineReceiver([ch]);
      const CS = 16, N = 200;
      const meta = new TextEncoder().encode(JSON.stringify({ fileName: "m", fileSize: CS * N, totalChunks: N, chunkSize: CS }));
      const mbuf = new Uint8Array(1 + meta.length); mbuf[0] = 0; mbuf.set(meta, 1);
      ch.onmessage({ data: mbuf.buffer });
      const chunk = (i) => { const b = new ArrayBuffer(5 + CS); const v = new DataView(b); v.setUint8(0, 1); v.setUint32(1, i, false); return b; };

      // Count trigger: a burst of 64+ chunks acks at once.
      for (let i = 0; i < 70; i++) ch.onmessage({ data: chunk(i) });
      assert.ok(sacks.length >= 1, "64 stored chunks must trigger a SACK immediately");
      const afterBurst = sacks.length;

      // Time trigger: one more chunk after > 50 ms acks, even though the
      // 50 ms interval is throttled to 1 s.
      await sleep(80);
      ch.onmessage({ data: chunk(70) });
      assert.ok(sacks.length > afterBurst, "a chunk arriving > 50 ms after the last SACK must be acked right away");
      rx.stop();
      console.log(`✓ timing 2: receiver acks from the data path (${sacks.length} SACKs, interval timer throttled)`);
    } finally { restore(); }
  }

  // ── 3. slow link (~2 Mbps, 1 s per chunk) survives a short base stall limit
  {
    const [s, r, stopWire] = makeSlowPair(256 * 1024);
    try {
      const src = pattern(3 * CHUNK);
      let got = null;
      const sender = new EngineSender([s]);
      const t0 = performance.now();
      const p = sender.send(file(src), { stallTimeoutMs: 300 });
      new EngineReceiver([r], { onComplete: (x) => { got = x; } });
      await p;
      const ms = performance.now() - t0;
      assert.ok(ms > 1500, `test setup: link should be slow (took ${ms.toFixed(0)} ms)`);
      assert.ok(got, "receiver must complete");
      assert.deepEqual(new Uint8Array(await got.blob.arrayBuffer()), src);
      console.log(`✓ timing 3: slow link, 1 s between acks vs 300 ms base → limit stretched, done in ${ms.toFixed(0)} ms`);
    } finally { stopWire(); }
  }

  // ── 4. slow link that then dies still trips the stall backstop ──────────
  {
    const [s, r, stopWire] = makeSlowPair(256 * 1024, { dieAfterBytes: CHUNK + 1024 });
    try {
      const sender = new EngineSender([s]);
      const t0 = performance.now();
      let err = null;
      const p = sender.send(file(pattern(6 * CHUNK)), { stallTimeoutMs: 300 });
      new EngineReceiver([r]);
      try { await p; } catch (e) { err = e; }
      const ms = performance.now() - t0;
      assert.ok(err && err.sendStalled, "a dead link must still be reported as stalled, got " + err);
      assert.ok(ms < 12000, `stall should fire soon after the wire stops, took ${ms.toFixed(0)} ms`);
      console.log(`✓ timing 4: slow link dies → sendStalled after ${ms.toFixed(0)} ms (not a hang)`);
    } finally { stopWire(); }
  }

  // ── 5. maxChannels: only the first N channels carry chunks ──────────────
  {
    const pairs = [makePair(), makePair(), makePair()];
    const senders = pairs.map(([a]) => a), receivers = pairs.map(([, b]) => b);
    const src = pattern(12 * CHUNK + 5);
    let got = null;
    const p = sendFile({ file: file(src), channels: senders, maxChannels: 1, stallTimeoutMs: 10000 });
    new EngineReceiver(receivers, { onComplete: (x) => { got = x; } });
    await p;
    const chunksOn = senders.map((c) => c.sent.filter((t) => t === 1).length);
    assert.ok(got, "receiver must complete");
    assert.deepEqual(new Uint8Array(await got.blob.arrayBuffer()), src);
    assert.ok(chunksOn[0] >= 12, `channel 0 should carry the chunks (${chunksOn})`);
    assert.equal(chunksOn[1] + chunksOn[2], 0, `channels 1-2 must carry no chunks (${chunksOn})`);
    console.log(`✓ timing 5: maxChannels=1 → chunks per channel ${JSON.stringify(chunksOn)}, file intact`);
  }

  console.log("\nALL ENGINE TIMING TESTS PASSED");
  process.exit(0);
}

run().catch((e) => { console.error("FAILED:", e); process.exit(1); });
