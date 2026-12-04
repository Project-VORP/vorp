/**
 * congestion.js
 *
 * TCP NewReno + Vegas + BBR-lite + BDP-aware floor.
 *
 * The BDP floor is the critical addition for WAN paths:
 *
 *   bandwidth_delay_product = throughputBps × srtt / 1000  (bytes)
 *   bdpChunks = BDP / chunkSize
 *
 *   window floor = max(MIN_CWND, bdpChunks × 2)
 *
 * This ensures the pipe is never empty. Without it, on a 150ms path
 * the sender stalls every RTT waiting for ACKs even when no loss has
 * occurred — the window is simply too small to cover the round trip.
 *
 * Loss classification:
 *   Congestion (RTT elevated): full NewReno cut
 *   Random/WiFi (RTT stable):  gentle 10% cut, no recovery state
 *
 * Probe state (BBR-lite):
 *   Every 2s in CONG_AVOID, spike cwnd × 1.25 for 1.5 RTTs.
 *   Keep gain if throughput improved ≥5% with no RTT spike, else revert.
 */

const MIN_CWND      = 4;
const MAX_CWND      = 512;
const INIT_CWND     = 16;   // start higher — BDP on typical WAN is > 8 chunks
const INIT_SSTHRESH = 128;

const ALPHA = 1 / 8;
const BETA  = 1 / 4;

const RTO_MIN = 200;    // ms — WebRTC is not the raw internet
const RTO_MAX = 15000;  // ms

const RTT_SPIKE_RATIO      = 1.5;
const LOSS_RATE_THRESH     = 0.03;
const CONGESTION_RTT_RATIO = 1.15;

// Probing — more aggressive than TCP:
//
//   Probe every 800ms (not 2s): faster bandwidth discovery on high-BDP paths.
//   Gain 1.5× (not 1.25×): bolder spike so throughput difference is detectable.
//   Duration 2 RTTs (not 1.5): enough samples to measure throughput gain reliably.
//   Accept gain ≥ 3% (not 5%): lower threshold to keep gains on noisy paths.
//
// Why this is safe: the probe is always reverted if RTT climbs or throughput
// doesn't improve. The cost of an unsuccessful probe is one cwnd × 0.75
// reduction (already the rtt_spike path). The gain of a successful probe is
// permanent bandwidth that TCP would never discover.
const PROBE_INTERVAL_MS    = 800;
const PROBE_GAIN           = 1.5;
const PROBE_DURATION_RTT   = 2.0;
const PROBE_ACCEPT_GAIN    = 1.03;   // accept if throughput improved ≥ 3%
const PROBE_RTT_TOLERANCE  = 1.15;   // allow RTT up to 15% above srtt during probe

export const CC_STATE = { SLOW_START: 0, CONG_AVOID: 1, FAST_RECOVERY: 2, PROBE: 3 };

export class CongestionController {
  constructor() {
    this.cwnd     = INIT_CWND;
    this.ssthresh = INIT_SSTHRESH;
    this.state    = CC_STATE.SLOW_START;

    this.srtt    = 0;
    this.rttvar  = 0;
    this.rto     = 3000;
    this._firstRtt = true;

    this._windowSent  = 0;
    this._windowLoss  = 0;
    this._windowStart = performance.now();

    this._ackSamples   = [];
    this.throughputBps = 0;

    this._rttHistory = [];

    this._lastProbeTime  = performance.now();
    this._probeBaseCwnd  = 0;
    this._probeBaseThput = 0;
    this._probeTimer     = null;

    // BDP floor: updated by sender on each adapt tick
    this._bdpFloor  = MIN_CWND;

    this.rttMs      = 0;
    this.lossRate   = 0;
    this.stateLabel = 'SLOW_START';
  }

  // ── Called by Sender ──────────────────────────────────────────────────────

  onSend() { this._windowSent++; }

  onAck(sentAt, bytes) {
    const rtt = performance.now() - sentAt;
    this._updateRTT(rtt);
    this._recordThroughput(bytes);
    this._maybeAdvanceWindow(rtt);
    this._maybeResetWindow();
  }

