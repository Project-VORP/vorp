// Speed benchmark harness for the streaming transfer engine.
//
//   pnpm -C packages/core build && node packages/core/bench/engine-bench.mjs
//
// "Measure first" (Winstein): before tuning CHUNK_SIZE / HIGH_WATER / parallelism
// in engine.ts, establish a repeatable baseline. This drives the REAL
// EngineSender/EngineReceiver over a simulated link with configurable bandwidth,
// one-way latency, and packet loss — no two machines, no Tauri.
//
// ⚠ RELATIVE TOOL, NOT A SPEEDOMETER. The event-loop/tick granularity of the
// model means absolute "goodput Mbps" runs well under the configured link rate
// (a constant factor). DO NOT read the Mbps column as real-link throughput.
// What IS trustworthy is the comparison BETWEEN rows and between engine versions:
//   • overhead — wire bytes / file size: protocol + FEC parity + retransmit waste
//   • retries  — SACK-driven retransmits; on a LOSSLESS row this should be ~0,
//                so any non-zero count is spurious (false gap detection)
//   • wall / goodput RATIO across rows — does change X make row Y faster?
// Use it as an A/B harness: record a baseline, change an engine constant, re-run,
// compare the same rows. The first thing it flags out of the box: multi-channel
// rows retransmit heavily on a lossless link while single-channel does not.

import { EngineSender, EngineReceiver } from "../dist/engine.js";
import { pathToFileURL } from "node:url";

// ─── Simulated data channel ───────────────────────────────────────────────────
// FIFO link draining at `bps`. bufferedAmount rises on send() and falls as bytes
// drain, exactly the signal the engine's backpressure loop watches. A fully
// drained message is delivered to the peer after `latencyMs`, dropped with
// probability `loss`. bufferedamountlow is edge-triggered on the downward cross,
// matching RTCDataChannel semantics (the engine re-arms a fresh listener each
// time it blocks).

const TICK_MS = 2;

class SimChannel {
  constructor(bps, latencyMs, loss) {
    this.bps = bps;
    this.latencyMs = latencyMs;
    this.loss = loss;
    this.readyState = "open";
    this.binaryType = "arraybuffer";
    this.onmessage = null;
    this.bufferedAmount = 0;
    this.bufferedAmountLowThreshold = 0;
    this._queue = [];           // [{ buf, size, sent }]
    this._listeners = { bufferedamountlow: new Set(), close: new Set() };
    this._wasAbove = false;
    this.peer = null;
    this.wireBytes = 0;         // total bytes pushed to send() — the overhead numerator
    this._rng = 0x2545f491;     // deterministic per-channel loss draws
  }
  _rand() { let x = this._rng; x ^= x << 13; x ^= x >>> 17; x ^= x << 5; this._rng = x >>> 0; return this._rng / 0x100000000; }
  addEventListener(type, cb) { this._listeners[type]?.add(cb); }
  removeEventListener(type, cb) { this._listeners[type]?.delete(cb); }
  _fire(type) { for (const cb of [...this._listeners[type]]) cb(); }
  send(buf) {
    if (this.readyState !== "open") throw new Error("send on closed channel");
    const size = buf.byteLength;
    this.wireBytes += size;
    this._queue.push({ buf, size, sent: 0 });
    this.bufferedAmount += size;
    if (this.bufferedAmount >= this.bufferedAmountLowThreshold) this._wasAbove = true;
  }
  tick(dtMs) {
    let budget = (this.bps * dtMs) / 1000; // bytes this tick
    while (budget > 0 && this._queue.length) {
      const h = this._queue[0];
      const take = Math.min(h.size - h.sent, budget);
      h.sent += take; budget -= take; this.bufferedAmount -= take;
      if (h.sent >= h.size) {
        this._queue.shift();
        if (this._rand() >= this.loss) {
          const data = h.buf;
          setTimeout(() => { if (this.peer && this.peer.onmessage) this.peer.onmessage({ data }); }, this.latencyMs);
        }
      }
    }
    // Edge-trigger bufferedamountlow on the downward crossing.
    if (this._wasAbove && this.bufferedAmount < this.bufferedAmountLowThreshold) {
      this._wasAbove = false;
      this._fire("bufferedamountlow");
    }
  }
}

function makeLink(n, bps, latencyMs, loss) {
  // n parallel channel pairs. Per-channel bandwidth = bps / n (the link's total
  // capacity is split across channels, so parallelism doesn't conjure bandwidth —
  // it only helps fill a high-BDP pipe the single-channel buffer cap can't).
  const send = [], recv = [];
  for (let i = 0; i < n; i++) {
    const a = new SimChannel(bps / n, latencyMs, loss);
    const b = new SimChannel(bps / n, latencyMs, loss);
    a.peer = b; b.peer = a;
    send.push(a); recv.push(b);
  }
  const all = [...send, ...recv];
  // Drain by REAL elapsed time, not the nominal TICK_MS. Node's setInterval(…, 2)
  // actually fires every ~10-16 ms under load; crediting only 2 ms of drain per
  // fire throttled the model to ~13% of the configured link rate and inflated
  // every timing (which in turn broke time-based RTO tuning). Measuring real dt
  // makes goodput track the link and makes the latencies the engine sees honest.
  let last = performance.now();
  const driver = setInterval(() => {
    const now = performance.now();
    const dt = now - last; last = now;
    for (const c of all) c.tick(dt);
  }, TICK_MS);
  return { send, recv, stop: () => clearInterval(driver), wireBytes: () => send.reduce((s, c) => s + c.wireBytes, 0) };
}

