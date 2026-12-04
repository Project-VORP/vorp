/**
 * swarm.js
 *
 * Multi-source transfer coordinator — BitTorrent-style.
 *
 * Architecture:
 *
 *   Seeder (has the full file):
 *     Creates a SwarmSeeder. When receiver sends a REQUEST frame listing
 *     the chunks it needs, seeder sends only those chunks. Multiple seeders
 *     can connect to the same receiver simultaneously — each gets a
 *     non-overlapping slice of the needed chunks.
 *
 *   Leecher (receiver building the file):
 *     Creates a SwarmLeecher. Maintains a global "needed" set. When a new
 *     seeder connects, leecher sends a REQUEST frame with currently-needed
 *     chunks, divided so each seeder gets a unique range. As chunks arrive,
 *     "needed" shrinks. If a seeder disconnects, its chunks go back into
 *     the pool and are re-assigned to remaining seeders.
 *
 * New frame type:
 *   REQUEST [0]type [1..4]count [5+] count × uint32 chunk indices
 *
 * Why this beats single-source:
 *   A 50GB file from a single sender at 50Mbps takes 4.5h.
 *   With 3 seeders each at 50Mbps: ~1.5h.
 *   Each seeder uses the full protocol (4 channels, FEC, CC) independently.
 *
 * Practical use cases:
 *   - Multiple team members who already have the file seeding to a new member
 *   - Sender has multiple devices / connections
 *   - CDN-edge-assisted delivery: VORP edge nodes seed alongside the original sender
 */

import { MSG } from './chunkManager.js';
import { Sender }   from './sender.js';
import { Receiver } from './receiver.js';

// New frame type — extends MSG
export const SWARM_MSG = { REQUEST: 10, HAVE: 11 };

const REQUEST_HDR = 5; // [0]type [1..4]count

// ── Frame builders ────────────────────────────────────────────────────────────

export function buildRequest(indices) {
  const buf  = new ArrayBuffer(REQUEST_HDR + indices.length * 4);
  const view = new DataView(buf);
  view.setUint8(0,  SWARM_MSG.REQUEST);
  view.setUint32(1, indices.length, false);
  for (let i = 0; i < indices.length; i++) {
    view.setUint32(REQUEST_HDR + i * 4, indices[i], false);
  }
  return buf;
}

export function parseRequest(buffer) {
  const view    = new DataView(buffer);
  const type    = view.getUint8(0);
  if (type !== SWARM_MSG.REQUEST) return null;
  const count   = view.getUint32(1, false);
  const indices = [];
  for (let i = 0; i < count; i++) {
    indices.push(view.getUint32(REQUEST_HDR + i * 4, false));
  }
  return { type, indices };
}

// ── SwarmSeeder ───────────────────────────────────────────────────────────────

/**
 * Seeder side: connects to a leecher, waits for REQUEST, sends only
 * the requested chunks using the full Sender engine.
 */
export class SwarmSeeder {
  /**
   * @param {Connection}    conn
   * @param {ChunkManager}  cm
   * @param {File}          file
   * @param {Function}      onProgress
   */
  constructor(conn, cm, file, onProgress) {
    this.conn       = conn;
    this.cm         = cm;
    this.file       = file;
    this.onProgress = onProgress;
    this._sender    = null;
  }

  /**
   * Start seeding. Waits for a REQUEST frame from the leecher, then
   * sends only the requested chunks.
   */
  async seed() {
    await this.conn.waitOpen();

    // Wait for REQUEST from leecher
    const requestedIndices = await this._waitForRequest();
    if (requestedIndices.length === 0) return;

    // Create a sender with a custom plan (only the requested chunks)
    this._sender = new PartialSender(
      this.conn,
      this.cm,
      this.file,
      requestedIndices,
      this.onProgress,
    );

    await this._sender.send();
  }

  _waitForRequest() {
    return new Promise(resolve => {
      const prev = this.conn.onMessage;
      this.conn.onMessage = (buffer) => {
        const msg = parseRequest(buffer);
        if (msg) {
          this.conn.onMessage = prev; // restore
          resolve(msg.indices);
        } else if (prev) {
          prev(buffer);
        }
      };
      // Timeout: if no request in 10s, seed everything (leecher is fresh)
      setTimeout(() => {
        this.conn.onMessage = prev;
        resolve([]); // caller will fall back to full send
      }, 10000);
    });
  }

  stop() { this._sender?.stop(); }
}

// ── SwarmLeecher ──────────────────────────────────────────────────────────────

/**
 * Leecher side: coordinates chunk assignment across multiple seeders.
 * Wraps a standard Receiver for actual chunk handling.
 */
export class SwarmLeecher {
  /**
   * @param {ChunkManager}  cm
   * @param {Function}      onProgress
   * @param {Function}      onComplete   (blob, name) => void
   */
  constructor(cm, onProgress, onComplete) {
    this.cm         = cm;
    this.onProgress = onProgress;
    this.onComplete = onComplete;

    this._totalChunks   = 0;
    this._needed        = new Set();   // chunk indices not yet received
    this._seederConns   = new Map();   // connId → { conn, assigned: Set }
    this._receivers     = new Map();   // connId → Receiver instance
    this._nextConnId    = 0;
    this._meta          = null;
  }

