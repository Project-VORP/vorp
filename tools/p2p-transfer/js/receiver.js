/**
 * receiver.js
 *
 * Chunk reception, FEC recovery, ACK/NACK, and file reconstruction.
 *
 * FEC recovery:
 *   Chunks arrive in stripes of STRIPE_SIZE (8) + 1 parity frame.
 *   If exactly 1 data chunk in a stripe is missing when parity arrives,
 *   the receiver recovers it by XORing all received chunks with the parity:
 *
 *     missing = parity ⊕ chunk0 ⊕ chunk1 ⊕ … ⊕ chunk6
 *
 *   No retransmit needed. No RTT penalty. The recovered chunk is treated
 *   exactly like a received chunk — ACKed, counted toward completion.
 *
 *   If >1 chunk per stripe is missing, FEC can't recover and NACKs fire
 *   normally after NACK_DELAY_MS.
 *
 * NACK suppression:
 *   When parity for a stripe arrives with exactly 1 missing chunk,
 *   any pending NACK timer for that chunk is cancelled (FEC recovered it).
 */

import { MSG, STRIPE_SIZE } from './chunkManager.js';

const NACK_DELAY_MS = 4000;

export class Receiver {
  constructor(conn, cm, onProgress, onComplete) {
    this.conn       = conn;
    this.cm         = cm;
    this.onProgress = onProgress;
    this.onComplete = onComplete;

    this._meta          = null;
    this._chunks        = new Map(); // index → ArrayBuffer
    this._received      = 0;
    this._doneSignalled = false;
    this._startTime     = 0;

    this._lastProgressTime  = 0;
    this._lastProgressBytes = 0;
    this._throughput        = 0;

    this._gapTimers = new Map(); // index → NACK timer

    // FEC: parity frames buffered until we know if recovery is needed
    // stripeIdx → { stripeStart, stripeCount, data: ArrayBuffer }
    this._parityStore = new Map();
  }

  // ── Entry point ────────────────────────────────────────────────────────────

  handle(buffer, channelIdx) {
    const msg = this.cm.parse(buffer);
    if (!msg) return;

    switch (msg.type) {
      case MSG.META:   this._onMeta(msg);                break;
      case MSG.CHUNK:  this._onChunk(msg, channelIdx);   break;
      case MSG.PARITY: this._onParity(msg, channelIdx);  break;
      case MSG.DONE:   this._onDone();                   break;
    }
  }

  // ── Handlers ───────────────────────────────────────────────────────────────

  _onMeta(msg) {
    this._meta          = msg;
    this._chunks        = new Map();
    this._received      = 0;
    this._doneSignalled = false;
    this._startTime     = performance.now();
    this._lastProgressTime  = this._startTime;
    this._lastProgressBytes = 0;
    this._gapTimers.forEach(clearTimeout);
    this._gapTimers.clear();
    this._parityStore.clear();
  }

  _onChunk({ index, total, sentMs, data }, channelIdx) {
    if (!this._meta) return;

    if (this._chunks.has(index)) {
      this._ack(index, channelIdx, sentMs);
      return;
    }

    this._chunks.set(index, data);
    this._received += data.byteLength;

    if (this._gapTimers.has(index)) {
      clearTimeout(this._gapTimers.get(index));
      this._gapTimers.delete(index);
    }

    this._ack(index, channelIdx, sentMs);
    this._scheduleGapCheck(index, total);
    this._emitProgress();

    // Try FEC recovery for this chunk's stripe (may unblock a neighbour)
    this._tryFecRecovery(Math.floor(index / STRIPE_SIZE), channelIdx);

    if (this._chunks.size === total) this._assemble();
  }

  _onParity({ stripeStart, stripeCount, sentMs, data }, channelIdx) {
    if (!this._meta) return;

    const stripeIdx = Math.floor(stripeStart / STRIPE_SIZE);

    this._parityStore.set(stripeIdx, { stripeStart, stripeCount, data });

    // Attempt recovery right away
    this._tryFecRecovery(stripeIdx, channelIdx);
  }

  /**
   * Attempt to recover a missing chunk in the given stripe using XOR parity.
   * Succeeds only when: parity received + exactly 1 chunk missing in stripe.
   */
  _tryFecRecovery(stripeIdx, channelIdx) {
    const parity = this._parityStore.get(stripeIdx);
    if (!parity) return; // parity not yet arrived

    const { stripeStart, stripeCount } = parity;
    const stripeEnd = stripeStart + stripeCount;

    // Find missing chunks in this stripe
    const missing = [];
    for (let i = stripeStart; i < stripeEnd; i++) {
      if (!this._chunks.has(i)) missing.push(i);
    }

    if (missing.length === 0) {
      // All arrived — parity no longer needed
      this._parityStore.delete(stripeIdx);
      return;
    }

    if (missing.length > 1) {
      // Can't recover with XOR parity alone — NACKs will handle it
      return;
    }

    // Exactly 1 missing — recover it
    const missingIdx = missing[0];
    const received   = [];
    for (let i = stripeStart; i < stripeEnd; i++) {
      if (i !== missingIdx) received.push(this._chunks.get(i));
    }

    const missingDesc = this._meta && missingIdx < this._meta.totalChunks
      ? this._findChunkLength(missingIdx)
      : null;

    if (missingDesc === null) return;

    const recovered = this.cm.recoverChunk(parity.data, received, missingDesc);
    this._chunks.set(missingIdx, recovered);
    this._received += recovered.byteLength;

    // Cancel any pending NACK for the recovered chunk
    if (this._gapTimers.has(missingIdx)) {
      clearTimeout(this._gapTimers.get(missingIdx));
      this._gapTimers.delete(missingIdx);
    }

    // ACK the recovered chunk (it's effectively received)
    this._ack(missingIdx, channelIdx, 0);

    this._parityStore.delete(stripeIdx);
    this._emitProgress();

    console.debug(`[fec] recovered chunk ${missingIdx} via stripe ${stripeIdx} parity`);

    if (this._chunks.size === this._meta.totalChunks) this._assemble();
  }

