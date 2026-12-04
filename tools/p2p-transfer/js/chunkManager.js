/**
 * chunkManager.js
 * Binary frame protocol + adaptive chunk sizing + FEC.
 *
 * Frame layout (all big-endian):
 *
 *   CHUNK  [0]type [1..4]seq [5..8]total [9..12]sentMs(lo32) [13+]data
 *   PARITY [0]type [1..4]stripeStart [5..8]stripeCount [9..12]sentMs(lo32) [13+]xorData
 *   ACK    [0]type [1..4]seq [5..8]echoMs(lo32)
 *   NACK   [0]type [1..4]seq
 *   META   [0]type [9+]JSON
 *   DONE   [0]type
 *
 * FEC (Forward Error Correction):
 *   Chunks are grouped into stripes of STRIPE_SIZE (8).
 *   For each stripe the sender sends 1 XOR parity frame after the last data chunk.
 *   If exactly 1 chunk in a stripe is lost the receiver XORs the 7 received chunks
 *   with the parity to recover the missing one — no retransmit, no RTT penalty.
 *
 *   Cost:  1 extra frame per 8 data frames = 12.5% bandwidth overhead.
 *   Gain:  eliminates ~RTT latency penalty for the most common loss pattern.
 *          On a 100ms path with 2% loss on a 50GB file this saves ~minutes.
 *
 *   XOR recovery works because: P = C0 ⊕ C1 ⊕ … ⊕ C7
 *   So any missing Ci = P ⊕ (all other Cj)
 */

export const MSG = { META: 0, CHUNK: 1, ACK: 2, NACK: 3, DONE: 4, PARITY: 5 };

const HDR_BASE  = 9;
const CHUNK_HDR = 13;   // +4 sentMs
const PARITY_HDR = 13;  // same layout as CHUNK_HDR

export const STRIPE_SIZE = 8; // data chunks per parity group

// Chunk size bounds
const CHUNK_MIN   = 16  * 1024;
const CHUNK_START = 128 * 1024;
const CHUNK_MAX   = 1   * 1024 * 1024;

export class ChunkManager {
  constructor() {
    this.chunkSize = CHUNK_START;
  }

  // ── Plan ──────────────────────────────────────────────────────────────────

  buildPlan(fileSize) {
    const plan = [];
    let offset = 0, index = 0;
    while (offset < fileSize) {
      const length = Math.min(this.chunkSize, fileSize - offset);
      plan.push({ index, offset, length });
      offset += length;
      index++;
    }
    return plan;
  }

  // ── Frame builders ────────────────────────────────────────────────────────

  buildMeta(meta) {
    const payload = new TextEncoder().encode(JSON.stringify(meta));
    const buf     = new ArrayBuffer(HDR_BASE + payload.byteLength);
    new DataView(buf).setUint8(0, MSG.META);
    new Uint8Array(buf, HDR_BASE).set(payload);
    return buf;
  }

  buildChunk(index, total, dataBuffer, sentMs) {
    const buf  = new ArrayBuffer(CHUNK_HDR + dataBuffer.byteLength);
    const view = new DataView(buf);
    view.setUint8(0,  MSG.CHUNK);
    view.setUint32(1, index,  false);
    view.setUint32(5, total,  false);
    view.setUint32(9, sentMs & 0xFFFFFFFF, false);
    new Uint8Array(buf, CHUNK_HDR).set(new Uint8Array(dataBuffer));
    return buf;
  }

  /**
   * Build a parity frame for a stripe.
   * @param {number}   stripeStart  first chunk index in this stripe
   * @param {number}   stripeCount  number of data chunks in this stripe (≤ STRIPE_SIZE)
   * @param {ArrayBuffer[]} dataBuffers  the actual data for each chunk in the stripe
   * @param {number}   sentMs
   */
  buildParity(stripeStart, stripeCount, dataBuffers, sentMs) {
    const xor  = this._xorBuffers(dataBuffers);
    const buf  = new ArrayBuffer(PARITY_HDR + xor.byteLength);
    const view = new DataView(buf);
    view.setUint8(0,  MSG.PARITY);
    view.setUint32(1, stripeStart,  false);
    view.setUint32(5, stripeCount,  false);
    view.setUint32(9, sentMs & 0xFFFFFFFF, false);
    new Uint8Array(buf, PARITY_HDR).set(new Uint8Array(xor));
    return buf;
  }

  buildAck(index, echoMs) {
    const buf  = new ArrayBuffer(HDR_BASE + 4);
    const view = new DataView(buf);
    view.setUint8(0,  MSG.ACK);
    view.setUint32(1, index,  false);
    view.setUint32(5, echoMs & 0xFFFFFFFF, false);
    return buf;
  }

