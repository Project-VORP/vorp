/**
 * engine.ts — Zero-overhead streaming transfer engine
 *
 * The key insight: stop reimplementing TCP in userspace. The browser's
 * RTCDataChannel already has a send buffer with backpressure signalling
 * (bufferedAmount / bufferedamountlow). Use THAT as flow control instead
 * of maintaining application-level congestion windows, RTT estimators,
 * BDP floors, and BBR probes.
 *
 * Performance model (1 GB file, 256 KB chunks = 4096 chunks):
 *   Old engine:  4096 setTimeout timers + 4096 ACK messages + 4096 CC updates
 *   This engine:  ~0 timers + ~200 SACK messages (50ms interval) + 0 CC math
 *
 * Design:
 *   1. bufferedAmount backpressure — send until buffer full, resume on
 *      bufferedamountlow event. Zero polling, zero application-level windows.
 *   2. Batch SACK every 50 ms (or 64 chunks), sent from the receive path with
 *      a timer backstop; one bitmap covers all channels. Replaces per-chunk
 *      ACKs. The sender's pumps wake on SACK arrival, not on short timers, so
 *      a hidden window's timer throttling doesn't slow the transfer.
 *   3. In-place assembly — receiver pre-allocates the output buffer on META
 *      and writes each chunk directly at its byte offset. Halves peak memory
 *      vs. Map<index, ArrayBuffer> + final copy.
 *   4. FEC (8+1 XOR parity) — recovers a single lost chunk per stripe
 *      instantly, no round-trip needed.
 *   5. Event-driven everywhere — no sleep loops, no polling.
 */

// ─── Protocol ────────────────────────────────────────────────────────────────

const MSG_META   = 0;  // [0][json...]
const MSG_CHUNK  = 1;  // [1][index:u32][data...]
const MSG_SACK   = 2;  // [2][cumulative:u32][highest:u32][bitmap...]
const MSG_DONE   = 4;  // [4]
const MSG_PARITY = 5;  // [5][stripeStart:u32][stripeCount:u8][data...]
const MSG_READY  = 6;  // [6]

const CHUNK_HDR  = 5;  // type(1) + index(4)
const PARITY_HDR = 6;  // type(1) + stripeStart(4) + stripeCount(1)
const SACK_HDR   = 9;  // type(1) + cumulative(4) + highest(4)

// ─── Tuning ──────────────────────────────────────────────────────────────────

export const STRIPE_SIZE = 8;

const CHUNK_SIZE       = 256 * 1024;       // 256 KB — safe cross-browser max
const HIGH_WATER       = 1 * 1024 * 1024;  // 1 MB send buffer cap per channel
const LOW_WATER        = 256 * 1024;       // resume-send threshold
const SACK_INTERVAL_MS = 50;              // receiver → sender SACK rate
// Acks are also sent from the receive path itself (not only the interval
// timer): once SACK_INTERVAL_MS has passed since the last one, or after this
// many newly stored chunks. Chromium throttles timers in a hidden/minimized
// window to ~1 per second, which used to slow a 50 ms ack clock to 1 s and
// starve the sender. Message events are not throttled, so acking from the
// data path keeps the loop running at link speed while minimized.
const SACK_EVERY_CHUNKS = 64;

// Retransmit timing (adaptive RTO, Jacobson/Karels). The channels are
// unreliable+unordered (maxRetransmits:0, ordered:false), so loss recovery is
// ours — but the OLD rule ("retransmit any unacked chunk below `highest` after
// 2 SACKs ≈ 100 ms") fired constantly under multi-channel reordering: a chunk
// can sit in a channel's 1 MB send buffer far longer than 100 ms before it hits
// the wire, while chunks on faster channels race ahead and lift `highest`. That
// produced a flood of retransmits of bytes that were never lost. Instead we time
// each send and only retransmit a chunk that's gone unacked longer than the
// measured round-trip allows — so reordering is tolerated and real loss still
// recovers. FEC still patches single-chunk stripe losses instantly; RTO is the
// fallback for the rest and for tail loss.
// The floor must exceed the cross-channel REORDER window, not just a bare RTT.
// With an unordered/unreliable mesh, a chunk can sit in one channel's send
// buffer (up to HIGH_WATER) while chunks on faster channels race ahead — on a
// slow link that buffer is ~hundreds of ms deep. Declaring loss before then just
// retransmits bytes that were always going to arrive. FEC already recovers the
// common single-chunk stripe loss instantly, so this conservative floor costs
// nothing on the fast path and only sets how long a genuinely-lost chunk waits
// before its RTO resend.
const MIN_RTO_MS  = 600;     // floor — must clear the worst-case reorder window
const MAX_RTO_MS  = 6000;    // ceiling — cap backoff so a dead path is noticed
const INIT_RTO_MS = 1200;    // before the first RTT sample lands

// Internal overall stall backstop. The pump loop has no per-operation deadline:
// it waits on the receiver's SACKs and on `bufferedamountlow`, both of which can
// go silent forever if the peer backgrounds/drops while leaving the channel
// nominally "open". The App.tsx wrapper watchdog was meant to catch this, but it
// re-arms on every onProgress — and the sender emits progress on a fixed 250 ms
// heartbeat regardless of real progress, so a stalled-but-alive engine kept
// resetting it and it never fired (the phantom "stuck at 100%"). This is the
// engine's own backstop, measured against ACTUAL ack progress (chunk-granular)
// and checked SYNCHRONOUSLY against performance.now() in the pump — so a
// CPU-pegged main thread that delays timers can't defeat it: the moment the loop
// runs again it sees the elapsed gap and aborts. 0 disables it.
const DEFAULT_STALL_MS = 30000;

// Slow-link stall scaling. On a ~128-300 kbps link one "round" of chunks (one
// 256 KB chunk per active channel, sent in parallel) can take longer than the
// 30 s base to be acknowledged, so a healthy-but-slow transfer was aborted as
// stalled. The effective limit is therefore
//     max(base, STALL_ROUNDS x activeChannels x CHUNK_SIZE / measuredRate)
// capped at MAX_STALL_MS. The rate is measured over a sliding window
// (STALL_WINDOW_FACTOR x the base timeout, at least STALL_WINDOW_MIN_MS) from
// bytes leaving the channels' send buffers and bytes acked. bufferedAmount
// only drops a whole message at a time (when it's handed to SCTP), so the
// window must span several 256 KB messages on a slow link: at 128 kbps one
// message is ~16 s, the default window is 120 s. Once a link really dies the
// window empties, the rate reads zero, the limit snaps back to the base and
// the stall fires (worst case ~window + base after a slow link dies). Fast
// links measure a high rate and keep the base limit exactly as before.
const STALL_ROUNDS = 4;
const MAX_STALL_MS = 10 * 60 * 1000;
const STALL_WINDOW_FACTOR = 4;
const STALL_WINDOW_MIN_MS = 5000;
const STALL_SAMPLE_MS = 100;    // min spacing of rate samples

