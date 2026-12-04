import jwt from "jsonwebtoken";
import type { Request, Response, NextFunction } from "express";

// ─── JWT configuration ───────────────────────────────────────────────────────
// JWT_SECRET MUST be set via environment variable. No fallback — a missing
// secret in production is a deployment error, not a "use the default" situation.
//
// Read LAZILY (not at module load): on Cloudflare Workers a top-level throw
// aborts the whole isolate before the first request and blocks deploys. Reading
// at first sign/verify keeps the hard requirement (still throws if truly unset)
// without that hazard. On Node/Netlify behaviour is identical — secret is set,
// first call succeeds.
export function getJwtSecret(): string {
  const secret = process.env.JWT_SECRET;
  if (!secret) {
    throw new Error(
      "JWT_SECRET environment variable is required. " +
      "Generate one with: node -e \"console.log(require('crypto').randomBytes(64).toString('hex'))\""
    );
  }
  return secret;
}

const JWT_ALGORITHM = "HS256" as const;
const JWT_EXPIRY = "7d"; // Down from 30d — compromised tokens now expire in 1 week

export interface JWTPayload {
  userId: string;
  email: string;
  username: string;
  /** Incremented on password change. Tokens issued before the change are
   *  rejected by authMiddleware even if they haven't expired yet. */
  tokenVersion?: number;
}

export function signToken(payload: JWTPayload): string {
  return jwt.sign(payload, getJwtSecret(), {
    expiresIn: JWT_EXPIRY,
    algorithm: JWT_ALGORITHM,
  });
}

export function verifyToken(token: string): JWTPayload {
  return jwt.verify(token, getJwtSecret(), {
    algorithms: [JWT_ALGORITHM],
  }) as JWTPayload;
}

// Hash of an emailed code for the stateless tokens below. These tokens go to
// the client and JWT payloads are only base64, so a plain hash of a 6-digit
// code could be brute-forced offline in under a second. Keying it with the
// server secret (and binding purpose + email) makes the token useless without
// actually receiving the email.
export async function emailCodeHash(purpose: string, email: string, code: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw", enc.encode(getJwtSecret()), { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
  );
  const mac = await crypto.subtle.sign("HMAC", key, enc.encode(`${purpose}|${email}|${code.trim()}`));
  return Array.from(new Uint8Array(mac)).map(b => b.toString(16).padStart(2, "0")).join("");
}

// Short-lived token issued when an unauthenticated user requests a
// registration OTP. Carries the email + OTP hash so /auth/register can
// verify both without us needing a server-side pending-registrations
// table. 10-minute lifetime matches the OTP itself.
export interface RegToken {
  email: string;
  otpHash: string;
  purpose: "register";
}

export function signRegToken(payload: Omit<RegToken, "purpose">): string {
  return jwt.sign({ ...payload, purpose: "register" as const }, getJwtSecret(), {
    expiresIn: "10m",
    algorithm: JWT_ALGORITHM,
  });
}

export function verifyRegToken(token: string): RegToken {
  return jwt.verify(token, getJwtSecret(), {
    algorithms: [JWT_ALGORITHM],
  }) as RegToken;
}

// Same stateless email-proof pattern for the landing's /contact form:
// the OTP hash travels inside a signed short-lived token instead of a
// DB row, so a sender has to actually receive mail at the address they
// claim before we accept a message. Distinct purpose string keeps this
// token unusable on /auth/register and vice versa.
export interface ContactToken {
  email: string;
  otpHash: string;
  purpose: "contact";
}

export function signContactToken(payload: Omit<ContactToken, "purpose">): string {
  return jwt.sign({ ...payload, purpose: "contact" as const }, getJwtSecret(), {
    expiresIn: "10m",
    algorithm: JWT_ALGORITHM,
  });
}

export function verifyContactToken(token: string): ContactToken {
  const decoded = jwt.verify(token, getJwtSecret(), {
    algorithms: [JWT_ALGORITHM],
  }) as ContactToken;
  if (decoded.purpose !== "contact") throw new Error("wrong token purpose");
  return decoded;
}

// Issued after a successful password (or email-OTP) sign-in for a user
// who has TOTP enabled. Holds the userId so the second-factor step can
// re-fetch the user without re-checking the password, and a purpose
// guard so this token can't be sent to any other endpoint. 10-min
// lifetime — same as the OTP it sits next to.
export interface PendingTotpToken {
  userId: string;
  purpose: "2fa-pending";
}

export function signPendingTotpToken(userId: string): string {
  return jwt.sign({ userId, purpose: "2fa-pending" as const }, getJwtSecret(), {
    expiresIn: "10m",
    algorithm: JWT_ALGORITHM,
  });
}

export function verifyPendingTotpToken(token: string): PendingTotpToken {
  return jwt.verify(token, getJwtSecret(), {
    algorithms: [JWT_ALGORITHM],
  }) as PendingTotpToken;
}

// ─── Auth middleware ──────────────────────────────────────────────────────────

// tokenVersion lives on the user row and goes up on every password change
// or reset. A token carrying an older version is a session from before the
// change and gets refused. To avoid a DynamoDB read on every request, each
// isolate caches the current version for TOKEN_VERSION_TTL_MS; the isolate
// that does the bump updates its cache right away, others catch up within
// the TTL.
const TOKEN_VERSION_TTL_MS = 60_000;
const tokenVersionCache = new Map<string, { v: number; gone: boolean; at: number }>();

