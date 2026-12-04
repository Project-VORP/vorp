/**
 * sender.js
 *
 * 4 concurrent channel workers + FEC parity + BDP enforcement + measurements.
 *
 * BDP enforcement (the critical WAN fix):
 *   Every send decision checks:
 *     inFlightBytes ≥ 2 × throughput × RTT
 *   If inFlightBytes is below that, the pipe is not full — send more regardless
 *   of what cwnd says. cwnd is a congestion signal; BDP is a physics floor.
 *   The two don't conflict: cwnd can still shrink on loss, but it can never
 *   shrink below what the pipe physically needs to stay full.
 *
 * Stall detection:
 *   A stall is any moment where inFlightBytes < BDP.
 *   We accumulate stall time and expose it as a metric.
 *   On a healthy transfer, stall time should be near zero.
 *
 * Transmit delay elimination:
 *   Old code: sleep(1ms) whenever chInFlight >= cwnd, then recheck.
 *   This created artificial gaps — the pipe went idle waiting for the timer.
 *   New code: compute effectiveWindow = max(cwnd, BDP demand).
 *   Only sleep when BOTH cwnd AND BDP say we're full. Never sleep on
 *   cwnd alone if the pipe needs more data.
 */

import { MSG, STRIPE_SIZE } from './chunkManager.js';

const ADAPT_INTERVAL_MS    = 500;
const READAHEAD_SLOTS      = 4;
const CHANNEL_BUFFER_CAP   = 2 * 1024 * 1024; // 2MB per-channel backpressure

export class Sender {
  constructor(conn, cm, onProgress) {
    this.conn       = conn;
    this.cm         = cm;
    this.onProgress = onProgress;

    this._file    = null;
    this._plan    = [];
    this._queue   = [];

    this._inFlight      = new Map(); // index → { sentAt, timer, bytes, channelIdx }
    this._inFlightBytes = 0;         // total bytes currently in flight (not yet ACKed)
    this._acked         = new Set();
    this._active        = false;

    // FEC
    this._stripeBuffers = new Map(); // stripeIdx → ArrayBuffer[]
    this._stripeSent    = new Set();

    // Measurements
    this._bytesSent       = 0;
    this._retries         = 0;
    this._startTime       = 0;
    this._lastAdaptTime   = 0;
    this._stallTimeMs     = 0;       // accumulated time where inFlightBytes < BDP
    this._lastStallCheck  = 0;
    this._wasStalling     = false;
    this._stallStart      = 0;
  }

  // ── Public API ─────────────────────────────────────────────────────────────

  async send(file) {
    this._file      = file;
    this._active    = true;
    this._startTime = performance.now();
    this._lastAdaptTime  = this._startTime;
    this._lastStallCheck = this._startTime;

    this._plan  = this.cm.buildPlan(file.size);
    this._queue = this._plan.map(d => d.index);

    await this.conn.waitOpen();

    this.conn.channels[0].send(this.cm.buildMeta({
      fileName:    file.name,
      fileSize:    file.size,
      totalChunks: this._plan.length,
      chunkSize:   this.cm.chunkSize,
    }));

    await Promise.all([
      this._adaptLoop(),
      this._channelWorker(0),
      this._channelWorker(1),
      this._channelWorker(2),
      this._channelWorker(3),
    ]);

    this.conn.channels[0].send(this.cm.buildDone());
    this._emitProgress();
  }

  onAck(index) {
    const entry = this._inFlight.get(index);
    if (!entry) return;
    clearTimeout(entry.timer);
    this._inFlight.delete(index);
    this._inFlightBytes -= entry.bytes;
    if (this._inFlightBytes < 0) this._inFlightBytes = 0;
    this._acked.add(index);
    this.conn.channelCC[entry.channelIdx]?.onAck(entry.sentAt, entry.bytes);
  }