// Pump idle backstop. A pump with nothing sendable now waits for a SACK (which
// frees the in-flight window or queues retransmits) and is woken the moment
// one arrives. This timeout only bounds how long it sleeps without one, so the
// stall clock is re-checked. Being event-driven, the pump no longer depends on
// a 5 ms timer that Chromium stretches to ~1 s in a hidden window.
const IDLE_WAIT_MS = 100;

// Max chunks sent but not yet acknowledged. Bounds memory on BOTH sides for
// any file size: the receiver acks only once a chunk is on disk, so this also
// caps its write queue (512 x 256 KB = 128 MB). Still far above the
// bandwidth-delay product of any real link (5 Gbps at 200 ms RTT).
const MAX_IN_FLIGHT = 512;

// FEC parity costs 1/STRIPE_SIZE extra bandwidth and receivers in streaming
// (sink) mode ignore it, so only send it for files small enough to be
// received in memory.
const FEC_MAX_BYTES = 64 * 1024 * 1024;

// Upper bound on SACK bitmap bits per message (2 KB). The sender's in-flight
// cap keeps the real gap far below this; it just guards against old senders.
const SACK_MAX_BITS = 16384;

/**
 * Fixed-size bit array, one bit per chunk. Replaces Set<number> for chunk
 * bookkeeping: a 99 TB file is ~378M chunks, which is past the JS Set/Map
 * limit (2^24 entries) but only ~47 MB as bits.
 */
class Bitset {
  private b: Uint8Array;
  count = 0;
  readonly size: number;
  constructor(n: number) {
    this.size = Number.isInteger(n) && n > 0 ? n : 0;
    this.b = new Uint8Array(Math.ceil(Math.max(1, this.size) / 8));
  }
  has(i: number): boolean {
    if (!(i >= 0 && i < this.size)) return false;
    return (this.b[i >>> 3] & (1 << (i & 7))) !== 0;
  }
  /** Sets bit i. Returns true if it was newly set. Out-of-range is a no-op
   *  (it used to bump `count` without storing anything, which could make a
   *  transfer look complete when it wasn't). */
  add(i: number): boolean {
    if (!(i >= 0 && i < this.size) || !Number.isInteger(i)) return false;
    const k = i >>> 3, m = 1 << (i & 7);
    if (this.b[k] & m) return false;
    this.b[k] |= m; this.count++; return true;
  }
}
// How long a backpressure-parked pump sleeps before waking to re-check the stall
// clock, for the case where `bufferedamountlow` never fires because the peer
// stopped draining. Cheap: the timer is cleared the instant the buffer drains.
const BACKPRESSURE_POLL_MS = 1000;

// ─── Protocol builders ───────────────────────────────────────────────────────

function buildMeta(meta: object): ArrayBuffer {
  const json = new TextEncoder().encode(JSON.stringify(meta));
  const buf = new ArrayBuffer(1 + json.byteLength);
  new DataView(buf).setUint8(0, MSG_META);
  new Uint8Array(buf, 1).set(json);
  return buf;
}

function buildChunk(index: number, data: ArrayBuffer): ArrayBuffer {
  const buf = new ArrayBuffer(CHUNK_HDR + data.byteLength);
  const v = new DataView(buf);
  v.setUint8(0, MSG_CHUNK);
  v.setUint32(1, index, false);
  new Uint8Array(buf, CHUNK_HDR).set(new Uint8Array(data));
  return buf;
}

function buildParity(stripeStart: number, count: number, buffers: ArrayBuffer[]): ArrayBuffer {
  const xor = xorBufs(buffers);
  const buf = new ArrayBuffer(PARITY_HDR + xor.byteLength);
  const v = new DataView(buf);
  v.setUint8(0, MSG_PARITY);
  v.setUint32(1, stripeStart, false);
  v.setUint8(5, count);
  new Uint8Array(buf, PARITY_HDR).set(new Uint8Array(xor));
  return buf;
}

function buildSack(cumulative: number, highest: number, bitmap: Uint8Array): ArrayBuffer {
  const buf = new ArrayBuffer(SACK_HDR + bitmap.byteLength);
  const v = new DataView(buf);
  v.setUint8(0, MSG_SACK);
  v.setUint32(1, cumulative, false);
  v.setUint32(5, highest, false);
  new Uint8Array(buf, SACK_HDR).set(bitmap);
  return buf;
}

function buildDone(): ArrayBuffer {
  const buf = new ArrayBuffer(1);
  new DataView(buf).setUint8(0, MSG_DONE);
  return buf;
}

function buildReady(): ArrayBuffer {
  const buf = new ArrayBuffer(1);
  new DataView(buf).setUint8(0, MSG_READY);
  return buf;
}

function parse(buf: ArrayBuffer): Record<string, unknown> | null {
  if (buf.byteLength < 1) return null;
  const v = new DataView(buf);
  const type = v.getUint8(0);

  if (type === MSG_META && buf.byteLength > 1) {
    try { return { type, ...JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 1))) }; }
    catch { return null; }
  }
  if (type === MSG_CHUNK && buf.byteLength > CHUNK_HDR)
    return { type, index: v.getUint32(1, false), data: buf.slice(CHUNK_HDR) };

  if (type === MSG_SACK && buf.byteLength >= SACK_HDR) {
    // The receiver encodes "nothing contiguous yet" (cumulative = -1) through
    // setUint32, which wraps it to 0xFFFFFFFF. Decode it back to -1; read as
    // unsigned it meant "everything up to index 4 billion is acked" and the
    // sender declared the whole file delivered whenever chunk 0 was late.
    const unwrap = (n: number) => (n === 0xFFFFFFFF ? -1 : n);
    return { type, cumulative: unwrap(v.getUint32(1, false)), highest: unwrap(v.getUint32(5, false)), bitmap: new Uint8Array(buf, SACK_HDR) };
  }

  if (type === MSG_PARITY && buf.byteLength > PARITY_HDR)
    return { type, stripeStart: v.getUint32(1, false), stripeCount: v.getUint8(5), data: buf.slice(PARITY_HDR) };

  if (type === MSG_DONE)  return { type };
  if (type === MSG_READY) return { type };
  return null;
}

// ─── Utility ─────────────────────────────────────────────────────────────────

function xorBufs(buffers: ArrayBuffer[]): ArrayBuffer {
  const len = Math.max(...buffers.map(b => b.byteLength));
  const out = new Uint8Array(len);
  for (const b of buffers) {
    const src = new Uint8Array(b);
    for (let i = 0; i < src.length; i++) out[i] ^= src[i];
  }
  return out.buffer;
}

// ─── Interfaces ──────────────────────────────────────────────────────────────

