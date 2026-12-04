// Transport stats — per (peer, transport) success/failure accumulator
// used to feed the bandit selector (v0.8.7+) and as a pure observability
// layer in v0.8.6.
//
// Beta distribution per arm (success-count + failure-count) lets us do
// Thompson sampling later: draw one sample per arm, pick the arm with
// the highest draw, use it for the next send to that peer. Confidence
// improves as observations accumulate; new arms (lots of unknowns)
// get explored automatically.
//
// File-size bucket is implicit in the arm — small-file-ws is only
// eligible <700 KB anyway, prestage-hit is binary, warm/cold/queue
// are size-agnostic. Bucketing in v0.8.7 if data shows it's worth it.

import type { TransferPath } from "./transferLog";

const STORAGE_KEY = "vorp_transport_stats_v1";

export interface PeerArmStats {
  /** Successful deliveries via this arm to this peer. */
  successes: number;
  /** Failures via this arm to this peer. */
  failures: number;
  /** Sum of wall-clock ms across successful deliveries; mean = sumMs/successes. */
  sumMs: number;
  /** ISO timestamp of the most recent observation. */
  lastObservedAt: string;
}

export type PeerStats = Partial<Record<TransferPath, PeerArmStats>>;
export type AllStats = Record<string /* peerId */, PeerStats>;

function load(): AllStats {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw ? (JSON.parse(raw) as AllStats) : {};
  } catch { return {}; }
}

function save(stats: AllStats): void {
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(stats)); } catch {}
}

/** Record one transfer outcome. Called from transferDelivered / transferFailed
 *  call sites once we have (peerId, path, wallClockMs, status). */
export function recordOutcome(
  peerId: string,
  path: TransferPath,
  status: "delivered" | "failed",
  wallClockMs: number,
): void {
  if (!peerId || !path) return;
  const stats = load();
  const peer = stats[peerId] || {};
  const arm = peer[path] || { successes: 0, failures: 0, sumMs: 0, lastObservedAt: "" };
  if (status === "delivered") {
    arm.successes += 1;
    arm.sumMs += Math.max(0, wallClockMs);
  } else {
    arm.failures += 1;
  }
  arm.lastObservedAt = new Date().toISOString();
  peer[path] = arm;
  stats[peerId] = peer;
  save(stats);
}

/** Read the full stats blob — used by the bandit selector in v0.8.7
 *  and by the devtools inspector. */
export function getAllStats(): AllStats {
  return load();
}

/** Stats for one peer. */
export function getPeerStats(peerId: string): PeerStats {
  return load()[peerId] || {};
}

/** Thompson-sample one arm per peer-path map. Draws a Beta(α=successes+1,
 *  β=failures+1) sample per arm; returns the arm with the highest draw.
 *  Used in v0.8.7 to pick the first transport to try for a send.
 *  Caller must pass only ELIGIBLE arms (filter by file size, presence). */
export function thompsonPick(
  peerStats: PeerStats,
  eligibleArms: TransferPath[],
): TransferPath | null {
  if (eligibleArms.length === 0) return null;
  let best: TransferPath | null = null;
  let bestSample = -Infinity;
  for (const arm of eligibleArms) {
    const s = peerStats[arm];
    const alpha = (s?.successes ?? 0) + 1;
    const beta  = (s?.failures  ?? 0) + 1;
    const sample = sampleBeta(alpha, beta);
    if (sample > bestSample) {
      bestSample = sample;
      best = arm;
    }
  }
  return best;
}

/** Marsaglia–Tsang gamma sample → Beta via X/(X+Y). Standard library doesn't
 *  give us Beta; rolling our own is ~20 lines and avoids a dep. */
function sampleBeta(alpha: number, beta: number): number {
  const x = sampleGamma(alpha);
  const y = sampleGamma(beta);
  return x / (x + y);
}

function sampleGamma(k: number): number {
  if (k < 1) {
    // Boost via Johnk's transform: G(k) = G(k+1) * U^(1/k).
    return sampleGamma(k + 1) * Math.pow(Math.random(), 1 / k);
  }
  // Marsaglia–Tsang for k ≥ 1.
  const d = k - 1 / 3;
  const c = 1 / Math.sqrt(9 * d);
  while (true) {
    let x: number, v: number;
    do {
      x = sampleNormal();
      v = 1 + c * x;
    } while (v <= 0);
    v = v * v * v;
    const u = Math.random();
    if (u < 1 - 0.0331 * x * x * x * x) return d * v;
    if (Math.log(u) < 0.5 * x * x + d * (1 - v + Math.log(v))) return d * v;
  }
}

/** Box-Muller for standard-normal sampling. */
function sampleNormal(): number {
  const u1 = Math.random() || 1e-10;
  const u2 = Math.random();
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
}