// ─── Synthetic file (in-memory, incompressible) ────────────────────────────────
// Backed by one Uint8Array; slice() returns a thin object whose arrayBuffer()
// resolves immediately. Using a real Node Blob here adds ~ms of per-chunk read
// latency that has nothing to do with the engine and swamps the link model — the
// app's File is backed by Tauri/OS reads, not a JS Blob, so this is more faithful.
function makeFile(name, size) {
  const u = new Uint8Array(size);
  let x = 0x9e3779b9;
  for (let i = 0; i < size; i++) { x ^= x << 13; x ^= x >>> 17; x ^= x << 5; u[i] = x & 0xff; }
  return { name, size, slice: (s, e) => ({ arrayBuffer: async () => u.buffer.slice(s, e) }) };
}

function mbps(bytesPerSec) { return (bytesPerSec * 8) / 1e6; }
function fmtBytes(n) { for (const u of ["B", "KB", "MB", "GB"]) { if (Math.abs(n) < 1024) return `${n.toFixed(1)} ${u}`; n /= 1024; } return `${n.toFixed(1)} TB`; }

async function runOne({ sizeMB, linkMbps, latencyMs, loss, parallel, watchdogMs, highWater }) {
  const size = sizeMB * 1024 * 1024;
  const bps = (linkMbps * 1e6) / 8;
  const link = makeLink(parallel, bps, latencyMs, loss);
  const file = makeFile("bench.bin", size);

  let senderProg = null;
  let recvProg = null;
  let resolveDone;
  const finished = new Promise((res) => { resolveDone = res; });
  // Receiver: onComplete via opts (resolves the wall-clock timer).
  new EngineReceiver(link.recv, {
    onComplete: (r) => resolveDone(r),
    onProgress: (p) => { recvProg = p; },
  });

  const sender = new EngineSender(link.send, (p) => { senderProg = p; }, highWater ? { highWater } : undefined);
  const t0 = performance.now();

  // Watchdog: the harness itself uncovered that the multi-channel path can
  // LIVELOCK under high latency (a 10 MB transfer that should take seconds
  // slept on timers for ~2 h before breaking loose). Cap each scenario so one
  // stall doesn't hang the suite — a timeout is reported as STALL, which is a
  // first-class result here, not a failure of the harness.
  const WATCHDOG_MS = watchdogMs ?? 45_000;
  let stalled = false;
  const transfer = (async () => { await sender.send(file); return finished; })();
  const res = await Promise.race([
    transfer.then((r) => r),
    new Promise((resolve) => setTimeout(() => { stalled = true; resolve(null); }, WATCHDOG_MS)),
  ]);
  const wallSec = (performance.now() - t0) / 1000;
  sender.stop();
  link.stop();

  const wire = link.wireBytes();
  const ok = !stalled && res && res.fileSize === size;
  const deliveredBytes = senderProg ? Math.min(size, (senderProg.ackedChunks || 0) * senderProg.chunkSize) : 0;
  return {
    ok,
    stalled,
    wallSec,
    goodputMbps: stalled ? mbps(deliveredBytes / wallSec) : mbps(size / wallSec),
    overhead: wire / size,
    wireBytes: wire,
    retries: senderProg ? senderProg.retries : 0,
    pct: senderProg ? (senderProg.ackedChunks / senderProg.totalChunks) * 100 : 0,
    senderProg,
    recvProg,
  };
}

export { SimChannel, makeLink, makeFile, runOne };

const SCENARIOS = [
  // name,                          sizeMB linkMbps latency loss parallel
  ["LAN     8MB  1Gbps  1ms p8",       8, 1000,   1,   0.00, 8],
  ["WiFi   10MB  100Mbps 8ms p5",     10,  100,   8,   0.00, 5],
  ["WAN    10MB  100Mbps 40ms p5",    10,  100,  40,   0.00, 5],
  ["Lossy  10MB  100Mbps 40ms 2% p5", 10,  100,  40,   0.02, 5],
  ["Single 10MB  100Mbps 8ms p1",     10,  100,   8,   0.00, 1],
  ["Single 10MB  100Mbps 40ms p1",    10,  100,  40,   0.00, 1],
];

async function main() {
  console.log("\nVORP engine benchmark  —  real EngineSender/Receiver over a simulated link");
  console.log("RELATIVE A/B tool: compare rows + engine versions. Mbps is model-limited, not a real link rate.");
  console.log("overhead = wire bytes / file size   ·   retries = SACK retransmits (should be ~0 on lossless rows)\n");
  console.log(`${"scenario".padEnd(32)} ${"model-goodput".padStart(13)} ${"wall".padStart(8)} ${"overhead".padStart(9)} ${"retries".padStart(8)}  ok`);
  for (const [name, sizeMB, linkMbps, latencyMs, loss, parallel] of SCENARIOS) {
    const r = await runOne({ sizeMB, linkMbps, latencyMs, loss, parallel });
    const status = r.stalled ? `STALL @${r.pct.toFixed(0)}%` : r.ok ? "ok" : "FAIL";
    console.log(
      `${name.padEnd(32)} ${(r.goodputMbps.toFixed(1) + " Mbps").padStart(13)} ${(r.wallSec.toFixed(2) + "s").padStart(8)} ` +
      `${("x" + r.overhead.toFixed(3)).padStart(9)} ${String(r.retries).padStart(8)}  ${status}`,
    );
  }
  console.log("\nReading it: lossless rows with high `retries` mean the SACK gap-detector is firing on");
  console.log("in-flight (not lost) chunks under cross-channel reordering — the top Phase-1 lead. Compare");
  console.log("the single-channel rows (retries 0) against the multi-channel ones to see the cost.\n");
}

// Only run the suite when invoked directly (not when imported by a repro).
// pathToFileURL normalizes Windows drive letters + slash count so the compare
// works cross-platform (a hand-built `file://` string does not).
if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => { console.error(e); process.exit(1); });
}