export interface EngineProgress {
  bytesSent: number;
  total: number;
  throughputBps: number;
  retries: number;
  elapsedSec: number;
  inFlight: number;
  inFlightBytes: number;
  windowSize: number;
  chunkSize: number;
  buffered: number;
  utilizationPct: string;
  stallTimeSec: string;
  ackedChunks: number;
  totalChunks: number;
}

export interface ReceiveResult {
  /** Present when the receiver buffered the file in memory (no sink). */
  blob?: Blob;
  /** Present when the receiver streamed straight to disk via a sink. */
  savedPath?: string;
  fileName: string;
  fileSize: number;
}

/**
 * A pluggable destination for received chunks. Provided when the caller
 * wants to bypass the in-memory _output buffer entirely (the only way
 * to receive files larger than ~1–4 GB on WebView2).
 *
 *   1. `setup()` runs once, after META — the sink can open a file handle
 *      sized for the incoming transfer.
 *   2. `write(offset, data)` runs once per chunk; chunks may arrive
 *      out-of-order so the sink must seek-write at offset.
 *   3. `close()` runs once on completion; the returned string becomes
 *      the `savedPath` on ReceiveResult.
 *
 * All three are async — the engine awaits them sequentially via an
 * internal write queue, so SACK ack timing reflects bytes durably
 * landed (not just bytes received off the wire).
 */
export interface ChunkSink {
  setup(meta: { fileName: string; fileSize: number; totalChunks: number; chunkSize: number }): Promise<void>;
  write(offset: number, data: ArrayBuffer): Promise<void>;
  close(): Promise<string>;
}

export interface ReceiverProgress {
  bytesReceived: number;
  total: number;
  pct: number;
  throughputBps: number;
  elapsedSec: number;
  chunksReceived: number;
  totalChunks: number;
}

// ─── Sender ──────────────────────────────────────────────────────────────────

/**
 * The subset of RTCDataChannel that EngineSender actually touches. A real
 * RTCDataChannel satisfies this structurally, so the production path is
 * unchanged — but it also lets the sender run inside a Web Worker against a
 * postMessage-backed proxy channel (see engineWorkerBridge.ts), where the real
 * channel stays pinned to the main thread and only buffers cross the boundary.
 */
export interface ChannelLike {
  readyState: string;
  bufferedAmount: number;
  bufferedAmountLowThreshold: number;
  onmessage: ((e: MessageEvent) => void) | null;
  send(data: ArrayBuffer): void;
  addEventListener(type: string, listener: (e?: unknown) => void, opts?: { once?: boolean }): void;
  removeEventListener(type: string, listener: (e?: unknown) => void): void;
}

export class EngineSender {
  private ch: ChannelLike[];
  private onProgress?: (p: EngineProgress) => void;

  private _file: File | null = null;
  private _total = 0;                                     // chunk count
  // Send order: retransmits first (small deque), then fresh chunks by counter.
  // Nothing here grows with file size.
  private _retx: number[] = [];
  private _retxQueued = new Set<number>();                 // members of _retx (bounded by in-flight)
  private _nextFresh = 0;
  private _acked = new Bitset(0);                          // chunks confirmed by SACK
  private _lastCum = -1;                                   // cumulative ack already applied
  private _active = false;
  private _ready  = false;

  // FEC bookkeeping (small files only, see FEC_MAX_BYTES)
  private _fec = false;
  private _stripes    = new Map<number, (ArrayBuffer | null)[]>();
  private _stripeSent = new Set<number>();

  // Stats
  private _bytesSent = 0;       // unique confirmed bytes (for progress %)
  private _retries   = 0;
  private _startTime = 0;

  // Retransmit timing — adaptive RTO over measured RTT.
  // In flight = sent, not yet acked. Bounded by MAX_IN_FLIGHT.
  private _sentAt        = new Map<number, number>();      // idx → last send time (ms)
  private _retransmitted = new Set<number>();              // idx resent since last ack (Karn: no RTT sample)
  private _srtt   = -1;                                     // smoothed RTT (-1 = no sample yet)
  private _rttvar = 0;                                      // RTT variance
  private _rto    = INIT_RTO_MS;                            // current retransmit timeout

  // Throughput (1-second sliding window over confirmed bytes)
  private _tpSamples: { t: number; b: number }[] = [];
  private _tpBps = 0;

  // Internal stall backstop — abort if ACK progress stops for this long.
  private _stallTimeoutMs = DEFAULT_STALL_MS;   // base (minimum) limit, from send() opts
  private _lastProgressAt  = 0;     // performance.now() of the last ack-count increase
  private _lastAckCount    = 0;     // _acked.size at the last progress mark
  // Slow-link scaling of the stall limit (see STALL_ROUNDS).
  private _bytesQueued = 0;                                  // bytes handed to ch.send()
  private _rateSamples: { t: number; drained: number; acked: number }[] = [];

  // Pumps parked with nothing to send; woken by SACKs / requeues / stop().
  private _waiters = new Set<() => void>();

  // Channels the pumps actually send chunks on (opts.maxChannels). SACKs are
  // still accepted on every channel.
  private _maxChannels: number;

  // Per-channel send-buffer cap. Overridable: on a fast link a 1 MB cap starves
  // the channel between bufferedamountlow refills (it drains faster than the
  // refill round-trip), capping utilization; a deeper buffer keeps the pipe
  // full. On a slow link a deep buffer is bufferbloat, but the adaptive RTO now
  // tolerates the extra queueing delay instead of mistaking it for loss.
  private _highWater: number;
  private _lowWater: number;

  constructor(
    channels: ChannelLike[],
    onProgress?: (p: EngineProgress) => void,
    opts?: {
      highWater?: number;
      lowWater?: number;
      /** Send chunks on at most this many of the given channels (default: all).
       *  On very slow links (~100-300 kbps) fewer parallel channels means each
       *  chunk finishes sooner and less data sits in send buffers; 1 is a good
       *  choice there. Fast links should keep the default. */
      maxChannels?: number;
    },
  ) {
    this.ch = channels;
    this.onProgress = onProgress;
    this._highWater = opts?.highWater ?? HIGH_WATER;
    this._lowWater  = opts?.lowWater ?? LOW_WATER;
    const mc = opts?.maxChannels;
    this._maxChannels = mc !== undefined && Number.isFinite(mc) && mc >= 1 ? Math.floor(mc) : Infinity;
  }

  /* ── public ────────────────────────────────────────────────────────── */

