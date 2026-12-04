// Standalone test for the EngineSender internal stall backstop. Run after a
// `tsc` build (the verify chain does this), exercising the sender over
// in-process mock RTCDataChannels.
//
// Verifies two things:
//   1. A receiver that goes silent mid-transfer (sends READY, never SACKs)
//      makes send() reject with a `sendStalled`-tagged error within the
//      configured timeout — instead of the pump spinning forever (the phantom
//      "stuck at 100%").
//   2. A live receiver still completes a normal transfer — i.e. the stall
//      backstop and the try/finally ticker teardown don't break the happy path.

import assert from "node:assert";
import { EngineSender, EngineReceiver } from "../dist/engine.js";
import { runSenderOnPort, bridgeSend } from "../dist/engineWorkerBridge.js";

const MSG_READY = 6;

function makeFile(size, name = "t.bin") {
  // Zero bytes are fine; the engine only cares about sizes and offsets here.
  const blob = new Blob([new Uint8Array(size)]);
  return Object.assign(blob, { name });
}

// A receiver that replies READY the instant the sender attaches its onmessage
// handler (so we skip the 3s ready-timeout), then drops every chunk and never
// SACKs — a peer that went silent with the channel still nominally "open".
function makeDeadReceiver() {
  let _onmessage = null;
  const ch = {
    readyState: "open",
    bufferedAmount: 0,
    bufferedAmountLowThreshold: 0,
    binaryType: "arraybuffer",
    addEventListener() {},
    removeEventListener() {},
    get onmessage() { return _onmessage; },
    set onmessage(fn) {
      _onmessage = fn;
      if (fn) {
        const ready = new ArrayBuffer(1);
        new DataView(ready).setUint8(0, MSG_READY);
        queueMicrotask(() => _onmessage && _onmessage({ data: ready }));
      }
    },
    send() { /* swallow META/chunks/DONE — never acks */ },
  };
  return ch;
}

// A bidirectional in-process endpoint: send() delivers async to its peer. Used
// to wire a real EngineSender to a real EngineReceiver.
function makeEndpoint() {
  let _onmessage = null;
  const listeners = {};
  const ep = {
    readyState: "open",
    bufferedAmount: 0,
    bufferedAmountLowThreshold: 0,
    binaryType: "arraybuffer",
    _peer: null,
    addEventListener(ev, fn) { (listeners[ev] ||= new Set()).add(fn); },
    removeEventListener(ev, fn) { listeners[ev]?.delete(fn); },
    get onmessage() { return _onmessage; },
    set onmessage(fn) { _onmessage = fn; },
    send(buf) {
      const peer = ep._peer;
      queueMicrotask(() => { if (peer && peer.onmessage) peer.onmessage({ data: buf }); });
    },
  };
  return ep;
}

async function run() {
  // ── Test 1: silent receiver → send() rejects sendStalled, quickly ──────────
  {
    const ch = makeDeadReceiver();
    const sender = new EngineSender([ch]);
    const start = Date.now();
    let threw = null;
    try {
      await sender.send(makeFile(4 * 256 * 1024), { stallTimeoutMs: 200 });
    } catch (e) { threw = e; }
    const elapsed = Date.now() - start;
    assert(threw, "expected send() to reject on a silent receiver");
    assert(threw.sendStalled === true, "stall error must be tagged sendStalled");
    assert(elapsed < 2000, `should abort near the 200ms timeout, took ${elapsed}ms`);
    console.log(`✓ test 1: silent receiver → sendStalled after ${elapsed}ms (not a hang)`);
  }

  // ── Test 2: live receiver → normal transfer still completes ────────────────
  {
    const a = makeEndpoint();
    const b = makeEndpoint();
    a._peer = b; b._peer = a;

    let completed = null;
    new EngineReceiver([b], { onComplete: r => { completed = r; } });
    const sender = new EngineSender([a]);

    const size = 6 * 256 * 1024;  // 6 chunks
    await sender.send(makeFile(size, "ok.bin"), { stallTimeoutMs: 5000 });

    // Let the receiver drain its final SACK/DONE handling.
    for (let i = 0; i < 50 && !completed; i++) await new Promise(r => setTimeout(r, 10));

    assert(completed, "live receiver should complete the transfer");
    assert.equal(completed.fileName, "ok.bin", "filename round-trips");
    assert.equal(completed.fileSize, size, "filesize round-trips");
    console.log(`✓ test 2: live receiver → transfer completed (${size} bytes, no false stall)`);
  }

  // ── Test 3: worker bridge → EngineSender-on-a-port still delivers ──────────
  // Proves the postMessage split (worker runs the engine, main owns the
  // channel) shuttles every byte correctly: real EngineReceiver on the far end,
  // a mock port pair standing in for the Worker boundary.
  {
    // In-process port pair: postMessage on one surfaces on the other's
    // onmessage. The mock ignores transfer-list neutering (irrelevant in Node).
    function makePortPair() {
      const a = { onmessage: null, postMessage: null };
      const b = { onmessage: null, postMessage: null };
      a.postMessage = (msg) => queueMicrotask(() => b.onmessage && b.onmessage({ data: msg }));
      b.postMessage = (msg) => queueMicrotask(() => a.onmessage && a.onmessage({ data: msg }));
      return { main: a, worker: b };
    }

    const real = makeEndpoint();      // sender-side real channel (main thread)
    const far  = makeEndpoint();      // receiver-side channel
    real._peer = far; far._peer = real;

    const { main, worker } = makePortPair();
    runSenderOnPort(worker);          // "Worker": hosts the EngineSender

    const size = 6 * 256 * 1024;
    let completed = null;
    let lastPct = 0;

    const sendP = bridgeSend({
      file: makeFile(size, "bridged.bin"),
      channels: [real],
      port: main,
      stallTimeoutMs: 5000,
      onProgress: (p) => { lastPct = p.total > 0 ? (p.bytesSent / p.total) * 100 : 0; },
    });

    // Receiver attaches after the bridge has wired real.onmessage, so its READY
    // reaches the worker-hosted sender (no 3s ready-timeout).
    new EngineReceiver([far], { onComplete: r => { completed = r; } });

    await sendP;
    for (let i = 0; i < 50 && !completed; i++) await new Promise(r => setTimeout(r, 10));

    assert(completed, "bridged transfer should complete on the receiver");
    assert.equal(completed.fileName, "bridged.bin", "filename survives the bridge");
    assert.equal(completed.fileSize, size, "filesize survives the bridge");
    assert(lastPct > 0, "progress should surface through the bridge");
    console.log(`✓ test 3: worker bridge → delivered ${size} bytes through a port (progress reached ${Math.round(lastPct)}%)`);
  }

  console.log("\nALL ENGINE TESTS PASSED");
}

run().catch(e => { console.error(e); process.exit(1); });