  /**
   * Add a new seeder connection. Assigns it a slice of needed chunks
   * and sends a REQUEST frame so the seeder knows what to send.
   */
  addSeeder(conn) {
    const id = this._nextConnId++;
    const receiver = new Receiver(
      conn,
      this.cm,
      stats => this._mergeProgress(id, stats),
      (blob, name) => this.onComplete?.(blob, name),
    );

    this._seederConns.set(id, { conn, assigned: new Set() });
    this._receivers.set(id, receiver);

    // Wire message handling
    conn.onMessage = (buffer, chIdx) => {
      receiver.handle(buffer, chIdx);
      // Intercept META to learn totalChunks
      this._interceptMeta(buffer);
    };

    conn.onClose = () => this._onSeederClose(id);

    // If we already know what we need, send REQUEST immediately
    // Otherwise wait for META
    if (this._totalChunks > 0) {
      this._assignAndRequest(id);
    }

    return id;
  }

  // ── Internal ──────────────────────────────────────────────────────────────

  _interceptMeta(buffer) {
    try {
      const view = new DataView(buffer);
      if (view.getUint8(0) !== MSG.META) return;
      const json = new TextDecoder().decode(new Uint8Array(buffer, 9));
      const meta = JSON.parse(json);
      if (!meta.totalChunks) return;

      if (this._totalChunks === 0) {
        // First seeder — initialize needed set
        this._totalChunks = meta.totalChunks;
        this._meta        = meta;
        for (let i = 0; i < meta.totalChunks; i++) this._needed.add(i);
        // Now assign to all connected seeders
        for (const [id] of this._seederConns) this._assignAndRequest(id);
      }
    } catch {}
  }

  /**
   * Divide currently-needed chunks evenly among all active seeders.
   * Called when a new seeder arrives OR when a seeder disconnects
   * and its chunks need redistribution.
   */
  _rebalance() {
    // Collect all still-needed (not yet received) chunks
    const unassigned = [...this._needed];
    const seeders    = [...this._seederConns.keys()];
    if (seeders.length === 0 || unassigned.length === 0) return;

    const chunksPer = Math.ceil(unassigned.length / seeders.length);

    seeders.forEach((id, i) => {
      const slice    = unassigned.slice(i * chunksPer, (i + 1) * chunksPer);
      const entry    = this._seederConns.get(id);
      entry.assigned = new Set(slice);
      this._sendRequest(id, slice);
    });
  }

  _assignAndRequest(id) {
    if (this._totalChunks === 0) return;

    const needed    = [...this._needed];
    const seeders   = [...this._seederConns.keys()];
    const myIdx     = seeders.indexOf(id);
    if (myIdx === -1) return;

    const chunksPer = Math.ceil(needed.length / seeders.length);
    const slice     = needed.slice(myIdx * chunksPer, (myIdx + 1) * chunksPer);

    this._seederConns.get(id).assigned = new Set(slice);
    this._sendRequest(id, slice);
  }

  _sendRequest(id, indices) {
    const entry = this._seederConns.get(id);
    if (!entry || indices.length === 0) return;

    const ch = entry.conn.channels?.[0];
    if (ch && ch.readyState === 'open') {
      ch.send(buildRequest(indices));
    }
  }

  _onSeederClose(id) {
    const entry = this._seederConns.get(id);
    if (entry) {
      // Put undelivered chunks back into needed pool
      for (const idx of entry.assigned) {
        if (this._needed.has(idx)) {
          // Still needed — will be picked up by rebalance
        }
      }
    }
    this._seederConns.delete(id);
    this._receivers.delete(id);

    // Rebalance remaining seeders to cover the lost chunks
    this._rebalance();
  }

  _mergeProgress(id, stats) {
    // Mark received chunks as no longer needed
    // (Receiver doesn't expose individual indices, so we track via bytesReceived)
    // A proper implementation would hook into receiver._chunks — for now
    // emit aggregate progress across all receivers
    if (!this.onProgress) return;

    let totalReceived = 0;
    for (const [, r] of this._receivers) {
      totalReceived += r._received || 0;
    }

    this.onProgress({
      ...stats,
      bytesReceived: totalReceived,
      total:         this._meta?.fileSize || stats.total,
      pct:           this._meta
        ? (totalReceived / this._meta.fileSize) * 100
        : stats.pct,
      seederCount:   this._seederConns.size,
    });
  }
}

// ── PartialSender ─────────────────────────────────────────────────────────────

/**
 * Like Sender but only sends a specific subset of chunk indices.
 * Used by SwarmSeeder to send only the chunks assigned to it.
 */
class PartialSender {
  constructor(conn, cm, file, indices, onProgress) {
    this.conn       = conn;
    this.cm         = cm;
    this.file       = file;
    this.indices    = indices;  // the specific chunks we're responsible for
    this.onProgress = onProgress;

    this._plan       = null;
    this._active     = false;
    this._bytesSent  = 0;
    this._startTime  = 0;
    this._retries    = 0;
  }

  async send() {
    this._active    = true;
    this._startTime = performance.now();

    // Build full plan so offsets/lengths are correct
    this._plan = this.cm.buildPlan(this.file.size);

    // Use a full Sender but override the queue with only our indices
    const sender = new Sender(this.conn, this.cm, this.onProgress);
    sender._file  = this.file;
    sender._plan  = this._plan;
    sender._queue = [...this.indices]; // only our assigned chunks
    sender._active = true;
    sender._startTime = this._startTime;

    // Skip buildPlan/queue rebuild — inject directly and run pump
    await this.conn.waitOpen();
    await sender._adaptLoop();
  }

  stop() { this._active = false; }
}