  async send(file: File, opts?: { stallTimeoutMs?: number }): Promise<void> {
    this._file   = file;
    this._active = true;
    this._startTime = performance.now();
    this._lastProgressAt = this._startTime;
    this._lastAckCount   = 0;
    this._stallTimeoutMs = opts?.stallTimeoutMs ?? DEFAULT_STALL_MS;
    this._total  = Math.ceil(file.size / CHUNK_SIZE);
    this._retx = [];
    this._retxQueued.clear();
    this._nextFresh = 0;
    this._acked = new Bitset(this._total);
    this._lastCum = -1;
    this._sentAt.clear();
    this._retransmitted.clear();
    this._bytesQueued = 0;
    this._rateSamples = [];
    this._fec = file.size <= FEC_MAX_BYTES;

    // Set backpressure thresholds
    for (const c of this.ch) c.bufferedAmountLowThreshold = this._lowWater;

    // Wait for receiver READY (event-driven, max 3 s fallback)
    let onReady: (() => void) | null = null;
    const readyP = new Promise<void>(r => { onReady = r; });

    for (const c of this.ch) {
      c.onmessage = (e) => {
        const m = parse(e.data as ArrayBuffer);
        if (!m) return;
        const t = m.type as number;
        if (t === MSG_READY) { this._ready = true; onReady?.(); this._wake(); }
        if (t === MSG_SACK)  { this._onSack(m); this._wake(); }
      };
    }
    await Promise.race([readyP, new Promise<void>(r => setTimeout(r, 3000))]);

    // META on the first OPEN channel. We used to hardcode ch[0], which
    // threw "RTCDataChannel.readyState is not 'open'" whenever ch[0] had
    // dropped between the caller's open-check and here — most commonly
    // when the recipient's app was backgrounded and WebView2 throttled
    // the transport. Pick a live channel instead; if every channel is
    // down, fail with a clear error so the caller falls back to the
    // queue cleanly rather than surfacing the cryptic browser message.
    const metaChannel = this.ch.find(c => c.readyState === 'open');
    if (!metaChannel) {
      throw new Error('All data channels closed before send (peer offline or backgrounded)');
    }
    const metaBuf = buildMeta({
      fileName: file.name, fileSize: file.size,
      totalChunks: this._total, chunkSize: CHUNK_SIZE,
    });
    metaChannel.send(metaBuf);
    this._bytesQueued += metaBuf.byteLength;

    // Progress ticker
    const tick = setInterval(() => this._emitProgress(), 250);

    // Run one pump per channel (up to maxChannels); they share the send
    // queue. try/finally so a stall abort (thrown from a pump) still tears the
    // ticker down instead of leaking a 250 ms interval after send() rejects.
    try {
      await Promise.all(this._pumpChannels().map(c => this._pump(c)));
    } finally {
      clearInterval(tick);
      this._wake();
    }

    // Every pump exits when its channel closes. If they ALL closed before the
    // receiver confirmed every chunk, the file did not arrive — don't resolve
    // as if it had (stop() is the only intentional early exit).
    if (this._active && !this._isDone()) {
      this._active = false;
      throw new Error('All data channels closed before the transfer finished');
    }

    // DONE on any still-open channel (the receiver listens on all of
    // them). Guard like META — by end-of-transfer a channel may have
    // closed.
    const doneChannel = this.ch.find(c => c.readyState === 'open');
    if (doneChannel) doneChannel.send(buildDone());
    this._emitProgress();
  }

  stop() { this._active = false; this._wake(); }

  /** Channels that carry chunks: the first `maxChannels` (default: all). */
  private _pumpChannels(): ChannelLike[] {
    return Number.isFinite(this._maxChannels) ? this.ch.slice(0, this._maxChannels) : this.ch;
  }

  /** Wake every pump parked in _waitForWork. */
  private _wake() {
    if (this._waiters.size === 0) return;
    const ws = [...this._waiters];
    this._waiters.clear();
    for (const w of ws) w();
  }

