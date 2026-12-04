import { Router } from "express";
import bcrypt from "bcryptjs";
import { v4 as uuid } from "uuid";
import { db, USERS_TABLE, createUser, getUserByEmail, getUserById, updateUsername, updatePasswordHash, getUsersByUsername, updateProfile, markEmailVerified, bumpTokenVersion, type User } from "../db.js";
import { searchUsernamePrefix, PREFIX_LEN } from "../util/usernamePrefix.js";
import { batchGetAll } from "../util/dynamo.js";
import { reserveUsername, releaseUsername } from "../util/usernames.js";
import { enforceRateLimits, rateLimitPerUser } from "../middleware/rateLimit.js";
import { runInBackground } from "../util/background.js";
import { sendEmail, loginOtpEmail, resetOtpEmail, registerOtpEmail } from "../util/email.js";
import { S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand } from "@aws-sdk/client-s3";
import { makeS3Client } from "../s3client.js";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { signToken, signRegToken, verifyRegToken, signPendingTotpToken, verifyPendingTotpToken, authMiddleware, getClientIp, logAuthEvent, getJwtSecret, noteTokenVersion, emailCodeHash, type JWTPayload } from "../auth.js";
import { generateSecret, generateURI, verifySync } from "otplib";
import { setTotpCandidate, enableTotp, disableTotp, addPasskeyForUser, setPasskeysForUser } from "../db.js";
import {
  generateRegistrationOptions,
  verifyRegistrationResponse,
  generateAuthenticationOptions,
  verifyAuthenticationResponse,
} from "@simplewebauthn/server";
import type { PasskeyCredential } from "../db.js";
import { STORAGE_LIMIT_BYTES } from "../limits.js";
import jwt from "jsonwebtoken";
// otplib v13 functional API. The TOTP class in v13 only exposes
// generate/verify/toURI — no verifySync, no generateURI — so the
// initial class-based attempt 500'd every enroll. The functional
// exports below cover everything we need synchronously: TOTP is the
// default strategy, defaults are SHA-1 + 30s period + 6 digits which
// matches Google Authenticator / Authy / 1Password / Bitwarden out
// of the box. epochTolerance set per verifySync call accepts the
// previous + next 30s slot for minor phone clock drift.

const router = Router();

/** Session JWT for a user row. Carries the row's tokenVersion so sessions
 *  issued before a password change/reset are refused by authMiddleware. */
function sessionToken(user: { userId: string; email: string; username: string; tokenVersion?: number }): string {
  return signToken({
    userId: user.userId,
    email: user.email,
    username: user.username,
    tokenVersion: Number((user as any).tokenVersion) || 0,
  });
}

/** Sign out every other session after a security change (bump tokenVersion)
 *  and return a fresh token that keeps THIS device signed in. */
async function rotateSession(user: User): Promise<string> {
  const tokenVersion = await bumpTokenVersion(user.userId);
  noteTokenVersion(user.userId, tokenVersion);
  return sessionToken({ ...user, tokenVersion });
}

/** 2FA on/off rotates sessions only for clients that say they will store the
 *  returned token (`rotateSession: true` in the body). Current desktop builds
 *  don't store it yet, and bumping without that would sign out the device
 *  that just made the change. */
const wantsRotation = (req: any) => req.body?.rotateSession === true;

// ─── Shared rate limits (DynamoDB-backed, cluster-wide; see rateLimit.ts) ───
const RL_WINDOW = 15 * 60; // seconds
/** Lowercased email for use as a limiter key (never stored raw — hashed). */
const emailKey = (e: unknown) => (typeof e === "string" && e.trim() ? e.trim().toLowerCase() : null);

/** The public user object every sign-in route returns. */
function publicUser(user: User) {
  return {
    userId: user.userId,
    email: user.email,
    username: user.username,
    usageBytes: user.usageBytes,
    usageLimitBytes: STORAGE_LIMIT_BYTES,
  };
}

/**
 * Final gate shared by EVERY sign-in method (password, email code,
 * passkey, 2FA step): refuse disabled accounts, and route TOTP-enabled
 * accounts through the 2FA step unless the caller already did it.
 * Writes the response itself.
 */
function completeSignIn(
  req: any,
  res: any,
  user: User,
  method: string,
  opts: { skip2fa?: boolean; extra?: Record<string, unknown> } = {},
): void {
  const ip = getClientIp(req);
  if (user.disabled) {
    logAuthEvent("login_failed", { ip, reason: "account_disabled", userId: user.userId, method });
    res.status(403).json({ error: "This account is not yet active." });
    return;
  }
  if (!opts.skip2fa && (user as any).totpEnabled) {
    const pendingToken = signPendingTotpToken(user.userId);
    logAuthEvent("login_2fa_required", { ip, userId: user.userId, method });
    res.json({ requires2fa: true, pendingToken });
    return;
  }
  logAuthEvent("login_success", { ip, userId: user.userId, method });
  res.json({ token: sessionToken(user), ...(opts.extra || {}), user: publicUser(user) });
}

// ─── Validation helpers ──────────────────────────────────────────────────────
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const PASSWORD_RE = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d).{8,128}$/;
// Password must contain at least: 1 lowercase, 1 uppercase, 1 digit, 8-128 chars

const BUCKET = process.env.QUEUE_BUCKET || "vorp-file-queue";
const s3 = makeS3Client();

// bcrypt hash of a random throwaway string, used only to equalize login
// timing when the email has no account.
const DUMMY_BCRYPT_HASH = "$2a$13$9h.cf29YQ9BmyXDyoo8Lz.BZPykbVh8ZHYt3wwMvDO14z74yFqTNG";

router.post("/register", async (req, res) => {
  const ip = getClientIp(req);

  // 10 per 15 min per IP, shared across every Worker isolate.
  if (!(await enforceRateLimits(res, [
    { bucket: "register-ip", id: ip, limit: 10, windowSec: RL_WINDOW },
  ]))) {
    logAuthEvent("rate_limited", { ip, route: "register" });
    return;
  }

  try {
    const { email, username, password, otp, regToken } = req.body;

    if (!email || !username || !password) {
      res.status(400).json({ error: "Email, username, and password required" });
      return;
    }

    if (!otp || !regToken) {
      res.status(400).json({ error: "Email verification required. Request a code first." });
      return;
    }

    if (!EMAIL_RE.test(email)) {
      res.status(400).json({ error: "Invalid email format" });
      return;
    }

    if (!PASSWORD_RE.test(password)) {
      res.status(400).json({ error: "Password must be 8+ characters with at least one uppercase letter, one lowercase letter, and one digit" });
      return;
    }

    if (!/^[a-zA-Z0-9_]{3,20}$/.test(username)) {
      res.status(400).json({ error: "Username must be 3-20 alphanumeric characters" });
      return;
    }

    const normalizedEmail = String(email).trim().toLowerCase();
    const normalizedUsername = username.toLowerCase();

    // Verify the registration OTP. The regToken is a 10-min JWT issued
    // when the user requested the code; it binds the email + OTP hash
    // so the client can't forge either independently.
    let regPayload;
    try {
      regPayload = verifyRegToken(regToken);
    } catch {
      res.status(401).json({ error: "Verification code expired. Request a new one." });
      return;
    }
    if (regPayload.purpose !== "register" || regPayload.email !== normalizedEmail) {
      res.status(401).json({ error: "Invalid verification code." });
      return;
    }
    const submittedOtpHash = await emailCodeHash("register", normalizedEmail, String(otp));
    if (!constantTimeEqual(submittedOtpHash, regPayload.otpHash)) {
      logAuthEvent("register_failed", { ip, reason: "bad_otp" });
      res.status(401).json({ error: "Wrong code. Try again." });
      return;
    }

    // Anti-enumeration: return the same generic error whether email is taken
    // or username is taken. Don't reveal WHICH field already exists.
    // Pass the trimmed (not lowercased) address so getUserByEmail's
    // exact-case fallback can still find legacy mixed-case rows.
    const existing = await getUserByEmail(String(email).trim());
    if (existing) {
      logAuthEvent("register_failed", { ip, reason: "email_taken" });
      res.status(409).json({ error: "An account with these details already exists" });
      return;
    }

    const userId = uuid();
    // Atomic username claim — two sign-ups racing for the same name can't
    // both win (the old code never checked usernames at all).
    if (!(await reserveUsername(normalizedUsername, userId))) {
      logAuthEvent("register_failed", { ip, reason: "username_taken" });
      res.status(409).json({ error: "An account with these details already exists" });
      return;
    }

    const passwordHash = await bcrypt.hash(password, 13); // bumped from 12

    try {
      await createUser({
        userId,
        email: normalizedEmail,
        username: normalizedUsername,
        passwordHash,
        usageBytes: 0,
        createdAt: new Date().toISOString(),
        // The emailed registration code was checked above.
        emailVerified: true,
      });
    } catch (e) {
      await releaseUsername(normalizedUsername, userId);
      throw e;
    }

    const token = signToken({ userId, email: normalizedEmail, username: normalizedUsername });
    logAuthEvent("register", { ip, userId });
    res.status(201).json({
      token,
      user: { userId, email: normalizedEmail, username: normalizedUsername, usageBytes: 0, usageLimitBytes: STORAGE_LIMIT_BYTES },
    });
  } catch (err: any) {
    if (err.name === "ConditionalCheckFailedException") {
      res.status(409).json({ error: "An account with these details already exists" });
      return;
    }
    logAuthEvent("register_failed", { ip, reason: "internal_error" });
    res.status(500).json({ error: "Internal server error" });
  }
});