/** Record a new tokenVersion for this isolate (call right after bumping). */
export function noteTokenVersion(userId: string, v: number): void {
  tokenVersionCache.set(userId, { v, gone: false, at: Date.now() });
}

async function currentTokenVersion(userId: string): Promise<{ v: number; gone: boolean } | null> {
  const hit = tokenVersionCache.get(userId);
  if (hit && Date.now() - hit.at < TOKEN_VERSION_TTL_MS) return hit;
  try {
    // Lazy import keeps auth.ts loadable without DynamoDB config (tests,
    // token helpers) and avoids an import cycle.
    const { db, USERS_TABLE } = await import("./db.js");
    const { GetCommand } = await import("@aws-sdk/lib-dynamodb");
    const r = await db.send(new GetCommand({
      TableName: USERS_TABLE,
      Key: { userId },
      ProjectionExpression: "userId, tokenVersion",
    }));
    const entry = { v: Number(r.Item?.tokenVersion) || 0, gone: !r.Item, at: Date.now() };
    if (tokenVersionCache.size > 50_000) tokenVersionCache.clear(); // bound memory
    tokenVersionCache.set(userId, entry);
    return entry;
  } catch (e) {
    // Fail open on a DynamoDB hiccup: logging every user out during a
    // blip is worse than a revoked token living a few more seconds.
    console.error("[auth] tokenVersion lookup failed:", e);
    return null;
  }
}

export async function authMiddleware(req: Request, res: Response, next: NextFunction) {
  const header = req.headers.authorization;
  if (!header?.startsWith("Bearer ")) {
    res.status(401).json({ error: "Missing authorization token" });
    return;
  }

  let payload: JWTPayload & { purpose?: string };
  try {
    payload = verifyToken(header.slice(7));
  } catch {
    res.status(401).json({ error: "Invalid or expired token" });
    return;
  }
  // The 2FA-pending, register and contact tokens are signed with the same
  // secret. They carry a `purpose` and are NOT sessions — without this
  // check the 2FA-pending token (handed out after the password alone) was
  // accepted as a full login, skipping the second factor.
  if (payload.purpose || typeof payload.userId !== "string" || !payload.userId) {
    res.status(401).json({ error: "Invalid or expired token" });
    return;
  }

  const current = await currentTokenVersion(payload.userId);
  if (current) {
    if (current.gone) {
      res.status(401).json({ error: "This account no longer exists" });
      return;
    }
    if ((Number(payload.tokenVersion) || 0) < current.v) {
      res.status(401).json({ error: "Your password was changed. Please sign in again." });
      return;
    }
  }

  (req as any).user = payload;
  next();
}

// ─── Rate limiting helpers ───────────────────────────────────────────────────
// DEPRECATED: per-isolate memory, so on Workers (many isolates) it barely
// limits anything. accounts.ts no longer uses it; use enforceRateLimits /
// rateLimit from middleware/rateLimit.ts (DynamoDB-backed, cluster-wide).

const loginAttempts = new Map<string, { count: number; resetAt: number }>();

const AUTH_RATE_LIMIT = 10;       // max attempts per window
const AUTH_RATE_WINDOW_MS = 15 * 60 * 1000; // 15 minutes

/** @deprecated per-isolate only; use enforceRateLimits from middleware/rateLimit.ts. */
export function checkAuthRateLimit(ip: string): boolean {
  const now = Date.now();
  const entry = loginAttempts.get(ip);
  if (!entry || now > entry.resetAt) {
    loginAttempts.set(ip, { count: 1, resetAt: now + AUTH_RATE_WINDOW_MS });
    return true; // allowed
  }
  entry.count++;
  return entry.count <= AUTH_RATE_LIMIT;
}

export function getClientIp(req: Request): string {
  // CF-Connecting-IP first: Cloudflare sets it and overwrites any value the
  // client sends. X-Forwarded-For's FIRST entry is whatever the client put
  // there (Cloudflare appends the real IP at the end), so trusting it let
  // anyone dodge every per-IP limit by sending a fresh fake header each try.
  // req.socket may not exist in serverless.
  return (
    (req.headers["cf-connecting-ip"] as string)?.trim() ||
    (req.headers["x-forwarded-for"] as string)?.split(",")[0]?.trim() ||
    (req.headers["x-real-ip"] as string) ||
    req.socket?.remoteAddress ||
    "unknown"
  );
}

// ─── Auth event logging ──────────────────────────────────────────────────────
// Structured JSON logs that a SIEM / CloudWatch / Datadog can parse.

export type AuthEvent =
  | "login_success"
  | "login_failed"
  | "login_2fa_required"
  | "register"
  | "register_failed"
  | "rate_limited"
  | "token_invalid"
  | "password_changed"
  | "google_login";

export function logAuthEvent(event: AuthEvent, meta: Record<string, unknown> = {}) {
  const entry = {
    ts: new Date().toISOString(),
    event,
    ...meta,
  };
  // JSON line to stdout — picked up by Netlify / CloudWatch / any log drain
  console.log(JSON.stringify(entry));
}