  /** Park until _wake() (SACK arrived, chunk requeued, stopped) or `ms` passes. */
  private _waitForWork(ms: number): Promise<void> {
    return new Promise<void>(resolve => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const fin = () => {
        if (timer !== undefined) clearTimeout(timer);
        this._waiters.delete(fin);
        resolve();
      };
      this._waiters.add(fin);
      timer = setTimeout(fin, ms);
    });
  }

  /* ── pump: the entire send loop per channel ────────────────────────── */

  private async _pump(ch: ChannelLike) {
    while (this._active) {
      if (ch.readyState !== 'open') break;
      this._checkStall();  // throws (and stops every pump) if acks have dried up

      const idx = this._dequeue();
      if (idx === null) {
        if (this._isDone()) break;
        // Nothing sendable right now (all sent and waiting on acks, or the
        // in-flight window is full). Park until a SACK frees the window or
        // queues a retransmit; the timeout only re-checks the stall clock.
        await this._waitForWork(IDLE_WAIT_MS);
        continue;
      }

      // Read chunk data
      const off = idx * CHUNK_SIZE;
      const len = Math.min(CHUNK_SIZE, this._file!.size - off);
      const data = await this._file!.slice(off, off + len).arrayBuffer();
      if (this._acked.has(idx)) continue;  // ACKed during read
      // The channel can close during the async read (peer backgrounded /
      // dropped). Don't send into a dead channel — and crucially, put the
      // index BACK so another pump (or a fresh transfer) resends it. Dropping
      // it here would orphan a chunk: it's no longer in `_queue`, and the RTO
      // scan only revisits indices in `_sent`, which this one never reached.
      if (ch.readyState !== 'open') { this._requeue(idx); break; }

      // Send. On a throw (channel died between the check and here) requeue
      // rather than orphan, then let this pump exit.
      const chunkBuf = buildChunk(idx, data);
      const chunkLen = chunkBuf.byteLength;   // read before send (a transfer may detach it)
      try {
        ch.send(chunkBuf);
      } catch {
        this._requeue(idx);
        break;
      }
      this._bytesQueued += chunkLen;
      this._sentAt.set(idx, performance.now());

      // FEC parity (fires when full stripe is collected)
      if (this._fec) this._trackParity(idx, data, ch);

      // Backpressure: pause until buffer drains. The wait is bounded so a
      // parked pump wakes periodically to re-check the stall clock — otherwise
      // a peer that stops draining (backgrounded/dead) never fires
      // `bufferedamountlow` and this await would never return.
      if (ch.bufferedAmount >= this._highWater) {
        await new Promise<void>(resolve => {
          let settled = false;
          let timer: ReturnType<typeof setTimeout>;
          const fin = () => {
            if (settled) return;
            settled = true;
            ch.removeEventListener('bufferedamountlow', fin);
            clearTimeout(timer);
            resolve();
          };
          ch.addEventListener('bufferedamountlow', fin);
          ch.addEventListener('close', fin, { once: true });  // safety valve: channel died
          timer = setTimeout(fin, BACKPRESSURE_POLL_MS);       // safety valve: never drains
        });
      }
    }
  }

  /* ── SACK handler ──────────────────────────────────────────────────── */

  private _onSack(m: Record<string, unknown>) {
    const cum     = m.cumulative as number;
    const highest = m.highest    as number;
    const bmp     = m.bitmap     as Uint8Array;
    const now     = performance.now();

    // Confirm a chunk, sampling its RTT the first time it's acked. Karn's
    // algorithm: skip the sample if the chunk was retransmitted, since we can't
    // tell which copy this ack answers.
    const confirm = (i: number) => {
      if (i < 0 || i >= this._total || !this._acked.add(i)) return;
      const sentAt = this._sentAt.get(i);
      if (sentAt !== undefined && !this._retransmitted.has(i)) this._updateRtt(now - sentAt);
      this._sentAt.delete(i);
      this._retransmitted.delete(i);
    };

    // Cumulative ACK: everything <= cum is confirmed. Only walk the part we
    // haven't applied yet, so total work over the transfer is O(chunks).
    if (cum > this._lastCum) {
      for (let i = this._lastCum + 1; i <= cum && i < this._total; i++) confirm(i);
      this._lastCum = cum;
    }

    // Selective ACK — bitmap bits beyond cumulative
    for (let i = 0; i < bmp.length * 8; i++) {
      const ci = cum + 1 + i;
      if (ci > highest) break;
      if (bmp[Math.floor(i / 8)] & (1 << (i % 8))) confirm(ci);
    }

    // RTO retransmit: any in-flight chunk not acked within the adaptive
    // timeout. Scans only the in-flight map (bounded by MAX_IN_FLIGHT), and
    // still covers a lost TAIL chunk that never lifts the receiver's `highest`.
    // Because RTO tracks the real round-trip (incl. send-buffer drain time), a
    // chunk that's merely queued on a slow parallel channel is NOT mistaken for
    // a loss.
    let timedOut = false;
    for (const [i, sentAt] of this._sentAt) {
      if (now - sentAt >= this._rto) {
        this._sentAt.set(i, now);          // reset timer so we don't pile on resends
        timedOut = true;
        // Still waiting in the retransmit queue (pumps parked on
        // backpressure)? Don't queue it a second time.
        if (this._retxQueued.has(i)) continue;
        this._retransmitted.add(i);
        this._retries++;
        this._retx.push(i);                // high-priority retransmit
        this._retxQueued.add(i);
      }
    }
    // Exponential backoff (RFC 6298 5.5). Without it a congested or dead path
    // re-sent the whole 512-chunk window every RTO forever. A fresh RTT sample
    // from a non-retransmitted chunk resets it via _updateRtt.
    if (timedOut) this._rto = Math.min(MAX_RTO_MS, this._rto * 2);

    // Forward-progress mark for the stall backstop — only when the confirmed
    // set actually GREW. A duplicate or idle SACK (same chunks re-acked) is a
    // sign of life but not progress, and must not refresh the clock, otherwise
    // a receiver that keeps SACKing the same prefix forever would never trip it.
    if (this._acked.count > this._lastAckCount) {
      this._lastAckCount  = this._acked.count;
      this._lastProgressAt = now;
      this._sampleRate(now, true);
    }

    // Throughput sample (based on confirmed chunks)
    this._sampleThroughput();
  }

  /** Abort the whole send if ACK progress has stalled past the timeout. Throws
   *  a tagged error that unwinds send() and stops every pump (via _active). The
   *  check is synchronous against performance.now(), so a delayed/starved timer
   *  can't hide a stall — the next pump iteration catches up the elapsed gap. */
  private _checkStall() {
    if (this._stallTimeoutMs <= 0) return;
    const now = performance.now();
    this._sampleRate(now, false);
    const since = now - this._lastProgressAt;
    if (since <= this._stallTimeoutMs) return;   // within the base limit
    const limit = this._effectiveStallMs(now);
    if (since > limit) {
      this._active = false;
      this._wake();
      const err = new Error(`engine send stalled (no ack progress for ${Math.round(limit / 1000)}s)`);
      (err as { sendStalled?: boolean }).sendStalled = true;
      throw err;
    }
  }

  /** Bytes that have left the active channels' send buffers (on the wire). */
  private _drainedBytes(): number {
    let buffered = 0;
    for (const c of this._pumpChannels()) buffered += c?.bufferedAmount ?? 0;
    return Math.max(0, this._bytesQueued - buffered);
  }

  /** Record a (time, drained, acked) sample for the stall-limit rate window. */
  private _sampleRate(now: number, force: boolean) {
    const s = this._rateSamples;
    const last = s[s.length - 1];
    if (!force && last && now - last.t < STALL_SAMPLE_MS) return;
    s.push({ t: now, drained: this._drainedBytes(), acked: this._acked.count * CHUNK_SIZE });
    // Keep one sample at or before the window start as the rate anchor.
    const window = this._rateWindowMs();
    while (s.length > 2 && s[1].t <= now - window) s.shift();
  }

  private _rateWindowMs(): number { return Math.max(STALL_WINDOW_MIN_MS, STALL_WINDOW_FACTOR * this._stallTimeoutMs); }

  /** Current stall limit: the base, stretched on a slow-but-moving link. */
  private _effectiveStallMs(now: number): number {
    const base = this._stallTimeoutMs;
    const s = this._rateSamples;
    if (s.length === 0) return base;
    const a = s[0];   // anchor: oldest sample at/just before the window start
    const dt = (now - a.t) / 1000;
    if (dt <= 0) return base;
    const drainRate = (this._drainedBytes() - a.drained) / dt;
    const ackRate = (this._acked.count * CHUNK_SIZE - a.acked) / dt;
    const rate = Math.max(drainRate, ackRate);
    if (!(rate > 0)) return base;   // nothing moved in the window: link is dead
    const live = this._pumpChannels().filter(c => c.readyState === 'open').length || 1;
    const needMs = (STALL_ROUNDS * live * CHUNK_SIZE / rate) * 1000;
    return Math.max(base, Math.min(MAX_STALL_MS, needMs));
  }

  /** Jacobson/Karels smoothed RTT → RTO, clamped. */
  private _updateRtt(sample: number) {
    if (sample <= 0) return;
    if (this._srtt < 0) {
      this._srtt = sample;
      this._rttvar = sample / 2;
    } else {
      this._rttvar = 0.75 * this._rttvar + 0.25 * Math.abs(sample - this._srtt);
      this._srtt   = 0.875 * this._srtt + 0.125 * sample;
    }
    this._rto = Math.min(MAX_RTO_MS, Math.max(MIN_RTO_MS, this._srtt + 4 * this._rttvar));
  }

  /* ── FEC ────────────────────────────────────────────────────────────── */

  private _trackParity(idx: number, data: ArrayBuffer, ch: ChannelLike) {
    const si    = Math.floor(idx / STRIPE_SIZE);
    // A retransmit of a chunk whose stripe parity already went out would
    // otherwise start a fresh stripe that never completes (a slow leak).
    if (this._stripeSent.has(si)) return;
    const start = si * STRIPE_SIZE;
    const end   = Math.min(start + STRIPE_SIZE, this._total);
    const count = end - start;
    if (!this._stripes.has(si)) this._stripes.set(si, new Array(count).fill(null));
    const bufs = this._stripes.get(si)!;
    bufs[idx - start] = data;
    if (bufs.every(Boolean) && !this._stripeSent.has(si)) {
      this._stripeSent.add(si);
      this._stripes.delete(si);
      if (ch.readyState === 'open') {
        const par = buildParity(start, count, bufs as ArrayBuffer[]);
        const parLen = par.byteLength;
        ch.send(par);
        this._bytesQueued += parLen;
      }
    }
  }

  /* ── helpers ────────────────────────────────────────────────────────── */

  private _dequeue(): number | null {
    // Retransmits first. These are already counted as in flight.
    while (this._retx.length) {
      const i = this._retx.shift()!;
      this._retxQueued.delete(i);
      if (!this._acked.has(i)) return i;
    }
    // Fresh chunks, only while the in-flight window has room.
    while (this._nextFresh < this._total && this._sentAt.size < MAX_IN_FLIGHT) {
      const i = this._nextFresh++;
      if (!this._acked.has(i)) return i;
    }
    return null;
  }

  /** Put back a chunk that never made it onto the wire. */
  private _requeue(idx: number) {
    // Another pump may be parked waiting for work this chunk now provides.
    this._wake();
    if (!this._sentAt.has(idx) && idx === this._nextFresh - 1) { this._nextFresh = idx; return; }  // the fresh chunk we just took
    if (this._retxQueued.has(idx)) return;
    this._retx.unshift(idx);
    this._retxQueued.add(idx);
  }

  private _isDone() { return this._acked.count >= this._total; }

  private _sampleThroughput() {
    const now = performance.now();
    const confirmed = this._acked.count * CHUNK_SIZE;
    this._tpSamples.push({ t: now, b: confirmed });
    while (this._tpSamples.length > 1 && this._tpSamples[0].t < now - 1000) this._tpSamples.shift();
    if (this._tpSamples.length >= 2) {
      const f = this._tpSamples[0], l = this._tpSamples[this._tpSamples.length - 1];
      const d = (l.t - f.t) / 1000;
      if (d > 0) this._tpBps = (l.b - f.b) / d;
    }
  }

  private _emitProgress() {
    if (!this.onProgress || !this._file) return;
    const confirmedBytes = Math.min(this._file.size, this._acked.count * CHUNK_SIZE);
    const buffered = this.ch.reduce((s, c) => s + (c?.bufferedAmount ?? 0), 0);
    this.onProgress({
      bytesSent:    confirmedBytes,
      total:        this._file.size,
      throughputBps: this._tpBps,
      retries:      this._retries,
      elapsedSec:   (performance.now() - this._startTime) / 1000,
      inFlight:     this._sentAt.size,
      inFlightBytes: this._sentAt.size * CHUNK_SIZE,
      windowSize:   0,
      chunkSize:    CHUNK_SIZE,
      buffered,
      utilizationPct: '0',
      stallTimeSec:   '0',
      ackedChunks:  this._acked.count,
      totalChunks:  this._total,
    });
  }
}