  onLoss() {
    this._windowLoss++;
    this.lossRate = this._windowLoss / Math.max(1, this._windowSent);
    if (this.lossRate >= LOSS_RATE_THRESH || this._windowLoss >= 3) {
      this._decrease(this._classifyLoss() === 'congestion' ? 'loss' : 'random_loss');
    }
  }

  /**
   * Called by sender's adapt loop with current chunk size.
   * Updates the BDP floor so the window can never go below pipe-filling size.
   */
  updateBdpFloor(chunkSize) {
    if (this._firstRtt || this.throughputBps === 0 || chunkSize === 0) return;
    // BDP in bytes = throughput × RTT
    const bdpBytes  = this.throughputBps * (this.srtt / 1000);
    // Convert to chunks, double it for headroom (2× BDP is standard)
    this._bdpFloor  = Math.max(MIN_CWND, Math.ceil((bdpBytes * 2) / chunkSize));
  }

  // ── Window size ───────────────────────────────────────────────────────────

  get window() {
    const raw = Math.max(this._bdpFloor, Math.round(this.cwnd));
    return Math.min(MAX_CWND, raw);
  }

  get retransmitTimeout() { return this.rto; }

  // ── RTT ───────────────────────────────────────────────────────────────────

  _updateRTT(rtt) {
    this.rttMs = rtt;
    this._rttHistory.push(rtt);
    if (this._rttHistory.length > 8) this._rttHistory.shift();

    if (this._firstRtt) {
      this.srtt   = rtt;
      this.rttvar = rtt / 2;
      this._firstRtt = false;
    } else {
      this.rttvar = (1 - BETA)  * this.rttvar + BETA  * Math.abs(this.srtt - rtt);
      this.srtt   = (1 - ALPHA) * this.srtt   + ALPHA * rtt;
    }

    this.rto = Math.min(RTO_MAX, Math.max(RTO_MIN, this.srtt + 4 * this.rttvar));
  }

  _classifyLoss() {
    if (this._rttHistory.length < 3) return 'congestion';
    const recent    = this._rttHistory.slice(-3);
    const avgRecent = recent.reduce((a, b) => a + b, 0) / recent.length;
    return avgRecent > this.srtt * CONGESTION_RTT_RATIO ? 'congestion' : 'random';
  }

  // ── Window advancement ────────────────────────────────────────────────────

  _maybeAdvanceWindow(currentRtt) {
    if (this.state === CC_STATE.PROBE && currentRtt > this.srtt * RTT_SPIKE_RATIO) {
      this._endProbe(false);
      return;
    }
    if (!this._firstRtt && currentRtt > this.srtt * RTT_SPIKE_RATIO) {
      this._decrease('rtt_spike');
      return;
    }

    switch (this.state) {
      case CC_STATE.SLOW_START:
        this.cwnd += 1;
        if (this.cwnd >= this.ssthresh) {
          this.state = CC_STATE.CONG_AVOID;
          this.stateLabel = 'CONG_AVOID';
          this._lastProbeTime = performance.now();
        }
        break;
      case CC_STATE.CONG_AVOID:
        this.cwnd += 1 / this.cwnd;
        this._maybeStartProbe();
        break;
      case CC_STATE.PROBE:
        break;
      case CC_STATE.FAST_RECOVERY:
        this.cwnd += 1;
        break;
    }

    if (this.state !== CC_STATE.PROBE) {
      this.cwnd = Math.min(this.cwnd, MAX_CWND);
    }
    this.stateLabel = ['SLOW_START', 'CONG_AVOID', 'FAST_RECOVERY', 'PROBE'][this.state];
  }

  // ── BBR-lite probe ────────────────────────────────────────────────────────

  _maybeStartProbe() {
    const now = performance.now();
    if (now - this._lastProbeTime < PROBE_INTERVAL_MS) return;
    if (this._probeTimer) return;

    this._probeBaseCwnd  = this.cwnd;
    this._probeBaseThput = this.throughputBps;
    this.cwnd  = Math.min(MAX_CWND, this.cwnd * PROBE_GAIN);
    this.state = CC_STATE.PROBE;
    this.stateLabel = 'PROBE';

    const duration = Math.max(200, (this.srtt || 100) * PROBE_DURATION_RTT);
    this._probeTimer = setTimeout(() => this._endProbe(true), duration);
  }

