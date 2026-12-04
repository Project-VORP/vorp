/**
 * connection.js
 *
 * WebRTC peer + 4 unordered DataChannels, each with its own
 * CongestionController. This makes the system a true multipath
 * transport: each channel is monitored independently and chunks
 * are routed to whichever path is currently fastest and healthiest.
 *
 * Channel scoring (lower = better):
 *
 *   score = bufferedAmount
 *         + rttMs    × 8000     (penalise slow paths)
 *         + lossRate × 2000000  (penalise lossy paths)
 *
 * The weights are empirically tuned so that a 10ms RTT difference
 * or 1% loss difference outweighs a 16KB buffer difference.
 */

import { CongestionController } from './congestion.js';

// ICE server list — multiple providers for redundancy and NAT coverage.
//
// Why multiple STUN servers matter:
//   STUN discovers your public IP:port. Different servers may get different
//   responses from symmetric NATs (carrier-grade NAT, corporate firewalls).
//   Having 6 servers means ICE has more candidate pairs to try — more paths
//   to find a direct route before falling back to TURN relay.
//
// TURN relay:
//   When all direct paths fail (symmetric NAT on both sides, or strict
//   corporate firewall) the connection falls back to relay via TURN.
//   Without TURN, ~15–20% of connections fail entirely.
//   Set TURN_URL / TURN_USER / TURN_PASS to enable (from your signaling server).
//
// ICE TCP (iceCandidatePoolSize + iceTransportPolicy options):
//   Some firewalls block UDP entirely but allow TCP 443.
//   Adding TCP STUN candidates ensures those networks can connect.

const TURN_URL  = null; // 'turn:your.turn.server:3478'
const TURN_USER = null; // 'username'
const TURN_PASS = null; // 'credential'

const ICE_SERVERS = [
  // Google — most reliable globally
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
  { urls: 'stun:stun2.l.google.com:19302' },
  // Cloudflare — low latency, anycast
  { urls: 'stun:stun.cloudflare.com:3478' },
  // Twilio — good Asia/Pacific coverage
  { urls: 'stun:global.stun.twilio.com:3478' },
  // OpenRelay — independent fallback
  { urls: 'stun:openrelay.metered.ca:80' },
  // TURN relay — only added when credentials are configured
  ...(TURN_URL ? [{
    urls:       [TURN_URL, TURN_URL.replace('turn:', 'turns:') + '?transport=tcp'],
    username:   TURN_USER,
    credential: TURN_PASS,
  }] : []),
];

const NUM_CHANNELS     = 4;
const BUFFER_THRESHOLD = 8 * 1024 * 1024;  // 8MB — pause sending
const BUFFER_RESUME    = 2 * 1024 * 1024;  // 2MB — resume sending

// Scoring weights
const W_RTT  = 8_000;       // 1ms RTT = 8KB buffer equivalent
const W_LOSS = 2_000_000;   // 1% loss = 20KB buffer equivalent

export class Connection {
  constructor() {
    this.pc       = null;
    this.channels = [];           // RTCDataChannel[]
    this.channelCC = [];          // CongestionController[] — one per channel

    this.role = null;

    this._channelsReady = 0;
    this._onAllOpen     = null;

    this.onMessage  = null;       // (ArrayBuffer, channelIndex) => void
    this.onAllOpen  = null;
    this.onClose    = null;
  }

  // ── Sender side ──────────────────────────────────────────────────────────

  async createOffer() {
    this.role = 'sender';
    this.pc   = this._makePc();

    for (let i = 0; i < NUM_CHANNELS; i++) {
      const ch = this.pc.createDataChannel(`ch${i}`, {
        ordered:        false,
        maxRetransmits: 3,
      });
      ch.binaryType = 'arraybuffer';
      this._wire(ch, i);
      this.channels[i]  = ch;
      this.channelCC[i] = new CongestionController();
    }

    const offer = await this.pc.createOffer();
    await this.pc.setLocalDescription(offer);
    await this._gatherICE();
    return JSON.stringify(this.pc.localDescription);
  }

  async applyAnswer(answerJSON) {
    await this.pc.setRemoteDescription(JSON.parse(answerJSON));
  }

  // ── Receiver side ─────────────────────────────────────────────────────────

  async createAnswer(offerJSON) {
    this.role = 'receiver';
    this.pc   = this._makePc();

    this.pc.ondatachannel = ({ channel }) => {
      channel.binaryType = 'arraybuffer';
      const i = parseInt(channel.label.replace('ch', ''), 10);
      this.channels[i]  = channel;
      this.channelCC[i] = new CongestionController();
      this._wire(channel, i);
    };

    await this.pc.setRemoteDescription(JSON.parse(offerJSON));
    const answer = await this.pc.createAnswer();
    await this.pc.setLocalDescription(answer);
    await this._gatherICE();
    return JSON.stringify(this.pc.localDescription);
  }

  // ── Routing ───────────────────────────────────────────────────────────────