// ���── Receiver ────────────────────────────────────────────────────────────────

export interface ReceiverOptions {
  onProgress?: (p: ReceiverProgress) => void;
  onComplete?: (r: ReceiveResult) => void;
  /**
   * If provided, the engine streams chunks straight to this sink instead
   * of allocating a fileSize-sized Uint8Array in JS memory. Required for
   * files larger than ~1–4 GB (WebView2 heap cap). FEC is disabled in
   * sink mode — recovery still works via SACK retransmits.
   */
  sink?: ChunkSink;
  /**
   * Called instead of onComplete when the transfer can't finish correctly,
   * e.g. the disk is full or a write failed. The file is NOT complete.
   */
  onError?: (err: unknown) => void;
}

export class EngineReceiver {
  private ch: RTCDataChannel[];
  private onProgress?: (p: ReceiverProgress) => void;
  private onComplete?: (r: ReceiveResult) => void;
  private onError?: (err: unknown) => void;
  private _sink: ChunkSink | null = null;
  private _failed = false;
  private _stopped = false;
  private _lastEmit = 0;

  private _meta: { fileName: string; fileSize: number; totalChunks: number; chunkSize: number } | null = null;
  private _output: Uint8Array | null = null;   // pre-allocated — chunks write here directly (in-memory mode only)
  // _got = chunks received (dedup). _done = chunks safely stored: in sink
  // mode only once written to disk, which is what SACK reports, so a crash
  // or disk error never leaves the sender believing unwritten data landed.
  private _got    = new Bitset(0);
  private _done   = new Bitset(0);
  private _cumulative = -1;                     // highest contiguous index
  private _highest    = -1;                     // highest index seen
  private _bytesRx    = 0;
  private _startTime  = 0;
  private _assembled  = false;
  private _sackTimer: ReturnType<typeof setInterval> | null = null;
  private _lastSackAt = 0;          // performance.now() of the last SACK sent
  private _doneSinceSack = 0;       // chunks stored since the last SACK

  // FEC (in-memory mode only — sink mode skips this entirely)
  private _parity = new Map<number, { start: number; count: number; data: ArrayBuffer }>();

  // Sink mode write queue — chunks are pushed here on arrival and a
  // single async worker drains them sequentially through sink.write.
  // Single-worker is fine because disk is the bottleneck, and ordering
  // doesn't matter (sink seek-writes at offset).
  private _writeQueue: Array<{ idx: number; offset: number; data: ArrayBuffer }> = [];
  private _writerActive = false;
  private _writerError: unknown = null;
  private _setupPromise: Promise<void> | null = null;

  // Throughput
  private _tpTime  = 0;
  private _tpBytes = 0;
  private _tpBps   = 0;

  constructor(channels: RTCDataChannel[], opts: ReceiverOptions = {}) {
    this.ch = channels;
    this.onProgress = opts.onProgress;
    this.onComplete = opts.onComplete;
    this.onError = opts.onError;
    this._sink = opts.sink ?? null;

    for (const c of channels) {
      c.binaryType = 'arraybuffer';
      c.onmessage = (e) => this._handle(e.data as ArrayBuffer);
      const ready = () => { if (c.readyState === 'open') try { c.send(buildReady()); } catch {} };
      if (c.readyState === 'open') ready();
      else c.addEventListener('open', ready, { once: true });
    }
  }

  /* ── message router ─────────────────────────────────────────────────── */