  /**
   * Find the byte length of a specific chunk index.
   * All chunks are chunkSize except the last which may be smaller.
   */
  _findChunkLength(index) {
    const { fileSize, totalChunks, chunkSize } = this._meta;
    if (index === totalChunks - 1) {
      const rem = fileSize % chunkSize;
      return rem === 0 ? chunkSize : rem;
    }
    return chunkSize;
  }

  _onDone() {
    if (!this._meta || this._doneSignalled) return;
    this._doneSignalled = true;

    const total   = this._meta.totalChunks;
    const missing = [];
    for (let i = 0; i < total; i++) {
      if (!this._chunks.has(i)) missing.push(i);
    }

    if (missing.length === 0) {
      this._assemble();
    } else {
      // Try FEC one final pass before NACKing
      const stripes = new Set(missing.map(i => Math.floor(i / STRIPE_SIZE)));
      stripes.forEach(s => this._tryFecRecovery(s, 0));

      // NACK anything still missing after FEC attempt
      for (let i = 0; i < total; i++) {
        if (!this._chunks.has(i)) this._nack(i);
      }
    }
  }

  // ── Reconstruction ─────────────────────────────────────────────────────────

  _assemble() {
    if (!this._meta) return;
    const { fileName, fileSize, totalChunks } = this._meta;

    const out    = new Uint8Array(fileSize);
    let   offset = 0;

    for (let i = 0; i < totalChunks; i++) {
      const chunk = this._chunks.get(i);
      if (!chunk) { console.error(`Missing chunk ${i} at assembly`); return; }
      out.set(new Uint8Array(chunk), offset);
      offset += chunk.byteLength;
    }

    const blob    = new Blob([out]);
    const elapsed = (performance.now() - this._startTime) / 1000;
    console.log(`[receiver] assembled ${fileName} (${fileSize} bytes) in ${elapsed.toFixed(2)}s`);

    if (this.onComplete) this.onComplete(blob, fileName);
    this._cleanup();
  }

  // ── Gap / NACK detection ───────────────────────────────────────────────────

  _scheduleGapCheck(receivedIdx, total) {
    for (const idx of [receivedIdx - 1, receivedIdx + 1]) {
      if (idx < 0 || idx >= total) continue;
      if (this._chunks.has(idx) || this._gapTimers.has(idx)) continue;

      const timer = setTimeout(() => {
        // Before NACKing, see if FEC can save it
        const stripeIdx = Math.floor(idx / STRIPE_SIZE);
        this._tryFecRecovery(stripeIdx, 0);

        if (!this._chunks.has(idx)) this._nack(idx);
        this._gapTimers.delete(idx);
      }, NACK_DELAY_MS);

      this._gapTimers.set(idx, timer);
    }
  }

  // ── Control messages ───────────────────────────────────────────────────────

  _ack(index, preferredChannel = 0, sentMs = 0) {
    const ch = this.conn.channels[preferredChannel % this.conn.channels.length];
    if (ch && ch.readyState === 'open') {
      ch.send(this.cm.buildAck(index, sentMs));
    }
  }

  _nack(index) {
    const ch = this.conn.channels[0];
    if (ch && ch.readyState === 'open') {
      ch.send(this.cm.buildNack(index));
    }
  }

  // ── Progress ───────────────────────────────────────────────────────────────

  _emitProgress() {
    if (!this.onProgress) return;
    const now     = performance.now();
    const elapsed = (now - this._lastProgressTime) / 1000;

    if (elapsed >= 0.25) {
      const delta = this._received - this._lastProgressBytes;
      this._throughput = delta / elapsed;
      this._lastProgressTime  = now;
      this._lastProgressBytes = this._received;
    }

    const total    = this._meta?.fileSize || 1;
    const elapsed2 = (now - this._startTime) / 1000;

    this.onProgress({
      bytesReceived:  this._received,
      total,
      pct:            (this._received / total) * 100,
      throughputBps:  this._throughput,
      elapsedSec:     elapsed2,
      chunksReceived: this._chunks.size,
      totalChunks:    this._meta?.totalChunks || 0,
    });
  }

  _cleanup() {
    this._gapTimers.forEach(clearTimeout);
    this._gapTimers.clear();
    this._chunks.clear();
    this._parityStore.clear();
    this._meta = null;
  }
}
