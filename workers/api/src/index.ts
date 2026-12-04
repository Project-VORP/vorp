/**
 * VORP API on Cloudflare Workers (Hono).
 *
 * Replaces the Netlify Function wrapper (netlify/functions/api.mts). Same
 * route logic — the 19 Express routers under apps/api/src/routes are reused
 * verbatim; `express` is aliased to ./express-shim (see wrangler.toml [alias]),
 * which adapts Express's Router/req/res onto Hono. db.ts/auth.ts read config
 * via process.env, which Workers' nodejs_compat populates from wrangler vars +
 * secrets.
 *
 * Cutover: point projectvorp.com/api/* at this Worker (route in wrangler.toml),
 * set the secrets (see README.md), then the desktop app and site keep calling
 * the same URLs — no client change.
 */

// Cloudflare Workers don't expose the DOM globals the AWS SDK reaches
// for when deserializing S3 XML responses (CreateMultipartUpload,
// CompleteMultipartUpload, error envelopes). Without these polyfills
// every multipart upload — i.e. every file over 8 MB — fails first
// with `ReferenceError: DOMParser is not defined`, then once that's
// patched, with `ReferenceError: Node is not defined` (the SDK does
// instanceof / nodeType checks against the Node interface).
//
// @xmldom/xmldom is pure JS, fully DOM-API-compatible, and ~50 KB on
// the wire. Install MUST happen before any AWS SDK code runs (the
// dynamic imports inside queue.ts are routed lazily, but the global
// assignment here happens at module-eval time, well before any
// request handler).
import {
  DOMParser as XmldomDOMParser,
  XMLSerializer as XmldomXMLSerializer,
} from "@xmldom/xmldom";
{
  const g = globalThis as any;
  if (typeof g.DOMParser === "undefined") g.DOMParser = XmldomDOMParser;
  if (typeof g.XMLSerializer === "undefined") g.XMLSerializer = XmldomXMLSerializer;
  // The AWS SDK's XML deserializer references Node.ELEMENT_NODE / TEXT_NODE
  // etc. as numeric constants on the global Node interface. xmldom doesn't
  // export the Node class itself, so just expose a constants-only stand-in
  // — that's all the SDK ever reads from `Node` in this code path. Values
  // are the canonical DOM Level 2 ones (https://dom.spec.whatwg.org/#node).
  if (typeof g.Node === "undefined") {
    g.Node = {
      ELEMENT_NODE:                1,
      ATTRIBUTE_NODE:              2,
      TEXT_NODE:                   3,
      CDATA_SECTION_NODE:          4,
      ENTITY_REFERENCE_NODE:       5,
      ENTITY_NODE:                 6,
      PROCESSING_INSTRUCTION_NODE: 7,
      COMMENT_NODE:                8,
      DOCUMENT_NODE:               9,
      DOCUMENT_TYPE_NODE:          10,
      DOCUMENT_FRAGMENT_NODE:      11,
      NOTATION_NODE:               12,
    };
  }
}

import { Hono } from "hono";
import { cors } from "hono/cors";

import { mountRouter, Router } from "./express-shim.js";

// Route modules — reused unchanged from the Express API. `express` resolves to
// the shim at build time, so these import the shim's Router.
import accountsRouter from "../../../apps/api/src/routes/accounts.js";
import friendsRouter from "../../../apps/api/src/routes/friends.js";
import transfersRouter from "../../../apps/api/src/routes/transfers.js";
import queueRouter from "../../../apps/api/src/routes/queue.js";
import storageRouter from "../../../apps/api/src/routes/storage.js";
import waitlistRouter from "../../../apps/api/src/routes/waitlist.js";
import presenceRouter from "../../../apps/api/src/routes/presence.js";
import turnRouter from "../../../apps/api/src/routes/turn.js";
import feedbackRouter from "../../../apps/api/src/routes/feedback.js";
import earlyAccessRouter from "../../../apps/api/src/routes/earlyaccess.js";
import contactRouter from "../../../apps/api/src/routes/contact.js";
import flagsRouter from "../../../apps/api/src/routes/flags.js";
import healthRouter from "../../../apps/api/src/routes/health.js";
import adminRouter from "../../../apps/api/src/routes/admin.js";
import prewarmRouter from "../../../apps/api/src/routes/prewarm.js";
import appVersionRouter from "../../../apps/api/src/routes/appversion.js";
import workspacesRouter, { cleanupWorkspaces } from "../../../apps/api/src/routes/workspaces.js";
import { cleanupAbandonedQueueUploads } from "../../../apps/api/src/util/queueCleanup.js";

const app = new Hono();