router.post("/login", async (req, res) => {
  const ip = getClientIp(req);

  try {
    const { email, password } = req.body || {};

    if (!email || !password) {
      res.status(400).json({ error: "Email and password required" });
      return;
    }

    // Per IP (stops one source spraying many accounts) and per email
    // (stops a botnet focusing on one account). The per-email cap is set
    // higher so a stranger can't trivially lock someone out.
    if (!(await enforceRateLimits(res, [
      { bucket: "login-ip", id: ip, limit: 10, windowSec: RL_WINDOW },
      { bucket: "login-email", id: emailKey(email), limit: 20, windowSec: RL_WINDOW },
    ], "Too many login attempts. Try again in 15 minutes."))) {
      logAuthEvent("rate_limited", { ip, route: "login" });
      return;
    }

    // getUserByEmail lowercases first (how accounts are stored) and falls
    // back to the exact string for legacy mixed-case rows — so pass the
    // trimmed input, NOT a lowercased copy, or that fallback never runs.
    const user = await getUserByEmail(String(email).trim());
    if (!user) {
      // Burn a bcrypt compare anyway so "no such email" isn't noticeably
      // faster than "wrong password" (account-existence timing oracle).
      await bcrypt.compare(String(password), DUMMY_BCRYPT_HASH).catch(() => false);
      logAuthEvent("login_failed", { ip, reason: "user_not_found" });
      res.status(401).json({ error: "Invalid credentials" });
      return;
    }

    // Google / email-code accounts have no password hash; bcrypt against ""
    // throws, which used to surface as a 500 instead of "Invalid credentials".
    // Burn a compare against the dummy hash instead, so a password-less
    // account isn't measurably faster to reject (account-type timing oracle).
    let valid = false;
    if (user.passwordHash) valid = await bcrypt.compare(String(password), user.passwordHash);
    else await bcrypt.compare(String(password), DUMMY_BCRYPT_HASH).catch(() => false);
    if (!valid) {
      logAuthEvent("login_failed", { ip, reason: "wrong_password", userId: user.userId });
      res.status(401).json({ error: "Invalid credentials" });
      return;
    }

    // Disabled check happens only after the password (answering "not yet
    // active" earlier told anyone which emails had accounts), then the 2FA
    // gate: with TOTP on, the password alone just earns a pending token for
    // /auth/2fa/verify-login.
    completeSignIn(req, res, user, "password");
  } catch (err) {
    logAuthEvent("login_failed", { ip, reason: "internal_error" });
    res.status(500).json({ error: "Internal server error" });
  }
});

// ─── Magic-code (passwordless) auth ─────────────────────────────────────────

// Legacy magic-code sign-in. /send-code used to hand the 6-digit code back
// in the response body ("dev_code"), so anyone could sign in as anyone just
// by knowing their email, and /verify-code skipped 2FA and auto-created
// accounts for unverified addresses. Nothing in the app calls these any
// more — email sign-in goes through /otp/request + /otp/verify-login, which
// actually emails the code. Both now answer 410 Gone.
router.post("/send-code", (_req, res) => {
  res.status(410).json({ error: "This sign-in method has been retired. Use the email code option instead." });
});

router.post("/verify-code", (_req, res) => {
  res.status(410).json({ error: "This sign-in method has been retired. Use the email code option instead." });
});

// Google sign-in retired. Accounts that were created with Google still have
// their email, so they sign in with the email code (/auth/otp/*).
router.post("/google", (_req, res) => {
  res.status(410).json({ error: "Google sign-in has been retired. Sign in with your email instead." });
});

// Shared demo login retired: it handed out a session for one public account
// to anyone who asked. Nothing in the app calls it.
router.post("/demo", (_req, res) => {
  res.status(410).json({ error: "Demo sign-in has been retired." });
});