  private _handle(buf: ArrayBuffer) {
    const m = parse(buf);
    if (!m) return;
    const t = m.type as number;
    if (t === MSG_META)   this._onMeta(m);
    if (t === MSG_CHUNK)  this._onChunk(m);
    if (t === MSG_PARITY) this._onParity(m);
    if (t === MSG_DONE)   this._onDone();
  }

  /* ── META ────────────────────────────────────────────────────────────── */

  private _onMeta(m: Record<string, unknown>) {
    if (this._stopped || this._writerActive) return;
    // META comes off the wire: reject anything whose numbers don't describe a
    // real chunked file, instead of sizing bitsets/buffers from garbage.
    const fileSize = m.fileSize as number, chunkSize = m.chunkSize as number, totalChunks = m.totalChunks as number;
    if (!Number.isSafeInteger(fileSize) || fileSize < 0 ||
        !Number.isSafeInteger(chunkSize) || chunkSize <= 0 ||
        totalChunks !== Math.ceil(fileSize / chunkSize) || totalChunks > 0xFFFFFFFF ||
        typeof m.fileName !== 'string') {
      this._fail(new Error('invalid transfer header from sender'));
      return;
    }
    this._meta = m as unknown as typeof this._meta;
    this._got = new Bitset(this._meta!.totalChunks);
    this._done = new Bitset(this._meta!.totalChunks);
    this._failed = false;
    this._parity.clear();
    this._writeQueue = [];
    this._writerActive = false;
    this._writerError = null;
    this._cumulative = -1;
    this._highest = -1;
    this._bytesRx = 0;
    this._assembled = false;
    this._startTime = performance.now();
    this._tpTime = this._startTime;
    this._tpBytes = 0;
    this._lastSackAt = this._startTime;
    this._doneSinceSack = 0;

    if (this._sink) {
      // Sink mode: kick off setup() async. Chunks that arrive before
      // setup completes queue up; the writer waits on _setupPromise
      // before draining. No in-memory output buffer — peak memory is
      // the queue depth × chunk size, which the writer keeps bounded.
      this._setupPromise = this._sink.setup(this._meta!).catch(e => {
        this._writerError = e;
        // eslint-disable-next-line no-console
        console.error('[engine] sink.setup failed:', e);
        this._fail(e);
      });
    } else {
      this._output = new Uint8Array(this._meta!.fileSize);  // single allocation
    }

    // The interval is a backstop (it re-acks when nothing new is arriving);
    // the data path acks on its own via _maybeSack, so a throttled timer in a
    // minimized window no longer slows the transfer.
    if (this._sackTimer) clearInterval(this._sackTimer);
    this._sackTimer = setInterval(() => this._sendSack(), SACK_INTERVAL_MS);
  }

  /* ── CHUNK — in-memory mode writes the output buffer; sink mode queues ── */

  private _onChunk(m: Record<string, unknown>) {
    if (!this._meta) return;
    const idx  = m.index as number;
    const data = m.data  as ArrayBuffer;
    if (this._failed || idx < 0 || idx >= this._meta.totalChunks) return;
    // Every chunk is exactly chunkSize except the last. A wrong-sized chunk
    // would throw a RangeError in-memory or write past EOF on disk.
    if (data.byteLength !== this._chunkLen(idx)) return;
    if (!this._got.add(idx)) return;   // duplicate

    this._bytesRx += data.byteLength;

    if (this._sink) {
      // Streaming mode: queue for the writer. The chunk only counts as done
      // (and gets acked) once it's on disk; see _kickWriter. The sender's
      // in-flight cap keeps this queue bounded.
      this._writeQueue.push({ idx, offset: idx * this._meta.chunkSize, data });
      void this._kickWriter();
    } else if (this._output) {
      // In-place write — zero-copy assembly
      this._output.set(new Uint8Array(data), idx * this._meta.chunkSize);
      this._markDone(idx);
      this._tryFec(Math.floor(idx / STRIPE_SIZE));
    }

    this._emitProgress();
    if (this._done.count === this._meta.totalChunks) void this._finish();
  }

  /* ── Sink writer worker ─────────────────────────────────────────────── */

  private async _kickWriter() {
    if (this._writerActive || !this._sink) return;
    this._writerActive = true;
    try {
      // Wait for setup() to land before the first write — chunks may
      // arrive on the wire before the sink has opened its file handle.
      if (this._setupPromise) await this._setupPromise;
      while (this._writeQueue.length > 0 && !this._writerError) {
        const item = this._writeQueue.shift()!;
        await this._sink.write(item.offset, item.data);
        this._markDone(item.idx);
        if (this._meta && this._done.count === this._meta.totalChunks) void this._finish();
      }
    } catch (e) {
      this._writerError = e;
      // eslint-disable-next-line no-console
      console.error('[engine] sink.write failed:', e);
      this._fail(e);
    } finally {
      this._writerActive = false;
    }
  }

  /* ── PARITY ─────────────────────────────────────────────────────────── */

  private _onParity(m: Record<string, unknown>) {
    if (!this._meta) return;
    // FEC needs random read access to previously-received chunks. In
    // sink mode they're already on disk and we don't (yet) read them
    // back to recover, so just drop parity. SACK retransmits still
    // close any gaps — slower than FEC, still correct.
    if (this._sink) return;
    const start = m.stripeStart as number;
    const count = m.stripeCount as number;
    const data  = m.data        as ArrayBuffer;
    // Must describe exactly one of our stripes, or recovery would index past
    // the file (RangeError) or "recover" chunks that don't exist.
    const expectedParityLen = Math.min(this._meta.chunkSize, this._meta.fileSize - start * this._meta.chunkSize);
    if (start % STRIPE_SIZE !== 0 || start >= this._meta.totalChunks ||
        count !== Math.min(STRIPE_SIZE, this._meta.totalChunks - start) ||
        data.byteLength !== expectedParityLen) return;
    this._parity.set(Math.floor(start / STRIPE_SIZE), { start, count, data });
    this._tryFec(Math.floor(start / STRIPE_SIZE));
  }

  private _tryFec(si: number) {
    const p = this._parity.get(si);
    if (!p || !this._meta || !this._output) return;
    const missing: number[] = [];
    for (let i = p.start; i < p.start + p.count; i++) if (!this._got.has(i)) missing.push(i);
    if (missing.length === 0) { this._parity.delete(si); return; }
    if (missing.length > 1) return;  // FEC can only recover 1

    const mi = missing[0];
    const rcv: ArrayBuffer[] = [];
    for (let i = p.start; i < p.start + p.count; i++) {
      if (i !== mi) {
        const off = i * this._meta.chunkSize;
        const len = Math.min(this._meta.chunkSize, this._meta.fileSize - off);
        rcv.push(new Uint8Array(this._output.subarray(off, off + len)).buffer as ArrayBuffer);
      }
    }
    const recLen = Math.min(this._meta.chunkSize, this._meta.fileSize - mi * this._meta.chunkSize);
    const rec = new Uint8Array(xorBufs([p.data, ...rcv]), 0, recLen);

    this._output.set(rec, mi * this._meta.chunkSize);
    this._got.add(mi);
    this._bytesRx += recLen;
    this._markDone(mi);
    this._parity.delete(si);
    this._emitProgress();
    if (this._done.count === this._meta.totalChunks) this._finish();
  }

