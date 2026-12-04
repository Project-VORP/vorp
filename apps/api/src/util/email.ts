// Resend wrapper for transactional email (OTP login + password reset).
//
// Why Resend: it's a thin HTTPS API (no SDK needed), works directly
// from Cloudflare Workers, free tier covers our current scale (3000
// emails/month), and the integration is ~10 lines. AWS SES would also
// work but needs sender domain verification through a different DNS
// path; if we ever migrate we just swap the function body.
//
// Configuration:
//   - Set RESEND_API_KEY as a Worker secret (`wrangler secret put
//     RESEND_API_KEY`).
//   - Verify projectvorp.com as a sender domain inside Resend (DNS:
//     SPF + DKIM TXT records on the zone).
//
// Without RESEND_API_KEY set, sendEmail throws clearly so the OTP
// routes can surface a 503 instead of silently swallowing.

export interface SendEmailInput {
  to: string;
  subject: string;
  html: string;
  text?: string;
  from?: string;
  replyTo?: string;
}

const DEFAULT_FROM = "VORP <noreply@projectvorp.com>";

export async function sendEmail(input: SendEmailInput): Promise<void> {
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) {
    throw new Error("RESEND_API_KEY not configured on this worker");
  }
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      from: input.from ?? DEFAULT_FROM,
      to: input.to,
      subject: input.subject,
      html: input.html,
      ...(input.text ? { text: input.text } : {}),
      ...(input.replyTo ? { reply_to: input.replyTo } : {}),
    }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`Resend ${res.status}: ${body || res.statusText}`);
  }
}

// ─── Light-theme templates ────────────────────────────────────────────
// Light card on light page background — matches the original design.
// System font stack with Archivo first so it renders the brand mark
// correctly where we control rendering and falls back cleanly anywhere
// else. The 6-digit code is the entire UX — keep surrounding text
// short and don't include any links besides the contact mailto, which
// looks like an obvious mailto rather than a phishing CTA.

const FONT = `"Archivo","Helvetica Neue",Helvetica,Arial,sans-serif`;
const CONTACT_EMAIL = "office@projectvorp.com";

function wrap(body: string): string {
  return `<!DOCTYPE html><html><body style="font-family:${FONT};background:#f7f7f8;margin:0;padding:32px 16px;color:#0a0a0a">
    <div style="max-width:480px;margin:0 auto;background:#ffffff;border:1px solid #e5e5e7;border-radius:14px;padding:32px 28px">
      <div style="font-family:${FONT};font-size:20px;font-weight:800;letter-spacing:6px;color:#0a0a0a;margin-bottom:24px">VORP</div>
      ${body}
      <div style="margin-top:32px;font-size:12px;line-height:1.6;color:#8a8a90">
        If you didn't request this, you can safely ignore this email.<br/>
        Questions? Email <a href="mailto:${CONTACT_EMAIL}" style="color:#3b82f6;text-decoration:none">${CONTACT_EMAIL}</a>.
      </div>
    </div>
  </body></html>`;
}

export function loginOtpEmail(_email: string, code: string): { subject: string; html: string; text: string } {
  return {
    subject: `Your VORP sign-in code: ${code}`,
    html: wrap(`
      <div style="font-family:${FONT};font-size:15px;line-height:1.5;margin-bottom:16px">Your sign-in code is:</div>
      <div style="font-family:${FONT};font-size:32px;font-weight:800;letter-spacing:8px;color:#0a0a0a;margin:16px 0">${code}</div>
      <div style="font-family:${FONT};font-size:13px;color:#5a5a64">This code expires in 10 minutes.</div>
    `),
    text: `Your VORP sign-in code is: ${code}\nThis code expires in 10 minutes.\nIf you didn't request this, ignore this email.\nQuestions? ${CONTACT_EMAIL}`,
  };
}

export function registerOtpEmail(_email: string, code: string): { subject: string; html: string; text: string } {
  return {
    subject: `Your VORP verification code: ${code}`,
    html: wrap(`
      <div style="font-family:${FONT};font-size:15px;line-height:1.5;margin-bottom:16px">Your email verification code is:</div>
      <div style="font-family:${FONT};font-size:32px;font-weight:800;letter-spacing:8px;color:#0a0a0a;margin:16px 0">${code}</div>
      <div style="font-family:${FONT};font-size:13px;color:#5a5a64">This code expires in 10 minutes. Enter it in VORP to finish creating your account.</div>
    `),
    text: `Your VORP verification code is: ${code}\nThis code expires in 10 minutes.\nIf you didn't request this, ignore this email.\nQuestions? ${CONTACT_EMAIL}`,
  };
}

