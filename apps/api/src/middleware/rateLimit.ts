import type { Request, Response, NextFunction } from "express";
import { UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { db } from "../db.js";
import { ensureTable } from "../util/ensureTable.js";
import { getClientIp } from "../auth.js";

/**
 * Shared (cluster-wide) fixed-window rate limiter backed by DynamoDB.
 *
 * Why not memory: on Cloudflare Workers every request can land on a different
 * isolate, so a per-isolate Map gave each attacker a fresh budget almost every
 * request — the old limiter was effectively off in production.
 *
 * Why not the Workers Rate Limiting binding: bindings live on the Worker `env`,
 * which the express-shim doesn't hand to route code (only process.env strings
 * reach it), it only supports 10 s / 60 s periods (login/OTP need 15 min), and
 * it's documented as approximate/per-location. One conditional UpdateItem per
 * sensitive request is cheap and exact.
 *
 * Each (bucket, id, window) is one item: `ADD n :1` guarded by `n < limit`, so
 * concurrent requests can never push the count past the limit. Items carry a
 * TTL (`expiresAt`, epoch seconds) so the table cleans itself up.
 *
 * If DynamoDB itself is failing we fall back to a per-isolate counter rather
 * than failing every login (fail-soft, still better than nothing).
 */
export const RATE_LIMIT_TABLE = process.env.RATE_LIMIT_TABLE || "vorp-ratelimits";

function ensureRateLimitTable(): Promise<void> {
  return ensureTable(
    {
      TableName: RATE_LIMIT_TABLE,
      BillingMode: "PAY_PER_REQUEST",
      AttributeDefinitions: [{ AttributeName: "k", AttributeType: "S" }],
      KeySchema: [{ AttributeName: "k", KeyType: "HASH" }],
    },
    { ttlAttribute: "expiresAt" },
  );
}

// Fallback store used only when DynamoDB errors.
const _fallback = new Map<string, { n: number; resetAt: number }>();
function fallbackHit(key: string, limit: number, resetAt: number): boolean {
  const now = Date.now();
  if (_fallback.size > 20_000) {
    for (const [k, v] of _fallback) if (v.resetAt <= now) _fallback.delete(k);
    if (_fallback.size > 20_000) _fallback.clear();
  }
  const e = _fallback.get(key);
  if (!e || e.resetAt <= now) { _fallback.set(key, { n: 1, resetAt }); return true; }
  e.n++;
  return e.n <= limit;
}

/** Short stable digest so raw emails/IPs aren't stored as table keys. */
async function digest(s: string): Promise<string> {
  const data = new TextEncoder().encode(s);
  const buf = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(buf).slice(0, 12)).map(b => b.toString(16).padStart(2, "0")).join("");
}

export interface LimitResult { ok: boolean; retryAfterSec: number }

/**
 * Count one hit against `bucket`/`id` in a fixed window of `windowSec`.
 * Returns ok=false once more than `limit` hits land in the current window.
 */
export async function hitRateLimit(bucket: string, id: string, limit: number, windowSec: number): Promise<LimitResult> {
  const now = Date.now();
  const windowMs = windowSec * 1000;
  const windowStart = Math.floor(now / windowMs) * windowMs;
  const resetAt = windowStart + windowMs;
  const retryAfterSec = Math.max(1, Math.ceil((resetAt - now) / 1000));
  const key = `${bucket}#${await digest(id)}#${windowStart}`;
  try {
    await ensureRateLimitTable();
    await db.send(new UpdateCommand({
      TableName: RATE_LIMIT_TABLE,
      Key: { k: key },
      UpdateExpression: "SET expiresAt = if_not_exists(expiresAt, :exp) ADD n :one",
      ConditionExpression: "attribute_not_exists(n) OR n < :limit",
      ExpressionAttributeValues: { ":one": 1, ":limit": limit, ":exp": Math.ceil(resetAt / 1000) + 60 },
    }));
    return { ok: true, retryAfterSec: 0 };
  } catch (e: any) {
    if (e?.name === "ConditionalCheckFailedException") return { ok: false, retryAfterSec };
    console.error("[rateLimit] DynamoDB limiter failed, using per-isolate fallback:", e?.name || e);
    return { ok: fallbackHit(key, limit, resetAt), retryAfterSec };
  }
}

export interface LimitCheck {
  bucket: string;
  /** Falsy id = skip this check (e.g. no email supplied). */
  id: string | undefined | null;
  limit: number;
  windowSec: number;
}

/**
 * Run several limit checks (all counted, in parallel). If any is over budget,
 * writes a 429 with Retry-After and returns false; the caller must return.
 */
export async function enforceRateLimits(
  res: Response,
  checks: LimitCheck[],
  message = "Too many attempts. Try again later.",
): Promise<boolean> {
  const active = checks.filter(c => c.id);
  const results = await Promise.all(active.map(c => hitRateLimit(c.bucket, String(c.id), c.limit, c.windowSec)));
  const blocked = results.filter(r => !r.ok);
  if (blocked.length === 0) return true;
  const retryAfterSec = Math.max(...blocked.map(r => r.retryAfterSec));
  res.setHeader("Retry-After", String(retryAfterSec));
  res.status(429).json({ error: message, retryAfterSec });
  return false;
}

/** Express-style middleware form of enforceRateLimits. */
export function rateLimit(opts: {
  bucket: string;
  limit: number;
  windowSec: number;
  key: (req: Request) => string | undefined | null;
  message?: string;
}) {
  return async function rateLimitMw(req: Request, res: Response, next: NextFunction): Promise<void> {
    const ok = await enforceRateLimits(res, [{ bucket: opts.bucket, id: opts.key(req), limit: opts.limit, windowSec: opts.windowSec }], opts.message);
    if (ok) next();
  };
}

interface Opts {
  capacity: number;       // max requests per window
  refillPerSec: number;   // sustained rate; window = capacity / refillPerSec seconds
  fallbackToIp?: boolean; // if no userId, use IP as the key
  /** Counter namespace. Give each call site its own; defaults to one derived
   *  from capacity/refill, which is unique for today's call sites. */
  bucket?: string;
}

/**
 * Per-user limiter (kept for the existing call site: friends /request).
 * Same signature as the old in-memory token bucket, now backed by the shared
 * DynamoDB fixed window: `capacity` requests per `capacity / refillPerSec` s.
 * Must run AFTER authMiddleware (reads req.user.userId).
 */
export function rateLimitPerUser(opts: Opts) {
  const windowSec = Math.max(1, Math.ceil(opts.capacity / opts.refillPerSec));
  const bucket = opts.bucket || `user-c${opts.capacity}-w${windowSec}`;
  return async function rateLimitUser(req: Request, res: Response, next: NextFunction): Promise<void> {
    const userId = (req as any).user?.userId as string | undefined;
    let key = userId;
    if (!key && opts.fallbackToIp) key = "ip:" + getClientIp(req);
    if (!key) { next(); return; }
    const ok = await enforceRateLimits(res, [{ bucket, id: key, limit: opts.capacity, windowSec }], "Slow down — too many requests.");
    if (ok) next();
  };
}
