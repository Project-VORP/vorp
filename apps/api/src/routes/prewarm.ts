/**
 * Predictive pre-staging API (Phase 3 — "the AI").
 *
 * Two endpoints, both sender-scoped via JWT:
 *
 *   POST /api/prewarm/presign
 *     Sender hashed a file and wants to upload its ciphertext to S3
 *     speculatively. Server returns a sender-namespaced PUT URL.
 *     Body:  { size, sha256 }
 *     Out:   { uploadUrl, s3Key }   // s3Key = prewarm/<userId>/<sha256>
 *
 *   POST /api/prewarm/release
 *     User actually clicked Send and the local prestage cache had a
 *     hit. Server creates a regular queue row pointing at the
 *     already-uploaded ciphertext, with the AES-GCM key + nonce stored
 *     alongside so the recipient can decrypt on download. From the
 *     recipient's POV this is indistinguishable from a normal queue
 *     receive, except it lands instantly because nothing is uploading.
 *     Body:  { recipientId, s3Key, encKey, nonce, fileName, fileSize,
 *              mimeType, sha256 }
 *     Out:   { queueId }
 *
 * The S3 bucket has a lifecycle rule on the `prewarm/*` prefix that
 * deletes objects 24 hours after creation. The client mirrors that TTL
 * in its local cache so a stale hit never produces a 404 at release.
 */

