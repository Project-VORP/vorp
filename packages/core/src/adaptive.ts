/**
 * Adaptive Transfer Engine — Contextual Bandit for chunk size & parallelism.
 *
 * Action space A = C × P where:
 *   C = chunk sizes: [64KB, 128KB, 256KB, 512KB, 1MB]
 *   P = parallelism levels: [1, 2, 4, 6, 8, 12, 16]
 *
 * Context vector x_t:
 *   [estimatedBandwidth, avgRTT, lossRate, fileSize, bufferedAmount]
 *
 * Reward:
 *   R_t = w₁ * Throughput - w₂ * Latency - w₃ * RetransmissionRate
 *
 * Policy: Epsilon-greedy with decaying epsilon, discretized context buckets.
 */

// --- Action Space ---

export const CHUNK_SIZES = [
  64 * 1024,      // 64KB
  128 * 1024,     // 128KB
  256 * 1024,     // 256KB
  512 * 1024,     // 512KB
  1024 * 1024,    // 1MB
];

export const PARALLELISM_LEVELS = [1, 2, 4, 6, 8, 12, 16];

export interface Action {
  chunkSize: number;
  parallelism: number;
  actionIndex: number;
}

// Flatten the action space into indexed pairs
const ACTION_SPACE: Action[] = [];
for (let ci = 0; ci < CHUNK_SIZES.length; ci++) {
  for (let pi = 0; pi < PARALLELISM_LEVELS.length; pi++) {
    ACTION_SPACE.push({
      chunkSize: CHUNK_SIZES[ci],
      parallelism: PARALLELISM_LEVELS[pi],
      actionIndex: ci * PARALLELISM_LEVELS.length + pi,
    });
  }
}

export const NUM_ACTIONS = ACTION_SPACE.length;

// --- Context ---

export interface NetworkContext {
  estimatedBandwidthMbps: number; // estimated throughput in Mbps
  avgRTTMs: number;               // average round-trip time in ms
  lossRate: number;               // packet loss / retransmission rate [0, 1]
  fileSizeMB: number;             // file size in MB
  bufferPressure: number;         // fraction of buffer used [0, 1]
}

// Discretize context into a bucket key for the Q-table
function contextBucket(ctx: NetworkContext): string {
  const bw = ctx.estimatedBandwidthMbps < 5 ? "low" : ctx.estimatedBandwidthMbps < 50 ? "med" : "high";
  const rtt = ctx.avgRTTMs < 20 ? "low" : ctx.avgRTTMs < 100 ? "med" : "high";
  const loss = ctx.lossRate < 0.01 ? "low" : ctx.lossRate < 0.05 ? "med" : "high";
  const size = ctx.fileSizeMB < 1 ? "sm" : ctx.fileSizeMB < 100 ? "md" : "lg";
  return `${bw}-${rtt}-${loss}-${size}`;
}

// --- Reward ---

const W1 = 1.0;   // throughput weight (normalized Mbps)
const W2 = 0.3;   // latency penalty weight
const W3 = 2.0;   // retransmission penalty weight

export interface Observation {
  throughputMbps: number;
  latencyMs: number;
  retransmissionRate: number;
}

function computeReward(obs: Observation): number {
  // Normalize throughput to [0, 1] range (assume max ~200 Mbps for WebRTC)
  const normThroughput = Math.min(obs.throughputMbps / 200, 1);
  // Normalize latency to [0, 1] range (assume max ~500ms)
  const normLatency = Math.min(obs.latencyMs / 500, 1);

  return W1 * normThroughput - W2 * normLatency - W3 * obs.retransmissionRate;
}

// --- Q-Table Agent ---

interface QEntry {
  totalReward: number;
  count: number;
}

export class AdaptiveBandit {
  private qTable: Map<string, QEntry[]> = new Map();
  private epsilon: number;
  private minEpsilon: number;
  private decayRate: number;
  private totalSteps: number = 0;

