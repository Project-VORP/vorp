import { Router } from "express";
import { authMiddleware } from "../auth.js";

const router = Router();
router.use(authMiddleware);

const CF_TURN_KEY_ID  = process.env.CF_TURN_KEY_ID  || "";
const CF_TURN_API_KEY = process.env.CF_TURN_API_KEY || "";

// Free public TURN fallback. Used when Cloudflare TURN is unreachable so
// transfers still work for users behind symmetric NAT. Slower / rate-
// limited compared to Cloudflare, but a meaningful safety net.
const PUBLIC_TURN_FALLBACK = [
  { urls: "turn:openrelay.metered.ca:80",                 username: "openrelayproject", credential: "openrelayproject" },
  { urls: "turn:openrelay.metered.ca:443",                username: "openrelayproject", credential: "openrelayproject" },
  { urls: "turn:openrelay.metered.ca:443?transport=tcp",  username: "openrelayproject", credential: "openrelayproject" },
];

// In-memory cache of the last successful Cloudflare response. Means a
// transient 502/timeout from CF doesn't immediately starve clients of
// TURN credentials — we keep serving the previous lease until it
// genuinely expires. Cleared on next successful refresh.
let cachedIceServers: RTCIceServer[] | null = null;
let cachedAt = 0;
// Credentials are minted for CRED_TTL_S (was 24 h: a leaked credential was a
// free relay for a day). The isolate reuses one mint for up to CACHE_TTL_MS
// and the desktop client caches for up to 1 h (and is moving to refresh
// before each connection), so anything served still has >= ~2 h of life.
const CRED_TTL_S = 4 * 60 * 60; // 4 hours
const CACHE_TTL_MS = 60 * 60 * 1000; // 1 hour

router.get("/credentials", async (_req, res) => {
  // Cloudflare keys not configured at all — return public fallback so
  // dev/staging still gets working ICE.
  if (!CF_TURN_KEY_ID || !CF_TURN_API_KEY) {
    res.json({ iceServers: PUBLIC_TURN_FALLBACK, source: "public-fallback" });
    return;
  }

  // Serve cached Cloudflare creds while they're still fresh.
  if (cachedIceServers && Date.now() - cachedAt < CACHE_TTL_MS) {
    res.json({ iceServers: cachedIceServers, source: "cache" });
    return;
  }

  try {
    const r = await fetch(
      `https://rtc.live.cloudflare.com/v1/turn/keys/${CF_TURN_KEY_ID}/credentials/generate`,
      {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${CF_TURN_API_KEY}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ ttl: CRED_TTL_S }),
      }
    );
    if (!r.ok) {
      const text = await r.text();
      console.error("[turn] Cloudflare returned", r.status, text);
      // Cloudflare errored — serve cached if we have any, else public fallback.
      if (cachedIceServers) {
        res.json({ iceServers: cachedIceServers, source: "cache-after-cf-error", cfStatus: r.status });
        return;
      }
      res.json({ iceServers: PUBLIC_TURN_FALLBACK, source: "public-fallback-after-cf-error", cfStatus: r.status });
      return;
    }
    const data = await r.json() as any;
    // Cloudflare returns { iceServers: { urls, username, credential } } (single object, not array)
    const servers = data.iceServers;
    const iceServers = servers ? (Array.isArray(servers) ? servers : [servers]) : [];
    if (iceServers.length > 0) {
      cachedIceServers = iceServers;
      cachedAt = Date.now();
    }
    res.json({ iceServers, source: "cloudflare" });
  } catch (err: any) {
    console.error("[turn] fetch threw:", err);
    // Network error reaching Cloudflare — serve cached or public fallback.
    if (cachedIceServers) {
      res.json({ iceServers: cachedIceServers, source: "cache-after-fetch-error" });
      return;
    }
    res.json({ iceServers: PUBLIC_TURN_FALLBACK, source: "public-fallback-after-fetch-error" });
  }
});

export default router;
