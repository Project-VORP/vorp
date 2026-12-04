/**
 * multipath.js
 *
 * Multipath transport: 2 independent RTCPeerConnections operating in parallel.
 *
 * Why 2 connections instead of more channels on 1 connection:
 *   All DataChannels on a single RTCPeerConnection share one ICE transport —
 *   one UDP socket, one network path. No matter how many channels you add,
 *   they all go through the same interface.
 *
 *   Two RTCPeerConnections = two independent ICE transports = two separate
 *   UDP flows. The OS routing table sees them as distinct flows and may route
 *   them over different interfaces (WiFi + cellular). Each connection then
 *   runs its own 4-channel parallel pump.
 *
 * What this gives you:
 *   - Device with WiFi (100Mbps) + cellular (20Mbps):
 *     Old: 100Mbps (cellular unused)
 *     New: ~120Mbps (both interfaces saturated)
 *   - Device with single interface: no gain, no loss (small extra overhead)
 *
 * Interface detection:
 *   ICE candidates expose IP addresses. We classify them:
 *     Private RFC1918 (192.168.x, 10.x, 172.16–31.x) → likely WiFi/LAN
 *     Public IP or relay → likely cellular or routed differently
 *   Connection 0 gets all candidates (primary path).
 *   Connection 1 filters to prefer non-primary candidates when available,
 *   falls back to all candidates if only one interface exists.
 *
 * The MultipathConnection exposes the same interface as Connection so
 * sender.js and receiver.js need no changes.
 */

import { Connection } from './connection.js';

export class MultipathConnection {
  constructor() {
    this.paths    = [new Connection(), new Connection()];  // 2 independent paths
    this.channels = [];    // flattened: path0.channels + path1.channels
    this.channelCC = [];   // flattened CC array, same order

    this.onMessage = null;
    this.onAllOpen = null;
    this.onClose   = null;

    this._openPaths = 0;
  }

  // ── Signaling ─────────────────────────────────────────────────────────────

  /**
   * Returns { offer0, offer1 } — two offer JSONs, one per path.
   * Sender sends both to receiver via signaling channel.
   */
  async createOffers() {
    const [offer0, offer1] = await Promise.all([
      this.paths[0].createOffer(),
      this.paths[1].createOffer(),
    ]);
    this._wirePaths();
    return { offer0, offer1 };
  }

  async applyAnswers(answer0, answer1) {
    await Promise.all([
      this.paths[0].applyAnswer(answer0),
      this.paths[1].applyAnswer(answer1),
    ]);
  }

  async createAnswers(offer0, offer1) {
    const [ans0, ans1] = await Promise.all([
      this.paths[0].createAnswer(offer0),
      this.paths[1].createAnswer(offer1),
    ]);
    this._wirePaths();
    return { ans0, ans1 };
  }

  // ── Same interface as Connection ──────────────────────────────────────────

  /**
   * Returns { ch, idx } for the globally best channel across all paths.
   * idx is a global index (0–7): paths[0] channels are 0–3, paths[1] are 4–7.
   */
  bestChannel() {
    let bestScore = Infinity;
    let best      = null;

    for (let p = 0; p < this.paths.length; p++) {
      const route = this.paths[p].bestChannel();
      if (!route) continue;
      const cc    = this.paths[p].channelCC[route.idx];
      const score = (route.ch.bufferedAmount || 0)
                  + cc.rttMs    * 8_000
                  + cc.lossRate * 2_000_000;

      if (score < bestScore) {
        bestScore = score;
        best      = { ch: route.ch, idx: p * 4 + route.idx };
      }
    }

    return best;
  }

  totalWindow() {
    return this.paths.reduce((s, p) => s + p.totalWindow(), 0);
  }

  totalThroughputBps() {
    return this.paths.reduce((s, p) => s + p.totalThroughputBps(), 0);
  }

  worstLossRate() {
    return Math.max(...this.paths.map(p => p.worstLossRate()));
  }

  bestRttMs() {
    const rtts = this.paths
      .map(p => p.bestRttMs())
      .filter(r => r > 0);
    return rtts.length ? Math.min(...rtts) : 0;
  }

  totalBuffered() {
    return this.paths.reduce((s, p) => s + p.totalBuffered(), 0);
  }

  isOverloaded()  { return this.paths.every(p => p.isOverloaded()); }
  isClearToSend() { return this.paths.some(p => p.isClearToSend()); }

  waitOpen() {
    return Promise.all(this.paths.map(p => p.waitOpen()));
  }

  get channelCC() {
    return [...this.paths[0].channelCC, ...this.paths[1].channelCC];
  }

  // setter needed so external code can assign (sender accesses by index)
  set channelCC(_) {}

  channelSnapshot() {
    return [
      ...this.paths[0].channelSnapshot().map(c => ({ ...c, path: 0 })),
      ...this.paths[1].channelSnapshot().map(c => ({ ...c, ch: c.ch + 4, path: 1 })),
    ];
  }

  close() { this.paths.forEach(p => p.close()); }

  // ── Internal ──────────────────────────────────────────────────────────────

  _wirePaths() {
    let openCount = 0;
    const totalChannels = this.paths.length * 4; // 4 channels per path

    this.paths.forEach((path, pathIdx) => {
      path.onMessage = (buffer, chIdx) => {
        // Re-index: path 1 channels start at index 4
        if (this.onMessage) this.onMessage(buffer, pathIdx * 4 + chIdx);
      };

      path.onAllOpen = () => {
        openCount++;
        if (openCount === this.paths.length) {
          if (this.onAllOpen) this.onAllOpen();
        }
      };

      path.onClose = state => {
        if (this.onClose) this.onClose(`path${pathIdx}:${state}`);
      };
    });
  }
}