  constructor(opts?: { epsilon?: number; minEpsilon?: number; decayRate?: number }) {
    this.epsilon = opts?.epsilon ?? 0.3;
    this.minEpsilon = opts?.minEpsilon ?? 0.05;
    this.decayRate = opts?.decayRate ?? 0.995;
  }

  /** Select an action given the current network context */
  selectAction(ctx: NetworkContext): Action {
    const bucket = contextBucket(ctx);
    const entries = this.getOrCreateEntries(bucket);

    // Epsilon-greedy exploration
    if (Math.random() < this.epsilon) {
      // Explore: random action
      const idx = Math.floor(Math.random() * NUM_ACTIONS);
      return ACTION_SPACE[idx];
    }

    // Exploit: pick action with highest average reward
    let bestIdx = 0;
    let bestAvg = -Infinity;

    for (let i = 0; i < NUM_ACTIONS; i++) {
      const entry = entries[i];
      // UCB1 bonus for under-explored actions
      const avg = entry.count > 0
        ? entry.totalReward / entry.count
        : 0;
      const ucbBonus = entry.count > 0
        ? Math.sqrt(2 * Math.log(this.totalSteps + 1) / entry.count)
        : Infinity; // Always try unexplored actions

      const score = avg + 0.5 * ucbBonus;
      if (score > bestAvg) {
        bestAvg = score;
        bestIdx = i;
      }
    }

    return ACTION_SPACE[bestIdx];
  }

  /** Record the outcome of an action */
  update(ctx: NetworkContext, action: Action, obs: Observation): void {
    const bucket = contextBucket(ctx);
    const entries = this.getOrCreateEntries(bucket);
    const reward = computeReward(obs);

    entries[action.actionIndex].totalReward += reward;
    entries[action.actionIndex].count += 1;

    this.totalSteps++;
    // Decay epsilon
    this.epsilon = Math.max(this.minEpsilon, this.epsilon * this.decayRate);
  }

  /** Get the current best action for a context (no exploration) */
  getBestAction(ctx: NetworkContext): Action {
    const bucket = contextBucket(ctx);
    const entries = this.getOrCreateEntries(bucket);

    let bestIdx = 0;
    let bestAvg = -Infinity;

    for (let i = 0; i < NUM_ACTIONS; i++) {
      const entry = entries[i];
      if (entry.count > 0) {
        const avg = entry.totalReward / entry.count;
        if (avg > bestAvg) {
          bestAvg = avg;
          bestIdx = i;
        }
      }
    }

    // If no data at all, use heuristic default
    if (bestAvg === -Infinity) {
      return heuristicAction(ctx);
    }

    return ACTION_SPACE[bestIdx];
  }

  /** Serialize Q-table to JSON for persistence */
  serialize(): string {
    const obj: Record<string, { totalReward: number; count: number }[]> = {};
    for (const [key, entries] of this.qTable) {
      obj[key] = entries.map((e) => ({ totalReward: e.totalReward, count: e.count }));
    }
    return JSON.stringify({ qTable: obj, epsilon: this.epsilon, totalSteps: this.totalSteps });
  }

  /** Restore Q-table from JSON */
  static deserialize(json: string): AdaptiveBandit {
    const data = JSON.parse(json);
    const agent = new AdaptiveBandit();
    agent.epsilon = data.epsilon ?? 0.3;
    agent.totalSteps = data.totalSteps ?? 0;

    for (const [key, entries] of Object.entries(data.qTable || {})) {
      agent.qTable.set(key, (entries as QEntry[]).map((e) => ({ ...e })));
    }
    return agent;
  }

  private getOrCreateEntries(bucket: string): QEntry[] {
    let entries = this.qTable.get(bucket);
    if (!entries) {
      entries = Array.from({ length: NUM_ACTIONS }, () => ({ totalReward: 0, count: 0 }));
      this.qTable.set(bucket, entries);
    }
    return entries;
  }
}

// --- Heuristic fallback (used before agent has data) ---

