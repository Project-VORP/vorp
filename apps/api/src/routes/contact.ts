import { Router } from "express";
import { signContactToken, verifyContactToken, getClientIp } from "../auth.js";
import { sendEmail, contactOtpEmail, contactMessageEmail } from "../util/email.js";
import { enforceRateLimits, hitRateLimit } from "../middleware/rateLimit.js";

// OTP-gated contact form. The old landing /contact posted straight to a
// Netlify form with only a honeypot, which bots walked right through —
// that was the junk-lead leak. Now a message is only accepted after the
// sender proves they can read mail at the address they claim: request a
// 6-digit code, we email it and hand back a signed 10-min token binding
// email + code hash (stateless, same pattern as register OTP), then the
// message submit must present token + code together.

const TEAM_INBOX = process.env.CONTACT_INBOX || "office@projectvorp.com";

const router = Router();

/* Shared (DynamoDB) limits — the old per-isolate Maps reset on almost
   every Workers request, so /request-otp was effectively an open relay for
   OTP emails to any address and the 6-digit code was brute-forceable. */

/* A verified token+code pair must not be replayable into N messages: the
   first successful use claims the token (1 hit per 15 min window, longer
   than the token's 10-min life). */
async function consumeToken(token: string): Promise<boolean> {
  return (await hitRateLimit("contact-token-used", token, 1, 900)).ok;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const trim = (v: unknown, cap: number) => String(v || "").trim().slice(0, cap);

function clientIp(req: any): string {
  return getClientIp(req);
}

/* Mirrors the register-OTP helpers in accounts.ts (kept file-local
   there; route files in this codebase stay self-contained). */
function generateOtp(): string {
  const limit = Math.floor(0xffffffff / 1_000_000) * 1_000_000;
  const buf = new Uint32Array(1);
  while (true) {
    crypto.getRandomValues(buf);
    if (buf[0] < limit) return String(buf[0] % 1_000_000).padStart(6, "0");
  }
}

async function sha256Hex(s: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, "0")).join("");
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

router.post("/request-otp", async (req, res) => {
  try {
    const email = trim(req.body?.email, 240).toLowerCase();
    if (!EMAIL_RE.test(email)) {
      res.status(400).json({ error: "A valid email is required." });
      return;
    }
    if (!(await enforceRateLimits(res, [
      { bucket: "contact-otp-ip-10m", id: clientIp(req as any), limit: 5, windowSec: 600 },
      { bucket: "contact-otp-email-1h", id: email, limit: 3, windowSec: 3600 },
    ], "Slow down — too many requests. Please try again later."))) return;
    const code = generateOtp();
    const token = signContactToken({ email, otpHash: await sha256Hex(code) });
    const tpl = contactOtpEmail(email, code);
    await sendEmail({ to: email, subject: tpl.subject, html: tpl.html, text: tpl.text });
    res.json({ ok: true, token });
  } catch (err) {
    console.error("[contact] otp request failed:", err);
    if (err instanceof Error && err.message.includes("RESEND_API_KEY")) {
      res.status(503).json({ error: "Email service is not configured. Please email us directly." });
      return;
    }
    res.status(500).json({ error: "Couldn't send the code. Please try again." });
  }
});

router.post("/", async (req, res) => {
  try {
    if (!(await enforceRateLimits(res, [
      { bucket: "contact-send-ip-10m", id: clientIp(req as any), limit: 10, windowSec: 600 },
      // Caps guesses per issued code (a token lives 10 min).
      { bucket: "contact-send-token", id: trim(req.body?.token, 2000) || null, limit: 5, windowSec: 900 },
    ], "Slow down — too many attempts. Request a new code in a few minutes."))) return;
    const b = req.body || {};
    const name = trim(b.name, 200);
    const email = trim(b.email, 240).toLowerCase();
    const subject = trim(b.subject, 200);
    const message = trim(b.message, 5000);
    const otp = trim(b.otp, 10);
    const token = trim(b.token, 2000);

    if (!name || !EMAIL_RE.test(email) || !message || !otp || !token) {
      res.status(400).json({ error: "All fields and the verification code are required." });
      return;
    }

    let payload;
    try {
      payload = verifyContactToken(token);
    } catch {
      res.status(401).json({ error: "Verification code expired. Request a new one." });
      return;
    }
    if (payload.email !== email) {
      res.status(401).json({ error: "Invalid verification code." });
      return;
    }
    if (!constantTimeEqual(await sha256Hex(otp), payload.otpHash)) {
      res.status(401).json({ error: "Wrong code. Try again." });
      return;
    }
    if (!(await consumeToken(token))) {
      res.status(409).json({ error: "This code was already used. Request a new one." });
      return;
    }

    const tpl = contactMessageEmail({ name, email, subject: subject || "general", message });
    await sendEmail({ to: TEAM_INBOX, subject: tpl.subject, html: tpl.html, text: tpl.text, replyTo: email });

    res.status(201).json({ ok: true });
  } catch (err) {
    console.error("[contact] send failed:", err);
    res.status(500).json({ error: "Failed to send your message. Please try again." });
  }
});

export default router;
