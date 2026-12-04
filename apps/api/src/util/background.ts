/**
 * Keep fire-and-forget work alive after the response is sent.
 *
 * On Cloudflare Workers any promise still pending when the Response is
 * returned is cancelled, so `sendEmail(...).catch(...)` without an await
 * silently never runs. The Worker's express-shim puts `req.waitUntil` on
 * every request (backed by ctx.waitUntil); on Node there's no such hook
 * and the promise just runs on its own.
 */
export function runInBackground(req: unknown, task: Promise<unknown>): void {
  const wu = (req as { waitUntil?: (p: Promise<unknown>) => void } | undefined)?.waitUntil;
  const guarded = task.catch((e) => { console.error("[background] task failed:", e); });
  if (typeof wu === "function") wu(guarded);
}