  onNack(index) {
    const entry = this._inFlight.get(index);
    if (!entry) return;
    clearTimeout(entry.timer);
    this._inFlight.delete(index);
    this._inFlightBytes -= entry.bytes;
    if (this._inFlightBytes < 0) this._inFlightBytes = 0;
    this._retries++;
    this.conn.channelCC[entry.channelIdx]?.onLoss();
    this._queue.unshift(index);
  }

  stop() { this._active = false; }

  // ── Per-channel worker ─────────────────────────────────────────────────────

  async _channelWorker(channelIdx) {
    const readahead = [];

    while (this._active) {
      const ch = this.conn.channels[channelIdx];
      const cc = this.conn.channelCC[channelIdx];

      if (!ch || ch.readyState !== 'open') { await this._yield(10); continue; }

      // Hard backpressure: SCTP buffer is full, must wait
      if (ch.bufferedAmount > CHANNEL_BUFFER_CAP) { await this._yield(5); continue; }

      // ── BDP enforcement ───────────────────────────────────────────────────
      // Compute how many chunks this channel needs in flight to fill its pipe.
      // Use max(cwnd, bdpDemand) as the effective window.
      // This means: cwnd can grow/shrink for congestion control, but we never
      // let the in-flight count drop below what's needed to saturate the path.
      const bdp           = cc.throughputBps * cc.srtt / 1000;  // bytes
      const bdpDemand     = bdp > 0
        ? Math.ceil((2 * bdp) / this.cm.chunkSize)
        : 0;
      const effectiveWin  = Math.max(cc.window, bdpDemand);
      const chInFlight    = this._inFlightForChannel(channelIdx);

      if (chInFlight >= effectiveWin) {
        // Pipe is truly full — yield but don't sleep long
        // Use 0ms yield (microtask) rather than 1ms timer to minimize gap
        await this._yield(0);
        continue;
      }
      // ── End BDP enforcement ───────────────────────────────────────────────

      // Fill read-ahead
      while (readahead.length < READAHEAD_SLOTS && this._queue.length > 0) {
        const idx = this._dequeue();
        if (idx === null) break;
        const desc  = this._plan[idx];
        const slice = this._file.slice(desc.offset, desc.offset + desc.length);
        readahead.push({ idx, promise: slice.arrayBuffer(), bytes: desc.length });
      }

      if (readahead.length === 0) {
        if (this._isDone()) break;
        await this._yield(5);
        continue;
      }

      const { idx, promise, bytes } = readahead.shift();
      const data = await promise;

      if (this._acked.has(idx)) continue;

      // Send immediately — no artificial delay
      const sentAt = performance.now();
      const frame  = this.cm.buildChunk(idx, this._plan.length, data, sentAt);
      ch.send(frame);

      this._bytesSent      += bytes;
      this._inFlightBytes  += bytes;
      cc.onSend();

      // FEC: send parity immediately when stripe is complete
      const parityFrame = this._trackForParity(idx, data, sentAt);
      if (parityFrame) ch.send(parityFrame); // zero delay — same tick as last data chunk

      const rto   = cc.retransmitTimeout;
      const timer = setTimeout(() => {
        if (!this._inFlight.has(idx)) return;
        const e = this._inFlight.get(idx);
        this._inFlight.delete(idx);
        this._inFlightBytes -= e.bytes;
        if (this._inFlightBytes < 0) this._inFlightBytes = 0;
        this._retries++;
        cc.onLoss();
        this._queue.unshift(idx);
      }, rto);

      this._inFlight.set(idx, { sentAt, timer, bytes, channelIdx });
    }
  }

  // ── FEC parity tracking ────────────────────────────────────────────────────

  _trackForParity(chunkIdx, data, sentAt) {
    const stripeIdx   = Math.floor(chunkIdx / STRIPE_SIZE);
    const stripeStart = stripeIdx * STRIPE_SIZE;
    const stripeEnd   = Math.min(stripeStart + STRIPE_SIZE, this._plan.length);
    const stripeCount = stripeEnd - stripeStart;

    if (!this._stripeBuffers.has(stripeIdx)) {
      this._stripeBuffers.set(stripeIdx, new Array(stripeCount).fill(null));
    }

    const buffers = this._stripeBuffers.get(stripeIdx);
    buffers[chunkIdx - stripeStart] = data;

    if (buffers.every(b => b !== null) && !this._stripeSent.has(stripeIdx)) {
      this._stripeSent.add(stripeIdx);
      this._stripeBuffers.delete(stripeIdx);
      return this.cm.buildParity(stripeStart, stripeCount, buffers, sentAt);
    }

    return null;
  }