import { Router } from "express";
import { makeS3Client } from "../s3client.js";
import { v4 as uuid } from "uuid";
import { PutObjectCommand, HeadObjectCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { authMiddleware, type JWTPayload } from "../auth.js";
import { db, getUserById } from "../db.js";
import { PutCommand } from "@aws-sdk/lib-dynamodb";
import { relationship } from "../util/friendship.js";
import { cleanFileName, BAD_FILE_NAME_ERROR } from "../util/fileName.js";
import { errorMessage } from "../util/errors.js";
import { getUserSummaries } from "../util/users.js";
import { RELAY_MAX_BYTES, RELAY_LIMIT_LABEL } from "../limits.js";
import { rateLimitPerUser } from "../middleware/rateLimit.js";

const router: ReturnType<typeof Router> = Router();
router.use(authMiddleware);

const QUEUE_TABLE = process.env.QUEUE_TABLE || "vorp-file-queue";
const BUCKET = process.env.QUEUE_BUCKET || "vorp-file-queue";
const PRESTAGE_MAX_BYTES = 250 * 1024 * 1024; // mirrors the Rust cap

// AES-GCM auth tag is 16 bytes; S3 signs Content-Length strictly on presigned PUTs,
// so the presigned length must match the exact ciphertext size (plaintext + 16).
const CIPHERTEXT_OVERHEAD = 16;

const s3 = makeS3Client();

// sha256 (blake3, hex) is what the client sends; we only need that it's
// hex and not absurdly long. Length sanity-check, no crypto check.
function isHexLike(s: unknown): s is string {
  return typeof s === "string" && /^[0-9a-fA-F]{16,128}$/.test(s);
}

router.post("/presign", rateLimitPerUser({ capacity: 60, refillPerSec: 0.4, bucket: "prewarm-presign" }), async (req, res) => {
  try {
    const { userId } = (req as any).user as JWTPayload;
    const { size, sha256 } = req.body || {};
    const sizeNum = Number(size);

    if (!Number.isFinite(sizeNum) || sizeNum <= 0) {
      res.status(400).json({ error: "size must be a positive number" });
      return;
    }
    if (sizeNum > PRESTAGE_MAX_BYTES) {
      res.status(413).json({ error: `prestage cap is ${PRESTAGE_MAX_BYTES} bytes` });
      return;
    }
    if (!isHexLike(sha256)) {
      res.status(400).json({ error: "sha256 must be a hex string" });
      return;
    }

    // Sender-namespaced. Means another sender can't write into this
    // user's prefix (server validates again at release time), and
    // cleanup on user-delete is one prefix sweep.
    const s3Key = `prewarm/${userId}/${sha256}`;

    const uploadUrl = await getSignedUrl(
      s3,
      new PutObjectCommand({
        Bucket: BUCKET,
        Key: s3Key,
        ContentType: "application/octet-stream",
        ContentLength: sizeNum + CIPHERTEXT_OVERHEAD,
      }),
      { expiresIn: 600 }, // 10 min — generous for slow uploads, short enough that a leaked URL ages out fast
    );

    res.json({ uploadUrl, s3Key });
  } catch (err) {
    console.error("Prewarm presign error:", err);
    res.status(500).json({ error: errorMessage(err) });
  }
});

router.post("/release", rateLimitPerUser({ capacity: 60, refillPerSec: 0.4, bucket: "prewarm-release" }), async (req, res) => {
  try {
    const { userId } = (req as any).user as JWTPayload;
    const {
      recipientId, s3Key, encKey, nonce,
      fileName, fileSize, mimeType, sha256,
    } = req.body || {};

    if (!recipientId || !s3Key || !encKey || !nonce || !fileName || !fileSize) {
      res.status(400).json({
        error: "recipientId, s3Key, encKey, nonce, fileName, fileSize required",
      });
      return;
    }

    // Bind the released s3Key to the sender's prestage namespace. A
    // sender-issued release can ONLY release something the sender
    // pre-staged.
    // Exactly prewarm/<userId>/<hash>, the shape /presign hands out.
    const expectedPrefix = `prewarm/${userId}/`;
    if (typeof s3Key !== "string" || !s3Key.startsWith(expectedPrefix)
        || !isHexLike(s3Key.slice(expectedPrefix.length))) {
      res.status(403).json({ error: "s3Key is not in this sender's prestage namespace" });
      return;
    }
    if (typeof recipientId !== "string" || typeof encKey !== "string" || typeof nonce !== "string"
        || encKey.length > 200 || nonce.length > 200
        || !Number.isFinite(Number(fileSize)) || Number(fileSize) <= 0) {
      res.status(400).json({ error: "That file name or size doesn't look right." });
      return;
    }
    const cleanName = cleanFileName(fileName);
    if (!cleanName) { res.status(400).json({ error: BAD_FILE_NAME_ERROR }); return; }

    // Same rules as /queue/send: never to yourself (that skipped the friend
    // check), and since this lands a file in the recipient's inbox
    // (auto-downloaded), only accepted friends, never across a block.
    if (recipientId === userId) {
      res.status(400).json({ error: "You can't send a file to yourself." });
      return;
    }
    {
      const rel = await relationship(userId, recipientId);
      if (!rel.friends || rel.blocked) {
        res.status(403).json({ error: "You can only send files to friends who've accepted your request." });
        return;
      }
    }
    const recipient = (await getUserSummaries([recipientId], ["username"])).get(recipientId);
    if (!recipient) { res.status(404).json({ error: "Recipient not found" }); return; }

    // The ciphertext must actually be there, within the prestage cap
    // (presign bound its length, this catches a missing/expired object
    // before the recipient is told about it).
    try {
      const head = await s3.send(new HeadObjectCommand({ Bucket: BUCKET, Key: s3Key }));
      if (Number(head.ContentLength) > PRESTAGE_MAX_BYTES + CIPHERTEXT_OVERHEAD) {
        res.status(413).json({ error: "The pre-sent file is bigger than allowed." });
        return;
      }
    } catch (e: any) {
      if (e?.name === "NotFound" || e?.name === "NoSuchKey" || e?.$metadata?.httpStatusCode === 404) {
        res.status(409).json({ error: "The pre-sent copy has expired. Sending normally instead." });
        return;
      }
      console.error("[prewarm] head failed:", e);
    }

    const sender = await getUserById(userId);
    if (!sender) { res.status(404).json({ error: "User not found" }); return; }

    // Same relay cap as queue.ts. Prestage is "fancier queue", same gate.
    if (Number(fileSize) > RELAY_MAX_BYTES) {
      res.status(403).json({ error: `File too large for relay transfer (${RELAY_LIMIT_LABEL} limit).` });
      return;
    }

    const queueId = uuid();
    const dbItem: Record<string, any> = {
      recipientId,
      recipientUsername: recipient.username || null,
      queueId,
      senderId: userId,
      senderUsername: sender.username,
      fileName: cleanName,
      fileSize: Math.floor(Number(fileSize)),
      mimeType: typeof mimeType === "string" && mimeType ? mimeType.slice(0, 200) : "application/octet-stream",
      s3Key,
      // Already uploaded — straight to pending so the recipient's poll
      // picks it up without waiting for a /complete handshake.
      status: "pending",
      createdAt: new Date().toISOString(),
      ttl: Math.floor(Date.now() / 1000) + 3 * 24 * 60 * 60,
      // Encryption envelope. Presence of `enc` is what tells the
      // recipient to decrypt instead of writing the raw download to disk.
      enc: {
        algo: "AES-256-GCM",
        key: encKey,
        nonce,
        ...(isHexLike(sha256) ? { sha256 } : {}),
      },
      // Tag so the queue list/analytics can distinguish prestage hits
      // from cold queue uploads (useful for measuring predictor recall).
      source: "prestage",
    };

    await db.send(new PutCommand({ TableName: QUEUE_TABLE, Item: dbItem }));
    res.json({ queueId });
  } catch (err) {
    console.error("Prewarm release error:", err);
    res.status(500).json({ error: errorMessage(err) });
  }
});

export default router;