// ─── CORS ────────────────────────────────────────────────────────────────────
const ALLOWED_ORIGINS = [
  "https://projectvorp.com",
  "https://vorpit.com",
  "https://www.vorpit.com",
  "tauri://localhost",
  "https://tauri.localhost",
  "http://tauri.localhost",
];
app.use("*", cors({
  // Unknown origins get NO Access-Control-Allow-Origin header (hono skips
  // the header when this returns null), instead of echoing a fixed allowed
  // origin. The old Netlify origins are gone (no web deploy anymore).
  origin: (origin) => (origin && ALLOWED_ORIGINS.includes(origin) ? origin : null),
  allowMethods: ["GET", "POST", "PUT", "DELETE", "PATCH", "OPTIONS"],
  allowHeaders: ["Content-Type", "Authorization", "X-Request-Id", "Idempotency-Key"],
  credentials: true,
}));

// ─── Mount every router at both /api/* and /* (matches Netlify) ──────────────
// Retired features are deliberately NOT mounted: groups, share/download
// links, upload links and the old HTTP signaling rooms (/signal/room). The
// product is P2P to friends + the offline queue, the VORP folder and
// workspaces. Their route files are kept only as history; nothing imports
// them. Unknown paths 404.
const mounts: Array<[Router, string]> = [
  [accountsRouter as unknown as Router, "auth"],
  [friendsRouter as unknown as Router, "friends"],
  [transfersRouter as unknown as Router, "transfers"],
  [queueRouter as unknown as Router, "queue"],
  [storageRouter as unknown as Router, "storage"],
  [waitlistRouter as unknown as Router, "waitlist"],
  [presenceRouter as unknown as Router, "presence"],
  [accountsRouter as unknown as Router, "users"],
  [turnRouter as unknown as Router, "turn"],
  [feedbackRouter as unknown as Router, "feedback"],
  [earlyAccessRouter as unknown as Router, "earlyaccess"],
  [contactRouter as unknown as Router, "contact"],
  [flagsRouter as unknown as Router, "flags"],
  [healthRouter as unknown as Router, "health"],
  [prewarmRouter as unknown as Router, "prewarm"],
  [appVersionRouter as unknown as Router, "app-version"],
  [workspacesRouter as unknown as Router, "workspaces"],
];

for (const [router, name] of mounts) {
  mountRouter(app, router, `/api/${name}`);
  mountRouter(app, router, `/${name}`);
}

// Hidden owner console at projectvorp.com/admin/<ADMIN_SECRET> (not under /api).
mountRouter(app, adminRouter as unknown as Router, "/admin");

// ─── Direct installer download (landing "Download" buttons) ──────────────────
// Visitors get the installer itself, never the GitHub releases page. The
// updater's latest.json is the source of truth for the newest asset URL;
// raw.githubusercontent caches it ~5 min, the same lag the fleet updater
// already tolerates. Falls back to the releases page if the manifest is
// unreachable or malformed.
const LATEST_JSON_URL =
  "https://raw.githubusercontent.com/Project-VORP/vorp-releases/main/latest.json";
const RELEASES_PAGE = "https://github.com/Project-VORP/vorp-releases/releases/latest";

async function downloadRedirect(): Promise<Response> {
  try {
    const res = await fetch(LATEST_JSON_URL, {
      cf: { cacheTtl: 300, cacheEverything: true },
    } as any);
    const manifest = (await res.json()) as {
      platforms?: { "windows-x86_64"?: { url?: string } };
    };
    const url = manifest?.platforms?.["windows-x86_64"]?.url;
    if (typeof url === "string" && url.startsWith("https://github.com/Project-VORP/")) {
      return Response.redirect(url, 302);
    }
  } catch {
    // fall through to the releases page
  }
  return Response.redirect(RELEASES_PAGE, 302);
}
app.get("/api/download", () => downloadRedirect());
app.get("/download", () => downloadRedirect());

app.get("/", (c) => c.json({ ok: true, service: "vorp-api", runtime: "cloudflare-workers" }));

// Hourly cleanup: finishes deleting workspaces marked deleted and removes AI
// file copies no workspace uses any more, and clears abandoned offline-queue
// uploads (all bounded per run). The cron is in
// wrangler.toml [triggers]. process.env is filled by nodejs_compat for
// scheduled runs too.
export default {
  fetch: app.fetch,
  async scheduled(_event: unknown, _env: unknown, ctx: { waitUntil(p: Promise<unknown>): void }) {
    ctx.waitUntil(cleanupWorkspaces().catch((e: unknown) => console.error("[cron] workspace cleanup failed:", e)));
    // Offline-queue uploads that never reached /complete (no S3 lifecycle
    // rule on the bucket): abort >3-day-old multipart uploads, drop stuck rows.
    ctx.waitUntil(cleanupAbandonedQueueUploads().catch((e: unknown) => console.error("[cron] queue upload cleanup failed:", e)));
  },
};