  _endProbe(evaluate) {
    if (this._probeTimer) { clearTimeout(this._probeTimer); this._probeTimer = null; }

    if (evaluate) {
      const thputGain = this.throughputBps / Math.max(1, this._probeBaseThput);
      const rttClean  = this.rttMs <= this.srtt * PROBE_RTT_TOLERANCE;
      if (thputGain >= PROBE_ACCEPT_GAIN && rttClean) {
        // Bandwidth was free — keep the gain, raise ssthresh so we don't
        // immediately back off to the old level on the next loss event
        this.ssthresh = Math.max(this.ssthresh, this.cwnd);
        console.debug(`[cc] probe kept: +${((thputGain-1)*100).toFixed(0)}% tput, cwnd=${this.cwnd.toFixed(1)}`);
      } else {
        this.cwnd = this._probeBaseCwnd;
        console.debug(`[cc] probe reverted: tput gain=${((thputGain-1)*100).toFixed(0)}% rttClean=${rttClean}`);
      }
    } else {
      this.cwnd = this._probeBaseCwnd;
    }

    this.state = CC_STATE.CONG_AVOID;
    this.stateLabel = 'CONG_AVOID';
    this._lastProbeTime = performance.now();
  }

  // ── Decrease ──────────────────────────────────────────────────────────────

  _decrease(reason) {
    if ((reason === 'loss' || reason === 'random_loss') && this._probeTimer) {
      this._endProbe(false);
    }

    if (reason === 'loss') {
      this.ssthresh = Math.max(this._bdpFloor, this.cwnd / 2);
      this.cwnd     = this.ssthresh;
      this.state    = CC_STATE.FAST_RECOVERY;
      this.stateLabel = 'FAST_RECOVERY';
    } else if (reason === 'random_loss') {
      // Don't cut below BDP floor — that would stall the pipe
      this.ssthresh = Math.max(this._bdpFloor, this.cwnd * 0.85);
      this.cwnd     = Math.max(this._bdpFloor, this.cwnd * 0.90);
      this.state    = CC_STATE.CONG_AVOID;
      this.stateLabel = 'CONG_AVOID';
    } else if (reason === 'rtt_spike') {
      this.cwnd  = Math.max(this._bdpFloor, this.cwnd * 0.75);
      this.state = CC_STATE.CONG_AVOID;
      this.stateLabel = 'CONG_AVOID';
    }

    console.debug(`[cc] ${reason}: cwnd ${this.cwnd.toFixed(1)} bdpFloor=${this._bdpFloor}`);
  }

  // ── Per-RTT reset ─────────────────────────────────────────────────────────

  _maybeResetWindow() {
    const now     = performance.now();
    const elapsed = now - this._windowStart;
    if (elapsed < Math.max(100, this.srtt || 200)) return;

    this._windowSent  = 0;
    this._windowLoss  = 0;
    this._windowStart = now;
    this.lossRate     = 0;

    if (this.state === CC_STATE.FAST_RECOVERY) {
      this.state = CC_STATE.CONG_AVOID;
      this.stateLabel = 'CONG_AVOID';
      this._lastProbeTime = performance.now();
    }
  }

  // ── Throughput ────────────────────────────────────────────────────────────

  _recordThroughput(bytes) {
    const now = performance.now();
    this._ackSamples.push({ time: now, bytes });

    const cutoff = now - 1000;
    while (this._ackSamples.length && this._ackSamples[0].time < cutoff) {
      this._ackSamples.shift();
    }

    if (this._ackSamples.length >= 2) {
      const oldest   = this._ackSamples[0].time;
      const duration = (now - oldest) / 1000;
      const total    = this._ackSamples.reduce((s, x) => s + x.bytes, 0);
      this.throughputBps = total / duration;
    }
  }

  // ── Diagnostics ───────────────────────────────────────────────────────────

  snapshot() {
    return {
      state:         this.stateLabel,
      cwnd:          this.window,
      ssthresh:      Math.round(this.ssthresh),
      bdpFloor:      this._bdpFloor,
      srttMs:        Math.round(this.srtt),
      rttVarMs:      Math.round(this.rttvar),
      rtoMs:         Math.round(this.rto),
      lossRate:      (this.lossRate * 100).toFixed(1) + '%',
      throughputBps: this.throughputBps,
    };
  }
}