function heuristicAction(ctx: NetworkContext): Action {
  let chunkIdx: number;
  let parallelIdx: number;

  // Chunk size based on bandwidth and file size
  if (ctx.estimatedBandwidthMbps < 5 || ctx.fileSizeMB < 1) {
    chunkIdx = 0; // 64KB
  } else if (ctx.estimatedBandwidthMbps < 20 || ctx.fileSizeMB < 10) {
    chunkIdx = 2; // 256KB
  } else if (ctx.estimatedBandwidthMbps < 50) {
    chunkIdx = 3; // 512KB
  } else {
    chunkIdx = 4; // 1MB
  }

  // Parallelism based on file size and network quality
  if (ctx.fileSizeMB < 1 || ctx.lossRate > 0.05) {
    parallelIdx = 0; // 1 channel
  } else if (ctx.fileSizeMB < 10 || ctx.lossRate > 0.02) {
    parallelIdx = 2; // 4 channels
  } else if (ctx.fileSizeMB < 100) {
    parallelIdx = 3; // 6 channels
  } else if (ctx.estimatedBandwidthMbps > 50) {
    parallelIdx = 5; // 12 channels
  } else {
    parallelIdx = 4; // 8 channels
  }

  // Reduce parallelism if high loss
  if (ctx.lossRate > 0.03 && parallelIdx > 2) {
    parallelIdx = 2;
  }

  const actionIndex = chunkIdx * PARALLELISM_LEVELS.length + parallelIdx;
  return ACTION_SPACE[actionIndex];
}

// --- Network Probe ---

/** Measure network conditions from a set of RTCDataChannels */
export function probeNetworkContext(
  channels: RTCDataChannel[],
  fileSize: number,
  stats?: { bytesSent: number; elapsed: number; retransmits: number }
): NetworkContext {
  // Estimate bandwidth from recent transfer rate
  let estimatedBandwidthMbps = 50; // default assumption
  if (stats && stats.elapsed > 0) {
    estimatedBandwidthMbps = (stats.bytesSent * 8) / (stats.elapsed * 1000); // bytes to Mbps
  }

  // Estimate RTT from channel buffered amount (proxy)
  let avgBuffered = 0;
  for (const ch of channels) {
    avgBuffered += ch.bufferedAmount;
  }
  avgBuffered = channels.length > 0 ? avgBuffered / channels.length : 0;
  // Higher buffer = higher effective latency
  const avgRTTMs = Math.min(500, 10 + avgBuffered / (128 * 1024) * 50);

  // Retransmission rate estimate
  const retransmits = stats?.retransmits ?? 0;
  const totalChunks = stats && stats.bytesSent > 0 ? Math.max(1, stats.bytesSent / (256 * 1024)) : 1;
  const lossRate = Math.min(1, retransmits / totalChunks);

  // Buffer pressure
  const maxBuffer = 16 * 1024 * 1024; // 16MB high water mark
  const bufferPressure = Math.min(1, avgBuffered / maxBuffer);

  return {
    estimatedBandwidthMbps,
    avgRTTMs,
    lossRate,
    fileSizeMB: fileSize / (1024 * 1024),
    bufferPressure,
  };
}

// --- Singleton agent with localStorage persistence ---

const STORAGE_KEY = "vorp_adaptive_agent";

let _agent: AdaptiveBandit | null = null;

export function getAgent(): AdaptiveBandit {
  if (_agent) return _agent;

  try {
    const stored = typeof localStorage !== "undefined" ? localStorage.getItem(STORAGE_KEY) : null;
    if (stored) {
      _agent = AdaptiveBandit.deserialize(stored);
      return _agent;
    }
  } catch {
    // ignore
  }

  _agent = new AdaptiveBandit();
  return _agent;
}

export function saveAgent(): void {
  if (!_agent) return;
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(STORAGE_KEY, _agent.serialize());
    }
  } catch {
    // ignore
  }
}