export function welcomeEmail(): { subject: string; html: string; text: string } {
  return {
    subject: "Thanks for grabbing VORP",
    html: wrap(`
      <div style="font-family:${FONT};font-size:15px;line-height:1.6;margin-bottom:14px">Thanks for downloading VORP. Files fly straight from your computer to your friends'. Any size, no waiting. And your AI gets to come along.</div>
      <div style="font-family:${FONT};font-size:14px;line-height:1.6;color:#3a3a42;margin-bottom:14px">Make your account inside the app, add your first friend, and send them something big.</div>
      <div style="font-family:${FONT};font-size:14px;line-height:1.6;color:#3a3a42">Follow what we're building: <b>@projectvorp</b> on all socials.</div>
    `),
    text: `Thanks for downloading VORP. Files fly straight from your computer to your friends'. Any size, no waiting. And your AI gets to come along.\nMake your account inside the app, add your first friend, and send them something big.\nFollow what we're building: @projectvorp on all socials.\nQuestions? ${CONTACT_EMAIL}`,
  };
}

export function contactOtpEmail(_email: string, code: string): { subject: string; html: string; text: string } {
  return {
    subject: `Your VORP verification code: ${code}`,
    html: wrap(`
      <div style="font-family:${FONT};font-size:15px;line-height:1.5;margin-bottom:16px">Your verification code is:</div>
      <div style="font-family:${FONT};font-size:32px;font-weight:800;letter-spacing:8px;color:#0a0a0a;margin:16px 0">${code}</div>
      <div style="font-family:${FONT};font-size:13px;color:#5a5a64">This code expires in 10 minutes. Enter it on the contact page to send us your message.</div>
    `),
    text: `Your VORP verification code is: ${code}\nThis code expires in 10 minutes.\nIf you didn't request this, ignore this email.\nQuestions? ${CONTACT_EMAIL}`,
  };
}

const escapeHtml = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** The verified contact-form message, forwarded to the team inbox.
 *  User-provided fields are escaped here for the HTML part; the subject
 *  header and text part carry them raw. */
export function contactMessageEmail(fields: {
  name: string;
  email: string;
  subject: string;
  message: string;
}): { subject: string; html: string; text: string } {
  const name = escapeHtml(fields.name);
  const email = escapeHtml(fields.email);
  const subject = escapeHtml(fields.subject);
  const message = escapeHtml(fields.message);
  return {
    subject: `[contact] ${fields.subject} — ${fields.name}`,
    html: wrap(`
      <div style="font-family:${FONT};font-size:13px;color:#5a5a64;margin-bottom:4px">From</div>
      <div style="font-family:${FONT};font-size:15px;margin-bottom:16px">${name} &lt;${email}&gt;</div>
      <div style="font-family:${FONT};font-size:13px;color:#5a5a64;margin-bottom:4px">Subject</div>
      <div style="font-family:${FONT};font-size:15px;margin-bottom:16px">${subject}</div>
      <div style="font-family:${FONT};font-size:13px;color:#5a5a64;margin-bottom:4px">Message</div>
      <div style="font-family:${FONT};font-size:15px;line-height:1.6;white-space:pre-wrap">${message}</div>
    `),
    text: `From: ${fields.name} <${fields.email}>\nSubject: ${fields.subject}\n\n${fields.message}`,
  };
}

export function resetOtpEmail(_email: string, code: string): { subject: string; html: string; text: string } {
  return {
    subject: `Your VORP password reset code: ${code}`,
    html: wrap(`
      <div style="font-family:${FONT};font-size:15px;line-height:1.5;margin-bottom:16px">Your password reset code is:</div>
      <div style="font-family:${FONT};font-size:32px;font-weight:800;letter-spacing:8px;color:#0a0a0a;margin:16px 0">${code}</div>
      <div style="font-family:${FONT};font-size:13px;color:#5a5a64">This code expires in 10 minutes. Enter it in VORP to set a new password.</div>
    `),
    text: `Your VORP password reset code is: ${code}\nThis code expires in 10 minutes.\nIf you didn't request this, ignore this email.\nQuestions? ${CONTACT_EMAIL}`,
  };
}