router.get("/me", authMiddleware, async (req, res) => {
  try {
    const { userId } = (req as any).user as JWTPayload;
    const user = await getUserById(userId);
    if (!user) {
      res.status(404).json({ error: "User not found" });
      return;
    }

    res.json({
      userId: user.userId,
      email: user.email,
      username: user.username,
      usageBytes: user.usageBytes,
      usageLimitBytes: STORAGE_LIMIT_BYTES,
      bio: user.bio || "",
      profilePicUrl: user.profilePicUrl || "",
      searchable: user.searchable !== false,
      createdAt: user.createdAt,
      developer: user.developer === true,
    });
  } catch (err) {
    console.error("Profile error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// Developer-access request form. Public (no auth) — the desktop app's
// "Request developer access" button opens this in the browser. Submissions
// post to /api/feedback (reuses that table), tagged so they're easy to find;
// the admin then sets `developer: true` on the user record to grant access.
router.get("/dev-apply", (_req, res) => {
  res.setHeader("content-type", "text/html; charset=utf-8");
  res.send(`<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>VORP — Developer Access</title>
<style>
  *{box-sizing:border-box} body{margin:0;background:#161618;color:#fff;font-family:'Segoe UI',system-ui,-apple-system,sans-serif;display:flex;min-height:100vh;align-items:center;justify-content:center;padding:24px}
  .card{width:100%;max-width:440px;background:#1c1c20;border:1px solid rgba(255,255,255,.08);border-radius:16px;padding:30px 28px}
  h1{font-size:22px;margin:0 0 6px} p.sub{font-size:13px;color:rgba(255,255,255,.5);margin:0 0 22px;line-height:1.5}
  label{display:block;font-size:12px;color:rgba(255,255,255,.55);margin:14px 0 6px}
  input,textarea{width:100%;background:#161618;border:1px solid rgba(255,255,255,.12);border-radius:8px;color:#fff;padding:10px 12px;font-size:14px;font-family:inherit}
  textarea{min-height:90px;resize:vertical}
  button{width:100%;margin-top:20px;padding:12px;background:#3b82f6;color:#fff;border:none;border-radius:8px;font-size:14px;font-weight:600;cursor:pointer}
  button:disabled{opacity:.5;cursor:default}
  .ok{text-align:center;padding:20px 0} .ok h1{color:#34d399}
  .err{color:#f87171;font-size:12px;margin-top:10px;min-height:14px}
</style></head>
<body><div class="card" id="card">
  <h1>Developer access</h1>
  <p class="sub">Developer mode unlocks transfer logs and advanced tools. Tell us a bit about you and we'll review it.</p>
  <form id="f">
    <label>Your VORP email</label><input name="email" type="email" required placeholder="you@example.com"/>
    <label>GitHub</label><input name="github" required placeholder="github.com/yourname"/>
    <label>LinkedIn</label><input name="linkedin" placeholder="linkedin.com/in/yourname"/>
    <label>Why do you want developer mode?</label><textarea name="reason" required placeholder="What are you building or testing?"></textarea>
    <button type="submit" id="b">Request access</button>
    <div class="err" id="e"></div>
  </form>
</div>
<script>
  var f=document.getElementById('f'),b=document.getElementById('b'),e=document.getElementById('e');
  f.addEventListener('submit',async function(ev){ev.preventDefault();e.textContent='';b.disabled=true;b.textContent='Sending…';
    var d=Object.fromEntries(new FormData(f).entries());
    var msg='GitHub: '+d.github+'\\nLinkedIn: '+(d.linkedin||'(none)')+'\\n\\nWhy: '+d.reason;
    try{
      var r=await fetch('/api/feedback',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({email:d.email,subject:'Developer access request',message:msg})});
      if(!r.ok){var j=await r.json().catch(function(){return{}});throw new Error(j.error||'Failed');}
      document.getElementById('card').innerHTML='<div class="ok"><h1>Request sent ✓</h1><p class="sub">Thanks! We\\'ll review your request and email you if you\\'re approved.</p></div>';
    }catch(err){e.textContent=err.message||'Something went wrong';b.disabled=false;b.textContent='Request access';}
  });
</script>
</body></html>`);
});

router.get("/search/:query", authMiddleware, async (req, res) => {
  try {
    const { userId } = (req as any).user as JWTPayload;
    const raw = String(req.params.query || "").trim();
    const query = raw.toLowerCase();
    if (!query || query.length > 254) { res.json({ user: null, users: [] }); return; }

    if (!(await enforceRateLimits(res, [
      { bucket: "search-user", id: userId, limit: 30, windowSec: 60 },
    ], "Too many searches. Slow down a little."))) return;

    // A full email address is an exact lookup via email-index (emails never
    // match partially and are never returned). Otherwise an exact username
    // via username-index, plus 3+ char prefix matches from the small
    // vorp-username-prefix table (see util/usernamePrefix.ts). No table scans:
    // the old Scan's cost grew with every sign-up and it silently stopped
    // after 20 pages. (Emails never match partially: that let anyone harvest
    // addresses.)
    let candidates: User[];
    if (query.includes("@")) {
      const u = await getUserByEmail(raw);
      candidates = u ? [u] : [];
    } else {
      candidates = await getUsersByUsername(query);
      // Prefix matches from vorp-username-prefix (one Query, no scan). The
      // index rows are hints: re-read the user rows and keep only those whose
      // current username still starts with the query.
      if (query.length >= PREFIX_LEN) {
        try {
          const hits = await searchUsernamePrefix(query, 20);
          const have = new Set(candidates.map(u => u.userId));
          const ids = hits.map(h => h.userId).filter(id => !have.has(id));
          if (ids.length > 0) {
            const rows = await batchGetAll<User>(USERS_TABLE, ids.map(id => ({ userId: id })));
            const byId = new Map(rows.map(u => [u.userId, u]));
            for (const id of ids) {
              const u = byId.get(id);
              if (u && String(u.username || "").toLowerCase().startsWith(query)) candidates.push(u);
            }
          }
        } catch (e) {
          // Exact match still works if the prefix table is unavailable.
          console.warn("[search] prefix lookup failed:", (e as any)?.name || e);
        }
      }
    }
    candidates = candidates.filter(u =>
      u.userId !== userId && u.disabled !== true && u.searchable !== false,
    );

    // Hide users the searcher has blocked, and users who have blocked
    // the searcher. Block must be invisible both ways — otherwise the
    // blocked user can still search-find the blocker and harass.
    if (candidates.length > 0) {
      const blocked = await blockedEitherWay(userId, candidates.map(u => u.userId));
      candidates = candidates.filter(u => !blocked.has(u.userId));
    }

    const users = candidates.slice(0, 20).map(u => ({
      userId: u.userId,
      username: u.username,
      bio: u.bio || "",
    }));

    res.json({ user: users[0] || null, users });
  } catch (err) {
    console.error("Search error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

/** userIds (from `others`) that `me` has blocked or that have blocked `me`.
 *  One BatchGet for both directions instead of a Query per candidate.
 *  vorp-blocks is keyed (userId, blockedId). Keys DynamoDB leaves
 *  unprocessed after retries are treated as blocked (fail closed). */
async function blockedEitherWay(me: string, others: string[]): Promise<Set<string>> {
  const { BatchGetCommand } = await import("@aws-sdk/lib-dynamodb");
  const TABLE = "vorp-blocks";
  const out = new Set<string>();
  const ids = [...new Set(others)].slice(0, 50); // 2 keys each, BatchGet max is 100
  let keys: Record<string, any>[] = ids.flatMap(id => [
    { userId: me, blockedId: id },  // I blocked them
    { userId: id, blockedId: me },  // they blocked me
  ]);
  for (let attempt = 0; keys.length > 0 && attempt < 3; attempt++) {
    const r = await db.send(new BatchGetCommand({
      RequestItems: { [TABLE]: { Keys: keys, ProjectionExpression: "userId, blockedId" } },
    }));
    for (const it of r.Responses?.[TABLE] || []) {
      out.add(it.userId === me ? it.blockedId : it.userId);
    }
    keys = (r.UnprocessedKeys?.[TABLE]?.Keys as Record<string, any>[]) || [];
  }
  for (const k of keys) out.add(k.userId === me ? k.blockedId : k.userId);
  return out;
}

// For Google sign-in users who got auto-generated usernames
const USERNAME_CHANGE_COOLDOWN_MS = 14 * 24 * 60 * 60 * 1000; // 14 days

router.post("/set-username", authMiddleware, async (req, res) => {
  try {
    const { userId } = (req as any).user as JWTPayload;
    const { username } = req.body;

    if (!username || !/^[a-zA-Z0-9_]{3,20}$/.test(username)) {
      res.status(400).json({ error: "Username must be 3-20 alphanumeric characters" });
      return;
    }

    const normalizedUsername = username.toLowerCase();

    const currentUser = await getUserById(userId);
    if (!currentUser) {
      res.status(404).json({ error: "User not found" });
      return;
    }

    // No-op fast-path: setting the same username they already have.
    // Don't punish that, don't burn the cooldown.
    if (currentUser.username === normalizedUsername) {
      const token = sessionToken(currentUser);
      res.json({
        token,
        user: {
          userId: currentUser.userId,
          email: currentUser.email,
          username: currentUser.username,
          usageBytes: currentUser.usageBytes,
          usageLimitBytes: STORAGE_LIMIT_BYTES,
        },
      });
      return;
    }

    // 14-day cooldown between user-initiated renames. Admin renames don't
    // bump this clock (see updateUsernameAdmin). Treat missing field as
    // "never changed before" → allow the first rename freely.
    const lastChange = Number((currentUser as any).lastUsernameChangeAt) || 0;
    if (lastChange > 0) {
      const elapsed = Date.now() - lastChange;
      if (elapsed < USERNAME_CHANGE_COOLDOWN_MS) {
        const daysLeft = Math.ceil((USERNAME_CHANGE_COOLDOWN_MS - elapsed) / (24 * 60 * 60 * 1000));
        res.status(429).json({
          error: `You can change your username once every 14 days. Try again in ${daysLeft} day${daysLeft === 1 ? "" : "s"}.`,
          retryAfterMs: USERNAME_CHANGE_COOLDOWN_MS - elapsed,
        });
        return;
      }
    }

    // Atomic claim (checks legacy rows via the index, then a conditional
    // reservation write), so two people can't grab the same name at once.
    if (!(await reserveUsername(normalizedUsername, userId))) {
      res.status(409).json({ error: "Username already taken" });
      return;
    }

    try {
      await updateUsername(userId, normalizedUsername);
    } catch (e) {
      await releaseUsername(normalizedUsername, userId);
      throw e;
    }
    // Free the old name for others (no-op for legacy names never reserved).
    // Skip when only the case changed (legacy "Bob" -> "bob"): the old and
    // new names share one reservation/prefix row, which we just claimed.
    if (String(currentUser.username || "").toLowerCase() !== normalizedUsername) {
      await releaseUsername(currentUser.username, userId);
    }

    const user = await getUserById(userId);
    if (!user) {
      res.status(404).json({ error: "User not found" });
      return;
    }

    const token = sessionToken(user);
    res.json({
      token,
      user: {
        userId: user.userId,
        email: user.email,
        username: user.username,
        usageBytes: user.usageBytes,
        usageLimitBytes: STORAGE_LIMIT_BYTES,
      },
    });
  } catch (err) {
    console.error("Set username error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

router.post("/change-password", authMiddleware, rateLimitPerUser({ capacity: 10, refillPerSec: 10 / RL_WINDOW, bucket: "change-password" }), async (req, res) => {
  try {
    const { userId } = (req as any).user as JWTPayload;
    const { currentPassword, newPassword } = req.body;

    if (!newPassword || !PASSWORD_RE.test(newPassword)) {
      res.status(400).json({ error: "Password must be 8+ characters with at least one uppercase letter, one lowercase letter, and one digit" });
      return;
    }

    const user = await getUserById(userId);
    if (!user) {
      res.status(404).json({ error: "User not found" });
      return;
    }

    // Legacy Google / email-code accounts have no passwordHash. Setting a
    // first password from just a session token would let a stolen token
    // turn into a permanent login, so those accounts go through the
    // emailed-code reset flow instead (/otp/request purpose "reset" +
    // /otp/verify-reset), which proves control of the inbox.
    if (!user.passwordHash) {
      res.status(400).json({ error: "This account doesn't have a password yet. Sign out and use \"Forgot password\" to set one with a code we email you." });
      return;
    }
    if (!currentPassword) {
      res.status(400).json({ error: "Current password required" });
      return;
    }
    const valid = await bcrypt.compare(String(currentPassword), user.passwordHash);
    if (!valid) {
      res.status(401).json({ error: "Current password is incorrect" });
      return;
    }

    const newHash = await bcrypt.hash(newPassword, 12);
    // Bumps tokenVersion: every other signed-in device is signed out. This
    // device gets a fresh token so it stays signed in.
    const tokenVersion = await updatePasswordHash(userId, newHash);
    noteTokenVersion(userId, tokenVersion);

    res.json({ message: "Password updated", token: sessionToken({ ...user, tokenVersion }) });
  } catch (err) {
    console.error("Change password error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

router.put("/profile", authMiddleware, async (req, res) => {
  try {
    const { userId } = (req as any).user as JWTPayload;
    const { bio, searchable } = req.body;

    if (bio !== undefined && typeof bio === "string" && bio.length > 200) {
      res.status(400).json({ error: "Bio must be 200 characters or less" });
      return;
    }

    const updates: { bio?: string; searchable?: boolean } = {};
    if (bio !== undefined) updates.bio = bio || "";
    if (searchable !== undefined) updates.searchable = Boolean(searchable);
    await updateProfile(userId, updates);

    const user = await getUserById(userId);
    if (!user) { res.status(404).json({ error: "User not found" }); return; }

    res.json({
      userId: user.userId,
      email: user.email,
      username: user.username,
      usageBytes: user.usageBytes,
      usageLimitBytes: STORAGE_LIMIT_BYTES,
      bio: user.bio || "",
      profilePicUrl: user.profilePicUrl || "",
      searchable: user.searchable !== false,
    });
  } catch (err) {
    console.error("Update profile error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

router.post("/profile-pic", authMiddleware, rateLimitPerUser({ capacity: 20, refillPerSec: 20 / 3600, bucket: "profile-pic" }), async (req, res) => {
  try {
    const { userId } = (req as any).user as JWTPayload;
    const { contentType, size } = req.body || {};

    // Only plain image types, so the S3 key can't be steered by a crafted type.
    const EXT: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif" };
    const ext = typeof contentType === "string" ? EXT[contentType] : undefined;
    if (!ext) {
      res.status(400).json({ error: "Must be a PNG, JPG, WebP or GIF image" });
      return;
    }
    // The app sends the size: sign the upload for exactly that many bytes,
    // so nobody can push a huge file into the bucket. (The app uploads a
    // 256x256 PNG, a few hundred KB at most.)
    // Required: an unbound URL would let anyone push a 5 GB object.
    const MAX_PIC_BYTES = 2 * 1024 * 1024;
    const n = Number(size);
    if (!Number.isInteger(n) || n <= 0 || n > MAX_PIC_BYTES) {
      res.status(400).json({ error: "Profile pictures can be up to 2 MB" });
      return;
    }
    const key = `profile-pics/${userId}.${ext}`;

    const putUrl = await getSignedUrl(s3, new PutObjectCommand({
      Bucket: BUCKET,
      Key: key,
      ContentType: contentType,
      ContentLength: n,
    }), { expiresIn: 300 });

    const getUrl = await getSignedUrl(s3, new GetObjectCommand({
      Bucket: BUCKET,
      Key: key,
    }), { expiresIn: 604800 }); // 7 days

    // Store the S3 key rather than the signed URL so it can be re-signed on demand
    const profilePicUrl = `s3://${BUCKET}/${key}`;
    await updateProfile(userId, { profilePicUrl });

    res.json({ uploadUrl: putUrl, viewUrl: getUrl, profilePicUrl });
  } catch (err) {
    console.error("Profile pic upload error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

router.delete("/profile-pic", authMiddleware, async (req, res) => {
  try {
    const { userId } = (req as any).user as JWTPayload;
    const user = await getUserById(userId);
    if (user?.profilePicUrl) {
      const match = user.profilePicUrl.match(/^s3:\/\/([^/]+)\/(.+)$/);
      if (match) {
        try { await s3.send(new DeleteObjectCommand({ Bucket: match[1], Key: match[2] })); } catch {}
      }
      const { UpdateCommand } = await import("@aws-sdk/lib-dynamodb");
      await db.send(new UpdateCommand({
        TableName: "vorp-users",
        Key: { userId },
        UpdateExpression: "REMOVE profilePicUrl",
      }));
    }
    res.json({ ok: true });
  } catch (err) {
    console.error("Profile pic delete error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

router.get("/profile-pic-url", authMiddleware, async (req, res) => {
  try {
    const { userId } = (req as any).user as JWTPayload;
    const user = await getUserById(userId);
    if (!user || !user.profilePicUrl) {
      res.json({ url: "" });
      return;
    }

    const match = user.profilePicUrl.match(/^s3:\/\/([^/]+)\/(.+)$/);
    if (!match) { res.json({ url: "" }); return; }

    const url = await getSignedUrl(s3, new GetObjectCommand({
      Bucket: match[1],
      Key: match[2],
    }), { expiresIn: 604800 });

    res.json({ url });
  } catch (err) {
    console.error("Profile pic URL error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

router.get("/profile/:username", authMiddleware, async (req, res) => {
  try {
    const username = String(req.params.username).toLowerCase();
    const users = await getUsersByUsername(username);
    const user = users[0] || null;
    if (!user || user.disabled) { res.status(404).json({ error: "User not found" }); return; }

    let profilePicUrl = "";
    if (user.profilePicUrl) {
      const match = user.profilePicUrl.match(/^s3:\/\/([^/]+)\/(.+)$/);
      if (match) {
        try { profilePicUrl = await getSignedUrl(s3, new GetObjectCommand({ Bucket: match[1], Key: match[2] }), { expiresIn: 3600 }); } catch {}
      }
    }

    res.json({
      userId: user.userId,
      username: user.username,
      bio: user.bio || "",
      profilePicUrl,
      createdAt: user.createdAt,
    });
  } catch (err) {
    console.error("Public profile error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// ─── Email OTP: passwordless login + password reset ──────────────────
//
// One mechanism, two purposes. /auth/otp/request generates a 6-digit
// code, hashes it with SHA-256 (so the raw code is never at rest in
// DynamoDB), persists the hash + expiry + purpose on the user row,
// and emails the code via Resend. /auth/otp/verify-login and
// /auth/otp/verify-reset consume the code: the former issues a JWT,
// the latter sets a new password.
//
// Rate-limit posture: 60 s cooldown between requests per email, plus
// shared per-IP / per-email limits on request AND verify. Verify attempts
// are capped at 5 per 15-minute attempt window per account; asking for a
// new code inside the window does NOT reset the count (it used to, which
// turned "5 tries" into "5 tries per minute"). Each attempt is reserved
// atomically on the user row (consistent read, conditional update) before
// the code is compared, so parallel requests can't overshoot the cap.
// Codes are single-use (the clear is conditional on the code being there).

const OTP_TTL_MS = 10 * 60 * 1000; // 10 minutes
const OTP_REQUEST_COOLDOWN_MS = 60 * 1000; // 1 minute
const OTP_MAX_ATTEMPTS = 5;
const OTP_ATTEMPT_WINDOW_MS = 15 * 60 * 1000;

function generateOtp(): string {
  // 6 decimal digits. crypto.getRandomValues is available in CF
  // Workers + Node 22 (used during the API package's own typecheck).
  // Reject biased modulo by drawing fresh values until below the
  // largest multiple of 1_000_000 fitting in a u32.
  const limit = Math.floor(0xffffffff / 1_000_000) * 1_000_000;
  const buf = new Uint32Array(1);
  while (true) {
    crypto.getRandomValues(buf);
    if (buf[0] < limit) {
      return String(buf[0] % 1_000_000).padStart(6, "0");
    }
  }
}

async function sha256Hex(s: string): Promise<string> {
  const data = new TextEncoder().encode(s);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, "0")).join("");
}

/** Constant-time string compare. Both strings must be the same length
 *  to be considered equal. */
function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** Strongly consistent read of the OTP fields (the email-index GSI the
 *  caller found the user through can lag behind the last write). */
async function readOtpState(userId: string): Promise<Record<string, any> | null> {
  const { GetCommand } = await import("@aws-sdk/lib-dynamodb");
  const r = await db.send(new GetCommand({
    TableName: USERS_TABLE,
    Key: { userId },
    ConsistentRead: true,
    ProjectionExpression: "userId, otpHash, otpExpiresAt, otpPurpose, otpAttempts, otpRequestedAt, otpWindowEndsAt",
  }));
  return r.Item || null;
}

/** Store a fresh code. Inside an open attempt window the attempt count is
 *  kept; only when the window has lapsed does a new one start at 0. */
async function storeOtp(userId: string, otpHash: string, purpose: "login" | "reset", now: number): Promise<void> {
  const { UpdateCommand } = await import("@aws-sdk/lib-dynamodb");
  const base = {
    ":h": otpHash, ":e": now + OTP_TTL_MS, ":p": purpose, ":r": now, ":now": now,
  };
  for (let i = 0; i < 2; i++) {
    try {
      await db.send(new UpdateCommand({
        TableName: USERS_TABLE,
        Key: { userId },
        UpdateExpression: "SET otpHash = :h, otpExpiresAt = :e, otpPurpose = :p, otpRequestedAt = :r",
        ConditionExpression: "otpWindowEndsAt > :now",
        ExpressionAttributeValues: base,
      }));
      return;
    } catch (e: any) {
      if (e?.name !== "ConditionalCheckFailedException") throw e;
    }
    try {
      await db.send(new UpdateCommand({
        TableName: USERS_TABLE,
        Key: { userId },
        UpdateExpression: "SET otpHash = :h, otpExpiresAt = :e, otpPurpose = :p, otpRequestedAt = :r, otpAttempts = :zero, otpWindowEndsAt = :w",
        ConditionExpression: "attribute_not_exists(otpWindowEndsAt) OR otpWindowEndsAt <= :now",
        ExpressionAttributeValues: { ...base, ":zero": 0, ":w": now + OTP_ATTEMPT_WINDOW_MS },
      }));
      return;
    } catch (e: any) {
      // A parallel request just opened a window: loop and keep its count.
      if (e?.name !== "ConditionalCheckFailedException") throw e;
    }
  }
  throw new Error("otp store contention");
}

/** Atomically spend one verify attempt against the code we just read.
 *  Fails if the code changed/expired or the window is at the cap. */
async function reserveOtpAttempt(userId: string, otpHash: string, now: number): Promise<boolean> {
  const { UpdateCommand } = await import("@aws-sdk/lib-dynamodb");
  try {
    await db.send(new UpdateCommand({
      TableName: USERS_TABLE,
      Key: { userId },
      UpdateExpression: "ADD otpAttempts :one",
      ConditionExpression:
        "otpHash = :h AND otpExpiresAt > :now AND (attribute_not_exists(otpAttempts) OR otpAttempts < :max)",
      ExpressionAttributeValues: { ":one": 1, ":h": otpHash, ":now": now, ":max": OTP_MAX_ATTEMPTS },
    }));
    return true;
  } catch (e: any) {
    if (e?.name === "ConditionalCheckFailedException") return false;
    throw e;
  }
}

/** Consume the code. Conditional on it still being the same code, so two
 *  parallel correct submissions can't both use it. Returns false if it was
 *  already consumed. Clears the attempt window too (they proved the code). */
async function consumeOtp(userId: string, otpHash: string): Promise<boolean> {
  const { UpdateCommand } = await import("@aws-sdk/lib-dynamodb");
  try {
    await db.send(new UpdateCommand({
      TableName: USERS_TABLE,
      Key: { userId },
      UpdateExpression: "REMOVE otpHash, otpExpiresAt, otpPurpose, otpAttempts, otpWindowEndsAt",
      ConditionExpression: "otpHash = :h",
      ExpressionAttributeValues: { ":h": otpHash },
    }));
    return true;
  } catch (e: any) {
    if (e?.name === "ConditionalCheckFailedException") return false;
    throw e;
  }
}

/**
 * Shared verify path for both OTP purposes. Returns the user on a correct
 * code (already consumed), or null after writing the error response.
 */
async function verifyOtpCode(req: any, res: any, purpose: "login" | "reset"): Promise<User | null> {
  const { email, otp } = req.body || {};
  const ip = getClientIp(req);
  if (!(await enforceRateLimits(res, [
    { bucket: "otp-verify-ip", id: ip, limit: 20, windowSec: RL_WINDOW },
    { bucket: "otp-verify-email", id: emailKey(email), limit: 10, windowSec: RL_WINDOW },
  ], "Too many attempts. Wait a few minutes and try again."))) {
    logAuthEvent("rate_limited", { ip, route: `otp-verify-${purpose}` });
    return null;
  }
  const user = await getUserByEmail(String(email).trim());
  if (!user) { res.status(401).json({ error: "Invalid or expired code" }); return null; }
  const now = Date.now();
  const st = await readOtpState(user.userId);
  if (!st?.otpHash || st.otpPurpose !== purpose || Number(st.otpExpiresAt) <= now) {
    res.status(401).json({ error: "Invalid or expired code" });
    return null;
  }
  if (!(await reserveOtpAttempt(user.userId, st.otpHash, now))) {
    if (Number(st.otpAttempts) >= OTP_MAX_ATTEMPTS) {
      res.status(429).json({ error: "Too many attempts. Wait 15 minutes, then request a new code." });
    } else {
      res.status(401).json({ error: "Invalid or expired code" });
    }
    return null;
  }
  const submittedHash = await sha256Hex(String(otp).trim());
  if (!constantTimeEqual(submittedHash, st.otpHash)) {
    logAuthEvent("login_failed", { ip, reason: "bad_otp", userId: user.userId, purpose });
    res.status(401).json({ error: "Invalid or expired code" });
    return null;
  }
  if (!(await consumeOtp(user.userId, st.otpHash))) {
    res.status(401).json({ error: "Invalid or expired code" });
    return null;
  }
  return user;
}

router.post("/otp/request", async (req, res) => {
  try {
    const { email, purpose } = req.body || {};
    if (!email || typeof email !== "string") {
      res.status(400).json({ error: "email required" });
      return;
    }
    if (purpose !== "login" && purpose !== "reset" && purpose !== "register") {
      res.status(400).json({ error: "purpose must be 'login', 'reset', or 'register'" });
      return;
    }
    const trimmedEmail = String(email).trim();
    const normalizedEmail = trimmedEmail.toLowerCase();
    const ip = getClientIp(req);

    // Each request sends an email: cap per IP and per address, shared
    // across isolates.
    if (!(await enforceRateLimits(res, [
      { bucket: "otp-request-ip", id: ip, limit: 10, windowSec: RL_WINDOW },
      { bucket: "otp-request-email", id: normalizedEmail, limit: 5, windowSec: RL_WINDOW },
    ]))) {
      logAuthEvent("rate_limited", { ip, route: `otp-request-${purpose}` });
      return;
    }

    // Registration is the one purpose where we deliberately don't have
    // (and shouldn't create) a user row yet. The OTP state lives in a
    // signed regToken returned to the client, which /auth/register
    // verifies at create-account time.
    if (purpose === "register") {
      if (!EMAIL_RE.test(normalizedEmail)) {
        res.status(400).json({ error: "Invalid email format" });
        return;
      }
      const existing = await getUserByEmail(trimmedEmail);
      if (existing) {
        // Tell them clearly so they can switch to sign-in. This leaks
        // existence, but every signup flow on the planet leaks it the
        // same way; no point pretending otherwise.
        res.status(409).json({ error: "An account with this email already exists. Sign in instead." });
        return;
      }
      const code = generateOtp();
      const codeHash = await emailCodeHash("register", normalizedEmail, code);
      const regToken = signRegToken({ email: normalizedEmail, otpHash: codeHash });
      const tpl = registerOtpEmail(normalizedEmail, code);
      await sendEmail({ to: normalizedEmail, subject: tpl.subject, html: tpl.html, text: tpl.text });
      res.json({ ok: true, regToken });
      return;
    }

    // Resend cooldown, keyed on the address itself and applied BEFORE the
    // account lookup, so known and unknown emails hit it identically (the
    // old per-account check only ever 429'd for real accounts, which made
    // it an existence oracle).
    if (!(await enforceRateLimits(res, [
      { bucket: "otp-request-cooldown", id: normalizedEmail, limit: 1, windowSec: Math.ceil(OTP_REQUEST_COOLDOWN_MS / 1000) },
    ], "Please wait a minute before requesting another code."))) {
      return;
    }

    const user = await getUserByEmail(trimmedEmail);
    // Always return ok=true regardless of whether the email matches a
    // real account, so this isn't a user-existence oracle. The code write
    // + email send run after the response (runInBackground), so a real
    // account doesn't answer measurably slower than a missing one.
    if (user) {
      runInBackground(req, (async () => {
        const code = generateOtp();
        const codeHash = await sha256Hex(code);
        await storeOtp(user.userId, codeHash, purpose, Date.now());
        const tpl = purpose === "login" ? loginOtpEmail(normalizedEmail, code) : resetOtpEmail(normalizedEmail, code);
        await sendEmail({ to: normalizedEmail, subject: tpl.subject, html: tpl.html, text: tpl.text });
      })());
    }

    res.json({ ok: true });
  } catch (err) {
    console.error("OTP request error:", err);
    // Surface a 503 specifically when email isn't configured so the FE
    // can show a helpful message instead of a generic 500.
    if (err instanceof Error && err.message.includes("RESEND_API_KEY")) {
      res.status(503).json({ error: "Email service is not configured. Try password sign-in instead." });
      return;
    }
    res.status(500).json({ error: "Internal server error" });
  }
});

router.post("/otp/verify-login", async (req, res) => {
  try {
    const { email, otp } = req.body || {};
    if (!email || !otp) {
      res.status(400).json({ error: "email and otp required" });
      return;
    }
    const user = await verifyOtpCode(req, res, "login");
    if (!user) return;
    // The code arrived at this address, so the address is proven.
    if (user.emailVerified !== true) {
      await markEmailVerified(user.userId);
      user.emailVerified = true;
    }
    // Email-code sign-in stays single-step for TOTP users (the inbox is the
    // second factor, and the desktop client has no 2FA step on this path),
    // but a disabled account is refused like everywhere else.
    completeSignIn(req, res, user, "email-code", { skip2fa: true });
  } catch (err) {
    console.error("OTP verify-login error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

router.post("/otp/verify-reset", async (req, res) => {
  try {
    const { email, otp, newPassword } = req.body || {};
    if (!email || !otp || !newPassword) {
      res.status(400).json({ error: "email, otp, and newPassword required" });
      return;
    }
    if (!PASSWORD_RE.test(newPassword)) {
      res.status(400).json({ error: "Password must be 8+ characters with at least one uppercase letter, one lowercase letter, and one digit" });
      return;
    }
    const user = await verifyOtpCode(req, res, "reset");
    if (!user) return;
    if (user.emailVerified !== true) await markEmailVerified(user.userId);
    // Success: set the new password (the code is already consumed).
    const newHash = await bcrypt.hash(newPassword, 13);
    // Signs out every existing session (someone resetting a password may be
    // locking out whoever got in).
    const tokenVersion = await updatePasswordHash(user.userId, newHash);
    noteTokenVersion(user.userId, tokenVersion);
    res.json({ ok: true });
  } catch (err) {
    console.error("OTP verify-reset error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// ─── TOTP 2FA ────────────────────────────────────────────────────────
// One-time codes from an authenticator app (Google Authenticator,
// Authy, 1Password, Bitwarden). Optional — disabled by default,
// flipped on per-user after they confirm the QR they scanned. Email
// OTP login bypasses this gate intentionally because the email link
// already IS the second factor; only password sign-in goes through
// /auth/2fa/verify-login.

function generateBackupCode(): string {
  // 10 hex chars per code, formatted XXXXX-XXXXX so users can read
  // them back over the phone without confusing 0/O. 5*4 = 20 bits of
  // entropy per code; 10 codes total → 200 bits of total backup
  // material, enough to make brute force impractical inside the
  // 5-attempt /verify-login lockout (which still applies here).
  const bytes = new Uint8Array(5);
  if (typeof crypto !== "undefined" && (crypto as any).getRandomValues) {
    (crypto as any).getRandomValues(bytes);
  } else {
    // Node fallback (Workers always have crypto.getRandomValues).
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    require("crypto").randomFillSync(bytes);
  }
  const hex = Array.from(bytes).map(b => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 5)}-${hex.slice(5, 10)}`.toUpperCase();
}

router.post("/2fa/enroll", authMiddleware, async (req, res) => {
  try {
    const { userId, email } = (req as any).user as JWTPayload;
    // Block re-enrollment for users who are already fully enrolled —
    // they should call /2fa/disable first. Otherwise a casual click
    // on "Enable 2FA" silently rotates the secret + invalidates every
    // existing backup code, surprising in the worst way.
    const user = await getUserById(userId);
    if (!user) { res.status(404).json({ error: "User not found" }); return; }
    if ((user as any).totpEnabled) {
      res.status(409).json({ error: "2FA is already enabled. Disable it first to re-enroll." });
      return;
    }
    const secret = generateSecret({ length: 20 });
    await setTotpCandidate(userId, secret);
    // otpauth URI is what the user's authenticator app reads off the
    // QR. issuer label shows up as "VORP" in the app's account list.
    const otpauthUri = generateURI({ strategy: "totp", issuer: "VORP", label: email, secret });
    res.json({ secret, otpauthUri });
  } catch (err) {
    console.error("2fa/enroll error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// Per-user cap for the signed-in 2FA routes, on top of the shared TOTP
// attempt reservation (reserveTotpAttempt) each of them takes.
const twoFaUserLimit = rateLimitPerUser({ capacity: 10, refillPerSec: 10 / RL_WINDOW, bucket: "2fa-user" });

router.post("/2fa/confirm", authMiddleware, twoFaUserLimit, async (req, res) => {
  try {
    const { userId } = (req as any).user as JWTPayload;
    const { code } = req.body || {};
    if (!code || typeof code !== "string") {
      res.status(400).json({ error: "Code required" });
      return;
    }
    const user = await getUserById(userId);
    if (!user || !(user as any).totpSecret) {
      res.status(400).json({ error: "Start enrollment first" });
      return;
    }
    if ((user as any).totpEnabled) {
      res.status(409).json({ error: "2FA is already enabled" });
      return;
    }
    if (!(await reserveTotpAttempt(userId))) {
      res.status(429).json({ error: "Too many wrong codes. Wait 15 minutes and try again." });
      return;
    }
    const valid = verifySync({ strategy: "totp", token: code.trim(), secret: (user as any).totpSecret, epochTolerance: 1 }).valid;
    if (!valid) {
      res.status(401).json({ error: "Wrong code. Check your authenticator and try again." });
      return;
    }
    await clearTotpAttempts(userId).catch(e => console.warn("[2fa] clear attempts failed:", e));
    // Generate backup codes, store hashes (constant-time compare later).
    const codes = Array.from({ length: 10 }, () => generateBackupCode());
    const hashes = await Promise.all(codes.map(sha256Hex));
    await enableTotp(userId, hashes);
    const token = wantsRotation(req) ? await rotateSession(user) : undefined;
    // Return the plaintext codes ONCE so the user can save them.
    // After this response, only the hashes exist in DynamoDB.
    res.json({ ok: true, backupCodes: codes, ...(token ? { token } : {}) });
  } catch (err) {
    console.error("2fa/confirm error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

router.post("/2fa/disable", authMiddleware, twoFaUserLimit, async (req, res) => {
  try {
    const { userId } = (req as any).user as JWTPayload;
    const { code } = req.body || {};
    if (!code || typeof code !== "string") {
      res.status(400).json({ error: "Code required to disable 2FA" });
      return;
    }
    const user = await getUserById(userId);
    if (!user || !(user as any).totpEnabled || !(user as any).totpSecret) {
      res.status(400).json({ error: "2FA is not enabled" });
      return;
    }
    // Same attempt cap as sign-in: without it a stolen session could just
    // walk the 6-digit space to turn 2FA off.
    if (!(await reserveTotpAttempt(userId))) {
      res.status(429).json({ error: "Too many wrong codes. Wait 15 minutes and try again." });
      return;
    }
    // Accept either a live TOTP code or one of the unused backup codes.
    // Requiring a code (not just the JWT) means a stolen session token
    // alone can't turn 2FA off, which is the whole point of having it.
    const trimmed = code.trim().replace(/[\s-]/g, "");
    const liveOk = verifySync({ strategy: "totp", token: trimmed, secret: (user as any).totpSecret, epochTolerance: 1 }).valid;
    let backupOk = false;
    if (!liveOk) {
      const codeHash = await sha256Hex(`${trimmed.slice(0, 5)}-${trimmed.slice(5, 10)}`.toUpperCase());
      const stored: string[] = (user as any).totpBackupHashes || [];
      backupOk = stored.some(h => constantTimeEqual(h, codeHash));
    }
    if (!liveOk && !backupOk) {
      res.status(401).json({ error: "Wrong code" });
      return;
    }
    await clearTotpAttempts(userId).catch(e => console.warn("[2fa] clear attempts failed:", e));
    await disableTotp(userId);
    const token = wantsRotation(req) ? await rotateSession(user) : undefined;
    res.json({ ok: true, ...(token ? { token } : {}) });
  } catch (err) {
    console.error("2fa/disable error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// Attempt cap for the second factor. A pending token lives 10 minutes and a
// TOTP code is only 6 digits (3 valid at a time with clock tolerance), so
// without a cap a script holding the password could just try them all.
// Each attempt is reserved atomically BEFORE the code is checked, so firing
// requests in parallel doesn't get around it.
const TOTP_MAX_FAILS = 5;
const TOTP_LOCK_MS = 15 * 60 * 1000;

async function reserveTotpAttempt(userId: string): Promise<boolean> {
  const { UpdateCommand } = await import("@aws-sdk/lib-dynamodb");
  const now = Date.now();
  try {
    // Window still open and under the cap → count this attempt.
    await db.send(new UpdateCommand({
      TableName: USERS_TABLE,
      Key: { userId },
      UpdateExpression: "ADD totpFailCount :one",
      ConditionExpression: "totpFailResetAt > :now AND totpFailCount < :max",
      ExpressionAttributeValues: { ":one": 1, ":now": now, ":max": TOTP_MAX_FAILS },
    }));
    return true;
  } catch (e: any) {
    if (e?.name !== "ConditionalCheckFailedException") throw e;
  }
  try {
    // No window yet, or it expired → start a fresh one with this attempt.
    await db.send(new UpdateCommand({
      TableName: USERS_TABLE,
      Key: { userId },
      UpdateExpression: "SET totpFailCount = :one, totpFailResetAt = :reset",
      ConditionExpression: "attribute_not_exists(totpFailResetAt) OR totpFailResetAt <= :now",
      ExpressionAttributeValues: { ":one": 1, ":now": now, ":reset": now + TOTP_LOCK_MS },
    }));
    return true;
  } catch (e: any) {
    if (e?.name !== "ConditionalCheckFailedException") throw e;
  }
  return false; // window open and already at the cap
}

/** Remove one backup code, conditional on it still sitting at that index,
 *  so two parallel sign-ins can't both spend the same code. False if
 *  another request consumed it (or the list changed) first. */
async function consumeBackupCode(userId: string, idx: number, codeHash: string): Promise<boolean> {
  const { UpdateCommand } = await import("@aws-sdk/lib-dynamodb");
  try {
    await db.send(new UpdateCommand({
      TableName: USERS_TABLE,
      Key: { userId },
      UpdateExpression: `REMOVE totpBackupHashes[${idx}]`,
      ConditionExpression: `totpBackupHashes[${idx}] = :h`,
      ExpressionAttributeValues: { ":h": codeHash },
    }));
    return true;
  } catch (e: any) {
    if (e?.name === "ConditionalCheckFailedException") return false;
    throw e;
  }
}

async function clearTotpAttempts(userId: string): Promise<void> {
  const { UpdateCommand } = await import("@aws-sdk/lib-dynamodb");
  await db.send(new UpdateCommand({
    TableName: USERS_TABLE,
    Key: { userId },
    UpdateExpression: "REMOVE totpFailCount, totpFailResetAt",
  }));
}

router.post("/2fa/verify-login", async (req, res) => {
  try {
    const { pendingToken, code } = req.body || {};
    if (!pendingToken || !code) {
      res.status(400).json({ error: "Pending token and code required" });
      return;
    }
    // Per-IP cap on top of the per-account attempt reservation below.
    const ip = getClientIp(req);
    if (!(await enforceRateLimits(res, [
      { bucket: "2fa-verify-ip", id: ip, limit: 20, windowSec: RL_WINDOW },
    ], "Too many attempts. Wait a few minutes and try again."))) {
      logAuthEvent("rate_limited", { ip, route: "2fa-verify" });
      return;
    }
    let payload;
    try {
      payload = verifyPendingTotpToken(pendingToken);
    } catch {
      res.status(401).json({ error: "Sign-in session expired. Sign in again." });
      return;
    }
    if (payload.purpose !== "2fa-pending") {
      res.status(401).json({ error: "Invalid sign-in session" });
      return;
    }
    const user = await getUserById(payload.userId);
    if (!user || !(user as any).totpEnabled || !(user as any).totpSecret) {
      res.status(401).json({ error: "2FA is not active for this account" });
      return;
    }
    if (!(await reserveTotpAttempt(payload.userId))) {
      res.status(429).json({ error: "Too many wrong codes. Wait 15 minutes and sign in again." });
      return;
    }
    const trimmed = String(code).trim().replace(/[\s-]/g, "");
    const liveOk = verifySync({ strategy: "totp", token: trimmed, secret: (user as any).totpSecret, epochTolerance: 1 }).valid;
    let usedBackup = false;
    if (!liveOk) {
      // Backup-code shape: 10 hex chars. Normalize to XXXXX-XXXXX
      // before hashing so users can paste either form.
      const formatted = `${trimmed.slice(0, 5)}-${trimmed.slice(5, 10)}`.toUpperCase();
      const codeHash = await sha256Hex(formatted);
      const stored: string[] = (user as any).totpBackupHashes || [];
      const matchIdx = stored.findIndex(h => constantTimeEqual(h, codeHash));
      if (matchIdx >= 0) usedBackup = await consumeBackupCode(payload.userId, matchIdx, codeHash);
    }
    if (!liveOk && !usedBackup) {
      res.status(401).json({ error: "Wrong code. Try again." });
      return;
    }
    await clearTotpAttempts(payload.userId).catch(e => console.warn("[2fa] clear attempts failed:", e));
    // 2FA just happened; still refuse an account disabled meanwhile.
    completeSignIn(req, res, user, "totp", { skip2fa: true, extra: { usedBackup } });
  } catch (err) {
    console.error("2fa/verify-login error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

router.get("/2fa/status", authMiddleware, async (req, res) => {
  try {
    const { userId } = (req as any).user as JWTPayload;
    const user = await getUserById(userId);
    if (!user) { res.status(404).json({ error: "User not found" }); return; }
    res.json({
      enabled: !!(user as any).totpEnabled,
      backupCodesRemaining: ((user as any).totpBackupHashes || []).length,
    });
  } catch (err) {
    console.error("2fa/status error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// ─── Passkeys (WebAuthn) ─────────────────────────────────────────────
// One-tap sign-in via platform passkeys (Windows Hello, Face ID,
// iCloud Keychain, Bitwarden, 1Password). Replaces the password as
// the primary credential — users can keep the password as backup or
// drop it entirely once a passkey is enrolled.
//
// RP ID = projectvorp.com. Browser WebAuthn requires HTTPS + the
// origin's host to match RP ID, so all ceremonies happen on the
// hosted enrollment page at projectvorp.com/auth/passkey-* — the
// desktop app opens it in the system browser and listens for a
// vorp:// callback URL once the ceremony is done.
//
// Challenge storage is stateless: each generate*Options call signs
// the challenge + intent into a short-lived JWT, the browser holds
// the JWT and submits it back with the response. No per-session DB
// row needed and the worker stays horizontally scalable.

const RP_NAME = "VORP";
const RP_ID = "projectvorp.com";
const RP_ORIGIN = "https://projectvorp.com";
const PASSKEY_CHALLENGE_TTL = "5m";

interface PasskeyChallengePayload {
  purpose: "passkey-register" | "passkey-login";
  challenge: string;
  /** Set for register; undefined for login (we discover userId from
   *  the assertion's userHandle field). */
  userId?: string;
}

function signPasskeyChallenge(payload: PasskeyChallengePayload): string {
  return jwt.sign(payload, getJwtSecret(), {
    expiresIn: PASSKEY_CHALLENGE_TTL,
    algorithm: "HS256",
  });
}

function verifyPasskeyChallenge(token: string): PasskeyChallengePayload {
  return jwt.verify(token, getJwtSecret(), {
    algorithms: ["HS256"],
  }) as PasskeyChallengePayload;
}

router.post("/passkey/register/begin", authMiddleware, async (req, res) => {
  try {
    const { userId, email, username } = (req as any).user as JWTPayload;
    const user = await getUserById(userId);
    if (!user) { res.status(404).json({ error: "User not found" }); return; }
    const existing = ((user as any).passkeys || []) as PasskeyCredential[];
    const options = await generateRegistrationOptions({
      rpName: RP_NAME,
      rpID: RP_ID,
      // userID must be a stable identifier — we use our userId as
      // bytes so login assertions return it as userHandle and we
      // don't need a credential-id lookup scan.
      userID: new TextEncoder().encode(userId),
      userName: email,
      userDisplayName: username,
      // Block re-enrolling the same authenticator twice.
      excludeCredentials: existing.map(c => ({ id: c.credentialId, transports: c.transports as AuthenticatorTransport[] | undefined })),
      authenticatorSelection: {
        // Resident keys = the authenticator stores the credential and
        // can present it without us providing a list. Lets the user
        // sign in by just clicking "Sign in with passkey" — no email
        // entry first.
        residentKey: "preferred",
        userVerification: "preferred",
      },
      attestationType: "none",
    });
    const challengeToken = signPasskeyChallenge({ purpose: "passkey-register", challenge: options.challenge, userId });
    res.json({ options, challengeToken });
  } catch (err) {
    console.error("passkey/register/begin error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

router.post("/passkey/register/finish", authMiddleware, async (req, res) => {
  try {
    const { userId } = (req as any).user as JWTPayload;
    const { response, challengeToken, label } = req.body || {};
    if (!response || !challengeToken) { res.status(400).json({ error: "response and challengeToken required" }); return; }
    let payload: PasskeyChallengePayload;
    try { payload = verifyPasskeyChallenge(challengeToken); }
    catch { res.status(401).json({ error: "Challenge expired. Try again." }); return; }
    if (payload.purpose !== "passkey-register" || payload.userId !== userId) {
      res.status(401).json({ error: "Invalid challenge" }); return;
    }
    const verification = await verifyRegistrationResponse({
      response,
      expectedChallenge: payload.challenge,
      expectedOrigin: RP_ORIGIN,
      expectedRPID: RP_ID,
    });
    if (!verification.verified || !verification.registrationInfo) {
      res.status(401).json({ error: "Could not verify passkey. Try again." });
      return;
    }
    const info = verification.registrationInfo;
    const cred: PasskeyCredential = {
      credentialId: info.credential.id,
      publicKey: Buffer.from(info.credential.publicKey).toString("base64url"),
      signCount: info.credential.counter,
      transports: info.credential.transports,
      label: typeof label === "string" ? label.slice(0, 64) : undefined,
      createdAt: Date.now(),
    };
    await addPasskeyForUser(userId, cred);
    res.json({ ok: true });
  } catch (err) {
    console.error("passkey/register/finish error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

router.post("/passkey/login/begin", async (_req, res) => {
  try {
    // Discoverable credentials: don't send an allowCredentials list —
    // the browser picks from any resident key matching the RP. The
    // user picks their passkey at the OS prompt, we identify them
    // server-side via userHandle in the assertion.
    const options = await generateAuthenticationOptions({
      rpID: RP_ID,
      userVerification: "preferred",
    });
    const challengeToken = signPasskeyChallenge({ purpose: "passkey-login", challenge: options.challenge });
    res.json({ options, challengeToken });
  } catch (err) {
    console.error("passkey/login/begin error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

router.post("/passkey/login/finish", async (req, res) => {
  try {
    const { response, challengeToken } = req.body || {};
    if (!response || !challengeToken) { res.status(400).json({ error: "response and challengeToken required" }); return; }
    let payload: PasskeyChallengePayload;
    try { payload = verifyPasskeyChallenge(challengeToken); }
    catch { res.status(401).json({ error: "Challenge expired. Try again." }); return; }
    if (payload.purpose !== "passkey-login") {
      res.status(401).json({ error: "Invalid challenge" }); return;
    }
    // userHandle is the bytes we passed as userID at registration —
    // our userId. Pull it out so we can fetch the user record + their
    // matching credential.
    const userHandleB64 = response.response?.userHandle;
    if (!userHandleB64) { res.status(401).json({ error: "Passkey did not return a user" }); return; }
    const userId = Buffer.from(userHandleB64, "base64url").toString("utf8");
    const user = await getUserById(userId);
    if (!user) { res.status(401).json({ error: "Account not found" }); return; }
    const passkeys = ((user as any).passkeys || []) as PasskeyCredential[];
    const cred = passkeys.find(c => c.credentialId === response.id);
    if (!cred) { res.status(401).json({ error: "Passkey not recognised" }); return; }
    const verification = await verifyAuthenticationResponse({
      response,
      expectedChallenge: payload.challenge,
      expectedOrigin: RP_ORIGIN,
      expectedRPID: RP_ID,
      credential: {
        id: cred.credentialId,
        publicKey: Buffer.from(cred.publicKey, "base64url"),
        counter: cred.signCount,
        transports: cred.transports as AuthenticatorTransport[] | undefined,
      },
    });
    if (!verification.verified) {
      res.status(401).json({ error: "Could not verify passkey" });
      return;
    }
    // Bump signCount so a cloned authenticator submitting a stale
    // counter trips verification next time.
    const updated = passkeys.map(c => c.credentialId === cred.credentialId
      ? { ...c, signCount: verification.authenticationInfo.newCounter }
      : c);
    await setPasskeysForUser(userId, updated);
    // A passkey is already a strong second factor (device + biometric/PIN),
    // so no TOTP step, but disabled accounts are refused.
    completeSignIn(req, res, user, "passkey", { skip2fa: true });
  } catch (err) {
    console.error("passkey/login/finish error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

router.get("/passkey/status", authMiddleware, async (req, res) => {
  try {
    const { userId } = (req as any).user as JWTPayload;
    const user = await getUserById(userId);
    if (!user) { res.status(404).json({ error: "User not found" }); return; }
    const passkeys = ((user as any).passkeys || []) as PasskeyCredential[];
    res.json({
      count: passkeys.length,
      passkeys: passkeys.map(p => ({ credentialId: p.credentialId, label: p.label, createdAt: p.createdAt })),
    });
  } catch (err) {
    console.error("passkey/status error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

router.post("/passkey/remove", authMiddleware, async (req, res) => {
  try {
    const { userId } = (req as any).user as JWTPayload;
    const { credentialId } = req.body || {};
    if (!credentialId) { res.status(400).json({ error: "credentialId required" }); return; }
    const user = await getUserById(userId);
    if (!user) { res.status(404).json({ error: "User not found" }); return; }
    const passkeys = ((user as any).passkeys || []) as PasskeyCredential[];
    const next = passkeys.filter(c => c.credentialId !== credentialId);
    await setPasskeysForUser(userId, next);
    // A removed passkey may be one someone else holds: sign out every other
    // session, keep this one with a fresh token. (Only when one was actually
    // removed, so a repeat call doesn't churn sessions.)
    const token = next.length < passkeys.length ? await rotateSession(user) : undefined;
    res.json({ ok: true, remaining: next.length, ...(token ? { token } : {}) });
  } catch (err) {
    console.error("passkey/remove error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

export default router;
