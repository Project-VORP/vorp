// Priority gate for speculative WebRTC sends.
//
// The predictor pre-stages chunks to a recipient *before* the user
// clicks Send. If a real send to the same recipient is in flight,
// speculation must yield — otherwise a wrong guess directly slows
// down the user's actual transfer. This is the contention metric
// Keith Winstein flagged ("how often is the real send worsened
// because it's stuck behind speculative sends the user never
// wanted, or didn't want yet?").
//
// Semantics:
//   - Real-send paths bracket their work with markRealTransferStart()
//     and call the returned end function on completion or failure.
//     Counter-based so concurrent real sends to the same recipient all
//     count, and the end function is idempotent.
//   - Speculative pushes call waitForSpeculativeSlot() between chunks.
//     They yield while (a) any real transfer to this recipient is
//     active, OR (b) the underlying channel's bufferedAmount is above
//     a low watermark. Granularity is per-chunk: we never preempt
//     mid-chunk; the next chunk just waits its turn.
//
// The low watermark is well below the prestagePush HIGH_WATER (64 MB),
// so even outside an active real send the speculative push naturally
// throttles itself instead of filling the pipe.

const SPECULATIVE_LOW_WATER = 8 * 1024 * 1024; // 8 MB
const POLL_MS = 50;

const realActive = new Map<string, number>();
const waiters = new Set<() => void>();

function notifyWaiters() {
  for (const w of Array.from(waiters)) w();
}

/**
 * Begin a real (user-initiated) transfer to recipientId. Returns an
 * end function the caller MUST invoke on completion OR failure
 * (use try/finally). The end function is idempotent — calling it
 * twice is a no-op.
 */
export function markRealTransferStart(recipientId: string): () => void {
  realActive.set(recipientId, (realActive.get(recipientId) || 0) + 1);
  notifyWaiters();
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    const next = (realActive.get(recipientId) || 1) - 1;
    if (next <= 0) realActive.delete(recipientId);
    else realActive.set(recipientId, next);
    notifyWaiters();
  };
}

export function isRealTransferActive(recipientId: string): boolean {
  return (realActive.get(recipientId) || 0) > 0;
}

/**
 * True if ANY real transfer (to any recipient) is currently in flight.
 * Used by the periodic auto-updater as a "safe to restart?" gate — we
 * never relaunch to apply an update while the user is mid-send.
 */
export function anyRealTransferActive(): boolean {
  return realActive.size > 0;
}

/** Inspection helper. Tests rely on this; production code shouldn't. */
export function _activeCount(recipientId: string): number {
  return realActive.get(recipientId) || 0;
}

/** Reset between tests. NOT for production use. */
export function _resetForTests(): void {
  realActive.clear();
  waiters.clear();
}

interface ChannelLike { bufferedAmount: number }

/**
 * Resolves once it's safe to enqueue the next speculative chunk: no
 * real transfer to this recipient is in flight AND the channel's
 * bufferedAmount is below the low watermark. Yields cooperatively;
 * does NOT busy-loop. An optional AbortSignal lets a stale speculative
 * push give up instead of waiting forever.
 */
export async function waitForSpeculativeSlot(
  recipientId: string,
  channel: ChannelLike,
  opts?: { signal?: AbortSignal },
): Promise<void> {
  while (true) {
    if (opts?.signal?.aborted) throw new Error("speculative push aborted");
    if (!isRealTransferActive(recipientId) && channel.bufferedAmount < SPECULATIVE_LOW_WATER) {
      return;
    }
    // Wait on either a real-transfer-state change OR a short poll
    // tick (also catches bufferedAmount draining without our event).
    await new Promise<void>(resolve => {
      const fire = () => { waiters.delete(fire); clearTimeout(timer); resolve(); };
      const timer = setTimeout(fire, POLL_MS);
      waiters.add(fire);
    });
  }
}

/** Interpret the follow-up chunk-query reply after a prestage-ack timeout.
 *  Sealed releases only count as delivered on explicit assembled:true, because
 *  an old relay drops enc/hash/releaseHash and { missing: [] } only proves the
 *  peer holds ciphertext. */
export function prestageAckFromQuery(
  reply: { missing: string[]; assembled?: boolean } | null,
  sealed: boolean,
): { ok: boolean } | null {
  if (reply?.assembled === true) return { ok: true };
  if (!sealed && reply && reply.assembled === undefined && reply.missing.length === 0) return { ok: true };
  return null;
}