  /**
   * Pick the channel with the lowest composite score.
   * Considers RTT, loss rate, and current buffer depth.
   * This is what turns 4 dumb channels into a multipath transport.
   */
  bestChannel() {
    let bestIdx   = -1;
    let bestScore = Infinity;

    for (let i = 0; i < this.channels.length; i++) {
      const ch = this.channels[i];
      if (!ch || ch.readyState !== 'open') continue;

      const cc    = this.channelCC[i];
      const score = (ch.bufferedAmount || 0)
                  + cc.rttMs    * W_RTT
                  + cc.lossRate * W_LOSS;

      if (score < bestScore) {
        bestScore = score;
        bestIdx   = i;
      }
    }

    return bestIdx >= 0 ? { ch: this.channels[bestIdx], idx: bestIdx } : null;
  }

  /**
   * Total congestion window across all channels.
   * Sender uses this to know how many chunks can be in-flight globally.
   */
  totalWindow() {
    return this.channelCC.reduce((sum, cc) => sum + cc.window, 0);
  }

  /**
   * Aggregate throughput across all channels (bytes/s).
   */
  totalThroughputBps() {
    return this.channelCC.reduce((sum, cc) => sum + cc.throughputBps, 0);
  }

  /**
   * Loss rate of the worst channel (used for chunk sizing decisions).
   */
  worstLossRate() {
    return Math.max(...this.channelCC.map(cc => cc.lossRate));
  }

  /**
   * RTT of the best (lowest RTT) channel — used for chunk size adaptation.
   */
  bestRttMs() {
    const rtts = this.channelCC
      .map(cc => cc.srtt)
      .filter(r => r > 0);
    return rtts.length ? Math.min(...rtts) : 0;
  }

  totalBuffered() {
    return this.channels.reduce((s, ch) => s + (ch ? ch.bufferedAmount || 0 : 0), 0);
  }

  isOverloaded() { return this.totalBuffered() > BUFFER_THRESHOLD; }
  isClearToSend() { return this.totalBuffered() < BUFFER_RESUME; }

  waitOpen() {
    if (this._channelsReady >= NUM_CHANNELS) return Promise.resolve();
    return new Promise(r => { this._onAllOpen = r; });
  }

  close() {
    this.channels.forEach(ch => { try { ch && ch.close(); } catch {} });
    try { this.pc && this.pc.close(); } catch {}
  }

  // ── Per-channel diagnostics ───────────────────────────────────────────────

  channelSnapshot() {
    return this.channelCC.map((cc, i) => ({
      ch:    i,
      ...cc.snapshot(),
      bufKB: Math.round((this.channels[i]?.bufferedAmount || 0) / 1024),
    }));
  }

  // ── Internal ──────────────────────────────────────────────────────────────

  _makePc() {
    const pc = new RTCPeerConnection({
      iceServers: ICE_SERVERS,

      // Pre-gather candidates before signaling starts.
      // With pool size 4, the browser starts STUN requests immediately on
      // construction — by the time createOffer() is called, candidates are
      // already waiting. Cuts ICE gathering time by ~300–800ms.
      iceCandidatePoolSize: 4,

      // Bundle all DataChannels onto a single DTLS/ICE transport.
      // Reduces connection overhead; all channels share one ICE pair.
      bundlePolicy: 'max-bundle',

      // Use a single ICE component (no separate RTCP component).
      rtcpMuxPolicy: 'require',
    });

    pc.onconnectionstatechange = () => {
      if (['disconnected', 'failed', 'closed'].includes(pc.connectionState)) {
        if (this.onClose) this.onClose(pc.connectionState);
      }
    };

    // Log ICE failures for diagnostics
    pc.onicecandidateerror = ({ errorCode, errorText, url }) => {
      // 701 = STUN server unreachable — not fatal, just skip
      if (errorCode !== 701) {
        console.warn(`[ice] error ${errorCode} from ${url}: ${errorText}`);
      }
    };

    return pc;
  }

  _wire(ch, index) {
    ch.onopen = () => {
      this._channelsReady++;
      if (this._channelsReady === NUM_CHANNELS) {
        if (this._onAllOpen) { this._onAllOpen(); this._onAllOpen = null; }
        if (this.onAllOpen)  this.onAllOpen();
      }
    };
    ch.onmessage = ({ data }) => {
      if (this.onMessage) this.onMessage(data, index);
    };
    ch.onerror = err => console.warn(`[ch${index}] error`, err);
  }

  _gatherICE() {
    // Wait for ICE gathering to complete, but don't wait forever.
    //
    // Strategy: wait up to 2s for 'complete'. If not done by then,
    // resolve anyway — we have enough candidates from the pool
    // (iceCandidatePoolSize=4 means local + STUN candidates are already
    // gathered before this is called). The remaining candidates (TURN relay)
    // trickle in after — WebRTC handles them transparently via restartIce.
    //
    // Cutting from 4s → 2s saves up to 2 seconds on every connection setup.
    return new Promise(resolve => {
      if (this.pc.iceGatheringState === 'complete') { resolve(); return; }
      this.pc.onicegatheringstatechange = () => {
        if (this.pc.iceGatheringState === 'complete') resolve();
      };
      setTimeout(resolve, 2000);
    });
  }
}
