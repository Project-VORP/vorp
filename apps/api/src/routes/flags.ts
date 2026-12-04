import { Router } from "express";

/**
 * Server-side feature flags. Backed by env vars so flipping a flag
 * just requires updating Netlify env vars + redeploy (or deploy the
 * flag value live via DynamoDB later).
 *
 * Read by the desktop client at boot to dark-launch features without
 * shipping a new build for every toggle.
 */
const router = Router();

function flagBool(name: string, fallback: boolean): boolean {
  const v = process.env[name];
  if (v === undefined) return fallback;
  return v === "1" || v.toLowerCase() === "true";
}

router.get("/", (_req, res) => {
  res.json({
    relayFirstWebrtc:    flagBool("FLAG_RELAY_FIRST_WEBRTC",   true),
    backgroundUploads:   flagBool("FLAG_BACKGROUND_UPLOADS",   true),
    avatarReactions:     flagBool("FLAG_AVATAR_REACTIONS",     true),
  });
});

export default router;