  // ── Adapt loop + measurements ──────────────────────────────────────────────

  async _adaptLoop() {
    while (this._active && !this._isDone()) {
      await this._yield(ADAPT_INTERVAL_MS);

      const throughput = this.conn.totalThroughputBps();
      const lossRate   = this.conn.worstLossRate();
      const rttMs      = this.conn.bestRttMs();

      this.cm.adaptChunkSize(throughput, lossRate, rttMs);

      // Push BDP floor into each CC
      for (const cc of this.conn.channelCC) {
        cc.updateBdpFloor(this.cm.chunkSize);
      }

      // ── Stall measurement ────────────────────────────────────────────────
      // Stall = inFlightBytes < total BDP across all channels
      const totalBdp = this.conn.channelCC.reduce((sum, cc) => {
        return sum + (cc.throughputBps * cc.srtt / 1000);
      }, 0);

      const now      = performance.now();
      const isStall  = this._inFlightBytes < totalBdp && totalBdp > 0;

      if (isStall && !this._wasStalling) {
        this._stallStart   = now;
        this._wasStalling  = true;
      } else if (!isStall && this._wasStalling) {
        this._stallTimeMs += now - this._stallStart;
        this._wasStalling  = false;
      }

      this._emitProgress(throughput, totalBdp);
    }

    // Close any open stall window
    if (this._wasStalling) {
      this._stallTimeMs += performance.now() - this._stallStart;
    }
  }

  // ── Helpers ────────────────────────────────────────────────────────────────

  _dequeue() {
    while (this._queue.length > 0) {
      const idx = this._queue.shift();
      if (!this._acked.has(idx) && !this._inFlight.has(idx)) return idx;
    }
    return null;
  }

  _inFlightForChannel(channelIdx) {
    let count = 0;
    for (const entry of this._inFlight.values()) {
      if (entry.channelIdx === channelIdx) count++;
    }
    return count;
  }

  _isDone() {
    return this._queue.length === 0 &&
           this._inFlight.size === 0 &&
           this._acked.size >= this._plan.length;
  }

  _emitProgress(throughput, totalBdp) {
    if (!this.onProgress) return;
    const elapsed   = (performance.now() - this._startTime) / 1000;
    const tput      = throughput ?? this.conn.totalThroughputBps();
    const bdp       = totalBdp   ?? 0;

    // Utilization: how close are we to filling the pipe?
    // Ideal: inFlightBytes ≥ 2×BDP. Utilization = min(inFlightBytes / (2×BDP), 1)
    const utilization = bdp > 0
      ? Math.min(1, this._inFlightBytes / (2 * bdp))
      : 1;

    this.onProgress({
      bytesSent:       this._bytesSent,
      total:           this._file?.size || 0,
      throughputBps:   tput,
      retries:         this._retries,
      elapsedSec:      elapsed,
      inFlight:        this._inFlight.size,
      inFlightBytes:   this._inFlightBytes,
      windowSize:      this.conn.totalWindow(),
      chunkSize:       this.cm.chunkSize,
      buffered:        this.conn.totalBuffered(),
      // Measurements
      utilizationPct:  (utilization * 100).toFixed(1),
      stallTimeSec:    (this._stallTimeMs / 1000).toFixed(2),
      bdpBytes:        Math.round(bdp),
      channels:        this.conn.channelSnapshot(),
    });
  }

  // Use Promise.resolve() for 0ms yields — no timer overhead, no artificial gap
  _yield(ms) {
    return ms === 0
      ? Promise.resolve()
      : new Promise(r => setTimeout(r, ms));
  }
}
