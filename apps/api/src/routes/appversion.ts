// Minimum desktop app version. Apps older than this install the latest
// update right away (after any transfer in progress) — used for security
// fixes. Set MIN_APP_VERSION in workers/api/wrangler.toml [vars] (or the
// Cloudflare dashboard) and deploy; leave it at 0.0.0 for "no requirement".
import { Router } from "express";

const router: ReturnType<typeof Router> = Router();

router.get("/", (_req, res) => {
  const raw = String(process.env.MIN_APP_VERSION || "0.0.0").trim();
  const minVersion = /^\d+\.\d+\.\d+$/.test(raw) ? raw : "0.0.0";
  res.json({ minVersion });
});

export default router;