  buildNack(index) {
    const buf  = new ArrayBuffer(HDR_BASE);
    const view = new DataView(buf);
    view.setUint8(0,  MSG.NACK);
    view.setUint32(1, index, false);
    return buf;
  }

  buildDone() {
    const buf = new ArrayBuffer(HDR_BASE);
    new DataView(buf).setUint8(0, MSG.DONE);
    return buf;
  }

  // ── Frame parser ──────────────────────────────────────────────────────────

  parse(buffer) {
    const view = new DataView(buffer);
    const type = view.getUint8(0);

    switch (type) {
      case MSG.META: {
        const json = new TextDecoder().decode(new Uint8Array(buffer, HDR_BASE));
        return { type, ...JSON.parse(json) };
      }
      case MSG.CHUNK: {
        const index  = view.getUint32(1,  false);
        const total  = view.getUint32(5,  false);
        const sentMs = view.getUint32(9,  false);
        const data   = buffer.slice(CHUNK_HDR);
        return { type, index, total, sentMs, data };
      }
      case MSG.PARITY: {
        const stripeStart = view.getUint32(1, false);
        const stripeCount = view.getUint32(5, false);
        const sentMs      = view.getUint32(9, false);
        const data        = buffer.slice(PARITY_HDR);
        return { type, stripeStart, stripeCount, sentMs, data };
      }
      case MSG.ACK: {
        const index  = view.getUint32(1, false);
        const echoMs = view.getUint32(5, false);
        return { type, index, echoMs };
      }
      case MSG.NACK: {
        const index = view.getUint32(1, false);
        return { type, index };
      }
      case MSG.DONE:
        return { type };
      default:
        return null;
    }
  }

  // ── FEC helpers ───────────────────────────────────────────────────────────

  /**
   * XOR a list of ArrayBuffers together → single ArrayBuffer.
   * Handles variable-length buffers (last chunk in a stripe may be shorter).
   * Shorter buffers are zero-padded implicitly by Uint8Array initialization.
   */
  _xorBuffers(buffers) {
    const maxLen = Math.max(...buffers.map(b => b.byteLength));
    const out    = new Uint8Array(maxLen);
    for (const buf of buffers) {
      const src = new Uint8Array(buf);
      for (let i = 0; i < src.length; i++) out[i] ^= src[i];
    }
    return out.buffer;
  }

  /**
   * Recover a missing chunk using XOR parity.
   * @param {ArrayBuffer}   parityBuf  the received parity for this stripe
   * @param {ArrayBuffer[]} received   all OTHER data chunks in the stripe (not the missing one)
   * @param {number}        missingLen byte length of the missing chunk
   * @returns {ArrayBuffer}
   */
  recoverChunk(parityBuf, received, missingLen) {
    const all       = [parityBuf, ...received];
    const recovered = new Uint8Array(this._xorBuffers(all), 0, missingLen);
    return recovered.buffer.slice(0, missingLen);
  }

  // ── Chunk size adaptation ─────────────────────────────────────────────────

  adaptChunkSize(throughputBps, lossRate, rttMs = 0) {
    if (lossRate > 0.05) {
      this.chunkSize = Math.max(CHUNK_MIN, this.chunkSize * 0.75);
    } else if (rttMs > 150) {
      this.chunkSize = Math.max(CHUNK_MIN, this.chunkSize * 0.90);
    } else if (throughputBps > 100 * 1024 * 1024 && lossRate < 0.01 && rttMs < 20) {
      this.chunkSize = Math.min(CHUNK_MAX, this.chunkSize * 1.25);
    } else if (throughputBps > 20 * 1024 * 1024 && lossRate < 0.02 && rttMs < 50) {
      this.chunkSize = Math.min(CHUNK_MAX, this.chunkSize * 1.10);
    } else if (throughputBps > 20 * 1024 * 1024 && lossRate < 0.02) {
      this.chunkSize = Math.min(CHUNK_MAX, this.chunkSize * 1.05);
    } else if (throughputBps < 1 * 1024 * 1024) {
      this.chunkSize = Math.max(CHUNK_MIN, this.chunkSize * 0.85);
    }

    this.chunkSize = Math.round(this.chunkSize / 4096) * 4096 || CHUNK_MIN;
  }

  formatSpeed(bps) {
    if (bps >= 1024 * 1024) return `${(bps / (1024 * 1024)).toFixed(2)} MB/s`;
    if (bps >= 1024)        return `${(bps / 1024).toFixed(1)} KB/s`;
    return `${Math.round(bps)} B/s`;
  }
}