  /* ── DONE ───────────────────────────────────────────────────────────── */

  private _onDone() {
    if (!this._meta) return;
    // Last-ditch FEC pass (in-memory mode only — sink mode disables FEC)
    if (!this._sink) {
      for (let si = 0; si < Math.ceil(this._meta.totalChunks / STRIPE_SIZE); si++) this._tryFec(si);
    }
    if (this._done.count === this._meta.totalChunks) void this._finish();
    this._sendSack();
  }

  /* ── assembly + SACK ────────────────────────────────────────────────── */

  private async _finish() {
    if (!this._meta || this._assembled || this._failed) return;
    if (!this._sink && !this._output) return;
    this._assembled = true;
    if (this._sackTimer) { clearInterval(this._sackTimer); this._sackTimer = null; }
    // Burst final SACK so sender unblocks even under loss
    this._sendSack();
    this._sendSack();

    if (this._sink) {
      // Drain any queued writes, then close. Polling here is acceptable
      // — it only runs once at end-of-transfer, and the queue is
      // typically empty by the time DONE arrives because the writer
      // races the SACK drain.
      while (this._writeQueue.length > 0 || this._writerActive) {
        await new Promise(r => setTimeout(r, 10));
      }
      // A 0-byte file has no writes to wait behind, so close() could race
      // ahead of setup() (closing a handle that isn't open yet).
      if (this._setupPromise) await this._setupPromise;
      if (this._writerError) {
        // Never report a broken file as delivered.
        this._fail(this._writerError);
        return;
      }
      if (this._stopped) return;
      // close() flushes the whole file to disk, which can take a long time on
      // a big file. Keep reporting progress meanwhile so a caller's "no data
      // for N seconds" watchdog doesn't abort (and delete) a finished file.
      const heartbeat = setInterval(() => { this._lastEmit = 0; this._emitProgress(); }, 1000);
      try {
        const savedPath = await this._sink.close();
        if (!this._stopped) this.onComplete?.({ savedPath, fileName: this._meta.fileName, fileSize: this._meta.fileSize });
      } catch (e) {
        // eslint-disable-next-line no-console
        console.error('[engine] sink.close failed:', e);
        this._fail(e);
      } finally {
        clearInterval(heartbeat);
      }
    } else if (this._output) {
      const blob = new Blob([this._output as Uint8Array<ArrayBuffer>]);
      this.onComplete?.({ blob, fileName: this._meta.fileName, fileSize: this._meta.fileSize });
    }
  }

  /** A chunk is safely stored (in memory, or written to disk). */
  private _markDone(idx: number) {
    if (!this._done.add(idx)) return;
    if (idx > this._highest) this._highest = idx;
    while (this._done.has(this._cumulative + 1)) this._cumulative++;
    this._doneSinceSack++;
    this._maybeSack();
  }

  /** Ack from the data path when enough time or chunks have gone by since the
   *  last SACK. Independent of timers, so it keeps working when the window is
   *  hidden and Chromium throttles setInterval to ~1 s. */
  private _maybeSack() {
    if (this._doneSinceSack >= SACK_EVERY_CHUNKS ||
        performance.now() - this._lastSackAt >= SACK_INTERVAL_MS) {
      this._sendSack();
    }
  }

  /** Every chunk is stored and the receiver is closing the file: the outcome
   *  will be reported via onComplete/onError, even if the channels close now. */
  get finishing(): boolean { return this._assembled; }

  /** Caller gave up (peer gone, cancelled): stop acking and never call back. */
  stop() {
    this._stopped = true;
    this._failed = true;
    this._writeQueue = [];
    if (this._sackTimer) { clearInterval(this._sackTimer); this._sackTimer = null; }
  }

  private _chunkLen(idx: number): number {
    const m = this._meta!;
    return Math.min(m.chunkSize, m.fileSize - idx * m.chunkSize);
  }

  /** Stop for good: no more acks, no completion. Reported once. */
  private _fail(err: unknown) {
    if (this._failed || this._stopped) return;
    this._failed = true;
    this._writeQueue = [];
    if (this._sackTimer) { clearInterval(this._sackTimer); this._sackTimer = null; }
    this.onError?.(err);
  }

  private _sendSack() {
    if (this._failed) return;
    if (this._cumulative < 0 && this._highest < 0) return;
    const bits  = Math.min(SACK_MAX_BITS, Math.max(0, this._highest - this._cumulative));
    const bytes = Math.ceil(bits / 8);
    const bmp   = new Uint8Array(bytes);
    for (let i = 0; i < bits; i++) {
      if (this._done.has(this._cumulative + 1 + i))
        bmp[Math.floor(i / 8)] |= 1 << (i % 8);
    }
    const msg = buildSack(this._cumulative, Math.min(this._highest, this._cumulative + bits), bmp);
    this._lastSackAt = performance.now();
    this._doneSinceSack = 0;
    for (const c of this.ch) {
      if (c.readyState === 'open') { try { c.send(msg); } catch {} break; }
    }
  }

  /* ── progress ───────────────────────────────────────────────────────── */

  private _emitProgress() {
    if (!this.onProgress || !this._meta) return;
    const now = performance.now();
    // At most ~5 updates a second (plus the final one): a per-chunk update
    // means hundreds of UI re-renders a second on a fast link.
    const finalUpdate = this._got.count === this._meta.totalChunks;
    if (!finalUpdate && now - this._lastEmit < 200) return;
    this._lastEmit = now;
    if (now - this._tpTime >= 200) {
      this._tpBps = (this._bytesRx - this._tpBytes) / ((now - this._tpTime) / 1000);
      this._tpTime = now; this._tpBytes = this._bytesRx;
    }
    // Clamp to file size. Without this, _bytesRx drifting past fileSize
    // (which happened on the broken persistent-p2p path when chunks were
    // accepted by multiple receive engines) gave 200%/300%/900% UI
    // readings that scared users into closing the app.
    const safeBytes = Math.min(this._bytesRx, this._meta.fileSize);
    this.onProgress({
      bytesReceived:  safeBytes,
      total:          this._meta.fileSize,
      pct:            this._meta.fileSize > 0 ? (safeBytes / this._meta.fileSize) * 100 : 0,
      throughputBps:  this._tpBps,
      elapsedSec:     (now - this._startTime) / 1000,
      chunksReceived: this._got.count,
      totalChunks:    this._meta.totalChunks,
    });
  }
}
