import { Router } from "express";
import { makeS3Client } from "../s3client.js";
import { v4 as uuid } from "uuid";
import {
  S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand, HeadObjectCommand,
  CreateMultipartUploadCommand, UploadPartCommand, CompleteMultipartUploadCommand, AbortMultipartUploadCommand,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { authMiddleware, type JWTPayload } from "../auth.js";
import { db, getUserById, recordTransfer } from "../db.js";
import { PutCommand, QueryCommand, DeleteCommand, ScanCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { RELAY_MAX_BYTES, RELAY_LIMIT_LABEL, STORAGE_LIMIT_BYTES, STORAGE_RETENTION_DAYS } from "../limits.js";
import { relationship } from "../util/friendship.js";
import { attachmentDisposition, copySource } from "../util/s3keys.js";
import { cleanFileName, BAD_FILE_NAME_ERROR } from "../util/fileName.js";
import { errorMessage } from "../util/errors.js";
import { ensureGsi } from "../util/ensureIndex.js";
import { getUserSummaries } from "../util/users.js";
import { rateLimitPerUser } from "../middleware/rateLimit.js";
import { ACCEPT_URL_EXPIRY_SEC } from "../util/queueCleanup.js";
import { withStorageQuota } from "../util/storageQuota.js";

const router: ReturnType<typeof Router> = Router();
router.use(authMiddleware);

const QUEUE_TABLE = process.env.QUEUE_TABLE || "vorp-file-queue";
const BUCKET = process.env.QUEUE_BUCKET || "vorp-file-queue";

const s3 = makeS3Client();

const MIN_PART_SIZE = 8 * 1024 * 1024; // 8 MB per part (≥ S3 minimum of 5 MB)
const MAX_PARTS     = 10_000;
/** AES-GCM tag added to each encrypted part (stream-mode queue sends). */
const GCM_TAG_BYTES = 16;
/** Multipart part URLs: a 25 GB relay send at ~5 MB/s takes ~1.5 h, slower
 *  links far longer, so 1 h (the old value) expired mid-upload. 12 h covers
 *  a full-size send on a slow uplink; clients that need longer fetch fresh
 *  URLs from POST /send/:id/part-urls. (SigV4 presigned URLs max out at 7 d.) */
const PART_URL_EXPIRY_SEC = 12 * 60 * 60;
/** How many part URLs a lazy client gets up front / per refill call. */
const INITIAL_LAZY_PARTS = 32;
const MAX_PART_URLS_PER_CALL = 500;

// Scales part size with file size so we never hit S3's 10k-part limit.
// Ceiling is S3's real 5 TB per-object cap.
function pickPartSize(fileSize: number): number {
  const ideal = Math.ceil(fileSize / MAX_PARTS);
  return Math.max(MIN_PART_SIZE, ideal);
}

/** Presign one UploadPart, always bound to the exact byte length of that
 *  part (+ the GCM tag when the client said its parts are encrypted), so S3
 *  itself refuses oversize parts. An unbound part URL accepted up to 5 GB
 *  per part whatever size was declared. Clients that don't send the
 *  `encryptedParts` flag are treated as plaintext; every current desktop
 *  build sends it. */
async function signPart(row: {
  s3Key: string; uploadId: string; fileSize: number; partSize: number;
  encryptedParts?: boolean;
}, partNumber: number) {
  const start = (partNumber - 1) * row.partSize;
  const end = Math.min(start + row.partSize, row.fileSize);
  const url = await getSignedUrl(s3, new UploadPartCommand({
    Bucket: BUCKET, Key: row.s3Key, UploadId: row.uploadId, PartNumber: partNumber,
    ContentLength: (end - start) + (row.encryptedParts === true ? GCM_TAG_BYTES : 0),
  }), { expiresIn: PART_URL_EXPIRY_SEC });
  return { partNumber, url, start, end };
}

/** Per-user caps on the routes that put bytes in S3. */
const sendLimit = rateLimitPerUser({ capacity: 60, refillPerSec: 0.4, bucket: "queue-send" });
const partUrlLimit = rateLimitPerUser({ capacity: 60, refillPerSec: 0.5, bucket: "queue-part-urls" });
const vaultLimit = rateLimitPerUser({ capacity: 30, refillPerSec: 0.2, bucket: "queue-save-to-vault" });

router.post("/send", sendLimit, async (req, res) => {
  try {
    const { userId } = (req as any).user as JWTPayload;
    const { friendId, fileSize, mimeType, fallbackReason, fallbackFrom, clientVersion,
            folderId, folderName, folderCount, folderBytes, folderIndex,
            lazyPartUrls, encryptedParts } = req.body;

    if (!friendId || !req.body.fileName || !fileSize) {
      res.status(400).json({ error: "friendId, fileName, and fileSize required" });
      return;
    }
    // A negative or non-numeric size slipped past the relay cap below
    // (NaN > limit is false) and produced zero-part multipart uploads.
    if (typeof friendId !== "string" || friendId.length > 128
        || !Number.isFinite(Number(fileSize)) || Number(fileSize) <= 0) {
      res.status(400).json({ error: "That file name or size doesn't look right." });
      return;
    }
    // The name becomes part of the S3 key and, on the recipient, a file
    // name inside ~/VORP — so one plain name, no separators/control chars.
    const fileName = cleanFileName(req.body.fileName);
    if (!fileName) { res.status(400).json({ error: BAD_FILE_NAME_ERROR }); return; }

    // Sending to yourself skipped the friend check below and gave anyone
    // a free, unmetered S3 locker. The relay is for friends only.
    if (friendId === userId) {
      res.status(400).json({ error: "You can't send a file to yourself." });
      return;
    }
    // The recipient's app auto-downloads whatever lands in their queue, so
    // only people they've ACCEPTED as a friend may put files there. Blocks
    // (either way) are covered too.
    {
      const rel = await relationship(userId, friendId);
      if (!rel.friends || rel.blocked) {
        res.status(403).json({ error: "You can only send files to friends who've accepted your request." });
        return;
      }
    }
    const recipient = (await getUserSummaries([friendId], ["username"])).get(friendId);
    if (!recipient) { res.status(404).json({ error: "Recipient not found" }); return; }

    const sender = await getUserById(userId);
    if (!sender) { res.status(404).json({ error: "User not found" }); return; }

    // S3 relay cap (P2P is unlimited). Lives in limits.ts.
    if (Number(fileSize) > RELAY_MAX_BYTES) {
      res.status(403).json({ error: `File too large for relay transfer (${RELAY_LIMIT_LABEL} limit). Files this size require a direct P2P connection.` });
      return;
    }

    const queueId = uuid();
    const s3Key = `transfers/${queueId}/${fileName}`;
    const size = Math.floor(Number(fileSize));

    const dbItem: Record<string, any> = {
      recipientId: friendId,
      recipientUsername: recipient.username || null,
      queueId,
      senderId: userId,
      senderUsername: sender.username,
      fileName,
      fileSize: size,
      mimeType: typeof mimeType === "string" && mimeType ? mimeType.slice(0, 200) : "application/octet-stream",
      s3Key,
      status: "uploading",
      createdAt: new Date().toISOString(),
      ttl: Math.floor(Date.now() / 1000) + 3 * 24 * 60 * 60,
    };

    // Observability (v0.7.0 local-outbox hybrid): when the client escalates
    // a long-pending P2P send to the S3 backstop, it stamps WHY here so the
    // vorp-file-queue table shows each fallback's reason in the AWS console.
    // Absent on normal queue sends. See docs/delta-sync-design.md.
    if (typeof fallbackReason === "string" && fallbackReason) dbItem.fallbackReason = fallbackReason.slice(0, 200);
    if (typeof fallbackFrom === "string" && fallbackFrom) dbItem.fallbackFrom = fallbackFrom.slice(0, 80);
    if (typeof clientVersion === "string" && clientVersion) dbItem.clientVersion = clientVersion.slice(0, 40);

    // Folder-send grouping (v0.8.20): when a queued file is part of a folder
    // batch, carry the folder identity so the recipient collapses the N
    // files into ONE progress window + one notification instead of one
    // "Got X" per file. All optional — single-file sends omit them.
    if (typeof folderId === "string" && folderId) {
      dbItem.folderId = folderId.slice(0, 80);
      if (typeof folderName === "string") dbItem.folderName = folderName.slice(0, 200);
      if (Number.isFinite(Number(folderCount))) dbItem.folderCount = Number(folderCount);
      if (Number.isFinite(Number(folderBytes))) dbItem.folderBytes = Number(folderBytes);
      if (Number.isFinite(Number(folderIndex))) dbItem.folderIndex = Number(folderIndex);
    }

    const partSize = pickPartSize(size);
    if (size <= MIN_PART_SIZE) {
      // Small file — single presigned PUT, plaintext, bound to the exact
      // declared length so S3 itself refuses anything bigger. (Both
      // uploaders — the app's XHR(File) and Rust upload_file_put, which sets
      // Content-Length — send exactly the file's size.)
      const uploadUrl = await getSignedUrl(s3, new PutObjectCommand({
        Bucket: BUCKET, Key: s3Key, ContentType: dbItem.mimeType, ContentLength: size,
      }), { expiresIn: 3600 });
      await db.send(new PutCommand({ TableName: QUEUE_TABLE, Item: dbItem }));
      res.json({ queueId, uploadUrl, multipart: false });
    } else {
      // Large file — multipart parallel upload.
      const partCount = Math.ceil(size / partSize);
      const { UploadId } = await s3.send(new CreateMultipartUploadCommand({
        Bucket: BUCKET, Key: s3Key, ContentType: dbItem.mimeType,
      }));
      dbItem.uploadId = UploadId;
      dbItem.partSize = partSize;
      dbItem.partCount = partCount;
      // Every part URL is length-bound (S3 enforces each part's exact
      // size); the flag only says whether to allow the 16-byte GCM tag.
      dbItem.lengthBound = true;
      dbItem.encryptedParts = encryptedParts === true;
      const row = { s3Key, uploadId: UploadId!, fileSize: size, partSize,
                    encryptedParts: dbItem.encryptedParts };
      // Lazy clients get the first few URLs and fetch the rest on demand
      // (POST /send/:queueId/part-urls), so URLs never go stale mid-upload
      // and one request never signs 10,000 URLs. Old clients still get all
      // of them, same shape as before.
      const upFront = lazyPartUrls === true ? Math.min(partCount, INITIAL_LAZY_PARTS) : partCount;
      const partUrls = await Promise.all(
        Array.from({ length: upFront }, (_, i) => signPart(row, i + 1)),
      );
      await db.send(new PutCommand({ TableName: QUEUE_TABLE, Item: dbItem }));
      res.json({
        queueId, uploadId: UploadId, partUrls, partSize, multipart: true,
        partCount, partUrlsComplete: upFront === partCount,
        partUrlExpiresInSec: PART_URL_EXPIRY_SEC,
      });
    }
  } catch (err) {
    console.error("Queue send error:", err);
    res.status(500).json({ error: errorMessage(err) });
  }
});

// Fresh part URLs on demand, for big relay uploads that outlive the
// up-front URLs (or lazy clients that only got the first batch).
// Body: { recipientId, from, to } — 1-based part numbers, inclusive,
// at most MAX_PART_URLS_PER_CALL per call. Sender-only; the upload must
// still be in progress.
router.post("/send/:queueId/part-urls", partUrlLimit, async (req, res) => {
  try {
    const { userId } = (req as any).user as JWTPayload;
    const { queueId } = req.params;
    const { recipientId } = req.body || {};
    if (typeof recipientId !== "string" || !recipientId) {
      res.status(400).json({ error: "recipientId required" });
      return;
    }
    const { GetCommand } = await import("@aws-sdk/lib-dynamodb");
    const record = await db.send(new GetCommand({ TableName: QUEUE_TABLE, Key: { recipientId, queueId } }));
    const item = record.Item;
    if (!item || item.senderId !== userId) { res.status(404).json({ error: "Upload not found" }); return; }
    if (item.status !== "uploading" || !item.uploadId) {
      res.status(409).json({ error: "This upload is no longer in progress." });
      return;
    }
    const fileSize = Number(item.fileSize) || 0;
    const partSize = Number(item.partSize) || pickPartSize(fileSize);
    const partCount = Number(item.partCount) || Math.ceil(fileSize / partSize);
    const from = Math.floor(Number(req.body.from));
    const to = Math.min(partCount, Math.floor(Number(req.body.to ?? req.body.from)));
    if (!Number.isFinite(from) || !Number.isFinite(to) || from < 1 || from > partCount || to < from) {
      res.status(400).json({ error: `from/to must be part numbers between 1 and ${partCount}` });
      return;
    }
    if (to - from + 1 > MAX_PART_URLS_PER_CALL) {
      res.status(400).json({ error: `At most ${MAX_PART_URLS_PER_CALL} part URLs per call` });
      return;
    }
    const row = { s3Key: item.s3Key, uploadId: item.uploadId, fileSize, partSize,
                  encryptedParts: item.encryptedParts === true };
    const partUrls = await Promise.all(
      Array.from({ length: to - from + 1 }, (_, i) => signPart(row, from + i)),
    );
    res.json({ partUrls, partSize, partCount, partUrlExpiresInSec: PART_URL_EXPIRY_SEC });
  } catch (err) {
    console.error("Queue part-urls error:", err);
    res.status(500).json({ error: errorMessage(err) });
  }
});

router.post("/send/:queueId/complete", async (req, res) => {
  try {
    const { userId } = (req as any).user as JWTPayload;
    const { queueId } = req.params;
    // v0.8.19: optional `enc` field for chunked AEAD on the queue path.
    // Sender supplies { algo: "AES-256-GCM-CHUNKED", key, noncePrefix,
    // chunkPlainSize } when ciphertext is per-part encrypted. Server
    // stores it verbatim; /preview returns it. Same trust model as the
    // existing single-shot prestage enc envelope.
    const { recipientId, parts, enc } = req.body;

    if (!recipientId) { res.status(400).json({ error: "recipientId required" }); return; }

    // Fetch first so we can enforce the IDOR check AND know whether the
    // row is multipart before deciding what to do — never flip status
    // to "pending" if the multipart upload hasn't actually been finalized
    // in S3 (that's how we got 3 orphan rows on 2026-05-02).
    const { GetCommand, UpdateCommand } = await import("@aws-sdk/lib-dynamodb");
    const record = await db.send(new GetCommand({ TableName: QUEUE_TABLE, Key: { recipientId, queueId } }));
    if (!record.Item) { res.json({ ok: true }); return; } // already dismissed by P2P
    if (record.Item.senderId !== userId) {
      res.status(403).json({ error: "Not authorized" });
      return;
    }

    const isMultipart = !!record.Item.uploadId;
    const hasParts = Array.isArray(parts) && parts.length > 0;
    const declaredSize = Number(record.Item.fileSize) || 0;
    // How many parts this upload can legitimately have (stored at /send;
    // derived for rows created before that field existed).
    const expectedParts = isMultipart
      ? (Number(record.Item.partCount)
          || Math.ceil(declaredSize / (Number(record.Item.partSize) || pickPartSize(declaredSize))))
      : 1;

    if (isMultipart) {
      if (!hasParts) {
        res.status(400).json({ error: "parts[] required to complete multipart upload" });
        return;
      }
      // Shape-check before handing to S3: a bogus list used to come back as
      // a raw S3 error, and the part count drives the size allowance below.
      const seen = new Set<number>();
      const okParts = parts.length <= expectedParts && parts.every((p: any) => {
        const n = Number(p?.partNumber);
        if (!Number.isInteger(n) || n < 1 || n > expectedParts || seen.has(n)) return false;
        seen.add(n);
        return typeof p?.etag === "string" && p.etag.length > 0 && p.etag.length <= 200;
      });
      if (!okParts) {
        res.status(400).json({ error: "The upload's part list doesn't look right. Please try sending again." });
        return;
      }
      await s3.send(new CompleteMultipartUploadCommand({
        Bucket: BUCKET,
        Key: record.Item.s3Key,
        UploadId: record.Item.uploadId,
        MultipartUpload: {
          Parts: parts.map((p: any) => ({ PartNumber: p.partNumber, ETag: p.etag })),
        },
      }));
    }

    // Enforce the size that was declared (and checked against the
    // relay cap) at /send, for BOTH single-PUT and multipart uploads. Legacy
    // multipart URLs carry no length (the client didn't say whether parts
    // are encrypted, which adds 16 bytes each), so check what actually
    // landed before the file is offered to the recipient. Allowance: the
    // AES-GCM tag for every part the upload may have (from the declared
    // size, NOT the client's list) plus a little slack. Single PUTs are
    // also length-bound in the URL now; this is the backstop.
    {
      const declared = declaredSize;
      const allowed = declared + expectedParts * GCM_TAG_BYTES + 4096;
      let actual: number | undefined;
      try {
        const head = await s3.send(new HeadObjectCommand({ Bucket: BUCKET, Key: record.Item.s3Key }));
        actual = Number(head.ContentLength);
      } catch (e: any) {
        if (e?.name === "NotFound" || e?.name === "NoSuchKey" || e?.$metadata?.httpStatusCode === 404) {
          res.status(409).json({ error: "The upload didn't finish. Please try sending again." });
          return;
        }
        // Can't check right now: log and let the send through rather than
        // failing a real transfer on an S3 hiccup.
        console.error("[queue] size check failed:", e);
      }
      if (actual !== undefined && Number.isFinite(actual) && actual > allowed) {
        console.warn(`[queue] ${queueId}: uploaded ${actual} bytes, declared ${declared}; rejecting`);
        try { await s3.send(new DeleteObjectCommand({ Bucket: BUCKET, Key: record.Item.s3Key })); } catch {}
        await db.send(new DeleteCommand({ TableName: QUEUE_TABLE, Key: { recipientId, queueId } })).catch(() => {});
        res.status(413).json({ error: "The uploaded file is bigger than the size it was sent with." });
        return;
      }
    }

    // Validate the enc envelope when present. We don't enforce the
    // exact algo string because future builds may add variants — just
    // shape-check so a malformed body doesn't poison the queue row.
    let encToStore: any = undefined;
    if (enc) {
      if (typeof enc.algo !== "string" || typeof enc.key !== "string" || typeof enc.noncePrefix !== "string" || typeof enc.chunkPlainSize !== "number") {
        res.status(400).json({ error: "enc envelope malformed: need { algo, key, noncePrefix, chunkPlainSize }" });
        return;
      }
      encToStore = { algo: enc.algo, key: enc.key, noncePrefix: enc.noncePrefix, chunkPlainSize: enc.chunkPlainSize };
    }

    try {
      const updateExpr = encToStore
        ? "SET #status = :status, enc = :enc"
        : "SET #status = :status";
      const exprValues: Record<string, any> = { ":status": "pending", ":senderId": userId };
      if (encToStore) exprValues[":enc"] = encToStore;
      // Never flip an already-accepted row (kept briefly for S3 cleanup,
      // see /accept) back to pending, or it would be delivered twice.
      exprValues[":accepted"] = "accepted";
      await db.send(new UpdateCommand({
        TableName: QUEUE_TABLE,
        Key: { recipientId, queueId },
        UpdateExpression: updateExpr,
        ConditionExpression: "senderId = :senderId AND #status <> :accepted",
        ExpressionAttributeNames: { "#status": "status" },
        ExpressionAttributeValues: exprValues,
      }));
    } catch (e: any) {
      if (e.name === "ConditionalCheckFailedException") { res.json({ ok: true }); return; }
      throw e;
    }

    res.json({ ok: true });
  } catch (err) {
    console.error("Queue complete error:", err);
    res.status(500).json({ error: errorMessage(err) });
  }
});

// senderId + createdAt index on the queue table, added lazily on first use
// (the table predates it; see util/ensureIndex.ts). Until DynamoDB finishes
// backfilling it, /sent falls back to the old filtered Scan.
const SENDER_INDEX = "senderId-createdAt-index";
const ensureSenderIndex = () => ensureGsi({
  table: QUEUE_TABLE,
  indexName: SENDER_INDEX,
  attributes: [
    { AttributeName: "senderId", AttributeType: "S" },
    { AttributeName: "createdAt", AttributeType: "S" },
  ],
  keySchema: [
    { AttributeName: "senderId", KeyType: "HASH" },
    { AttributeName: "createdAt", KeyType: "RANGE" },
  ],
  // Only what /sent returns (table keys recipientId/queueId come along).
  projection: {
    ProjectionType: "INCLUDE",
    NonKeyAttributes: ["recipientUsername", "fileName", "fileSize", "status"],
  },
});

router.get("/sent", async (req, res) => {
  try {
    const { userId } = (req as any).user as JWTPayload;
    let found: any[] = [];
    const indexState = await ensureSenderIndex();
    if (indexState === "ACTIVE") {
      // Newest first, 50 max: one Query, no table scan.
      const result = await db.send(new QueryCommand({
        TableName: QUEUE_TABLE,
        IndexName: SENDER_INDEX,
        KeyConditionExpression: "senderId = :uid",
        ExpressionAttributeValues: { ":uid": userId },
        ScanIndexForward: false,
        Limit: 50,
      }));
      found = result.Items || [];
    } else {
      // Index still building (or unavailable): old paged, filtered Scan.
      // A single Scan call only reads the first 1 MB of the WHOLE table,
      // so page (capped) — results can be partial on a very large table.
      let startKey: Record<string, any> | undefined;
      let pages = 0;
      do {
        const result = await db.send(new ScanCommand({
          TableName: QUEUE_TABLE,
          FilterExpression: "senderId = :uid",
          ExpressionAttributeValues: { ":uid": userId },
          ExclusiveStartKey: startKey,
        }));
        found.push(...(result.Items || []));
        startKey = result.LastEvaluatedKey;
        pages++;
      } while (startKey && pages < 50);
    }
    const items = (found as any[])
      .map(item => ({
        queueId: item.queueId,
        recipientId: item.recipientId || null,
        recipientUsername: item.recipientUsername || null,
        fileName: item.fileName,
        fileSize: item.fileSize,
        status: item.status,
        createdAt: String(item.createdAt || ""),
      }))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, 50);
    res.json({ items });
  } catch (err) {
    console.error("Queue sent list error:", err);
    res.status(500).json({ error: errorMessage(err) });
  }
});

// Unsend — the SENDER retracts a file the recipient hasn't picked up yet.
// Deletes the S3 object (+ aborts any multipart) and the queue row, so it
// will never be delivered. Sender-authorized (senderId must match caller).
// Body: { recipientId } — needed to form the table key { recipientId, queueId }.
router.post("/:queueId/unsend", async (req, res) => {
  try {
    const { userId } = (req as any).user as JWTPayload;
    const { queueId } = req.params;
    const { recipientId } = req.body;
    if (!recipientId) { res.status(400).json({ error: "recipientId required" }); return; }

    const { GetCommand } = await import("@aws-sdk/lib-dynamodb");
    const result = await db.send(new GetCommand({ TableName: QUEUE_TABLE, Key: { recipientId, queueId } }));
    if (!result.Item) { res.json({ ok: true, alreadyGone: true }); return; } // received or already removed
    if (result.Item.senderId !== userId) { res.status(403).json({ error: "Not authorized" }); return; }
    // Accepted = already delivered; the row only lingers until the cleanup
    // deletes its object, and the recipient may still be downloading it.
    if (result.Item.status === "accepted") { res.json({ ok: true, alreadyGone: true }); return; }

    if (result.Item.uploadId) {
      try {
        await s3.send(new AbortMultipartUploadCommand({
          Bucket: BUCKET, Key: result.Item.s3Key, UploadId: result.Item.uploadId,
        }));
      } catch { /* may already be complete */ }
    }
    try {
      await s3.send(new DeleteObjectCommand({ Bucket: BUCKET, Key: result.Item.s3Key }));
    } catch { /* ignore */ }
    await db.send(new DeleteCommand({ TableName: QUEUE_TABLE, Key: { recipientId, queueId } }));

    res.json({ ok: true });
  } catch (err) {
    console.error("Queue unsend error:", err);
    res.status(500).json({ error: errorMessage(err) });
  }
});

router.get("/", async (req, res) => {
  try {
    const { userId } = (req as any).user as JWTPayload;

    const result = await db.send(new QueryCommand({
      TableName: QUEUE_TABLE,
      KeyConditionExpression: "recipientId = :uid",
      FilterExpression: "#status = :pending",
      ExpressionAttributeNames: { "#status": "status" },
      ExpressionAttributeValues: { ":uid": userId, ":pending": "pending" },
    }));

    const items = (result.Items || []).map((item: any) => ({
      queueId: item.queueId,
      senderId: item.senderId,
      senderUsername: item.senderUsername,
      fileName: item.fileName,
      fileSize: item.fileSize,
      createdAt: item.createdAt,
      // Folder-send grouping — present only on folder-batch items.
      ...(item.folderId ? {
        folderId: item.folderId,
        folderName: item.folderName,
        folderCount: item.folderCount,
        folderBytes: item.folderBytes,
        folderIndex: item.folderIndex,
      } : {}),
    }));

    items.sort((a: any, b: any) => b.createdAt.localeCompare(a.createdAt));
    res.json({ queue: items });
  } catch (err) {
    console.error("Queue list error:", err);
    res.status(500).json({ error: errorMessage(err) });
  }
});

// Returns download URL without consuming/deleting the queue entry
router.post("/:queueId/preview", async (req, res) => {
  try {
    const { userId } = (req as any).user as JWTPayload;
    const { queueId } = req.params;

    const { GetCommand } = await import("@aws-sdk/lib-dynamodb");
    const result = await db.send(new GetCommand({
      TableName: QUEUE_TABLE,
      Key: { recipientId: userId, queueId },
    }));

    if (!result.Item || result.Item.status !== "pending") {
      res.status(404).json({ error: "Transfer not found" });
      return;
    }

    // Force a download: the stored mimeType is whatever the sender claimed,
    // so letting S3 serve it inline (text/html, image/svg+xml) would render
    // attacker-chosen content from the bucket's origin.
    const getCmd = new GetObjectCommand({
      Bucket: BUCKET,
      Key: result.Item.s3Key,
      ResponseContentDisposition: attachmentDisposition(result.Item.fileName),
      ResponseContentType: "application/octet-stream",
    });
    const previewUrl = await getSignedUrl(s3, getCmd, { expiresIn: 3600 });

    // Forward the encryption envelope when present — set by prestage
    // releases (see routes/prewarm.ts). Recipient decrypts client-side
    // before writing the file to disk. Absent on normal queue uploads.
    res.json({
      previewUrl,
      fileName: result.Item.fileName,
      mimeType: result.Item.mimeType || "application/octet-stream",
      ...(result.Item.enc ? { enc: result.Item.enc } : {}),
    });
  } catch (err) {
    console.error("Queue preview error:", err);
    res.status(500).json({ error: errorMessage(err) });
  }
});

router.post("/:queueId/accept", async (req, res) => {
  try {
    const { userId } = (req as any).user as JWTPayload;
    const { queueId } = req.params;

    const { GetCommand } = await import("@aws-sdk/lib-dynamodb");
    const result = await db.send(new GetCommand({
      TableName: QUEUE_TABLE,
      Key: { recipientId: userId, queueId },
    }));

    if (!result.Item || result.Item.status !== "pending") {
      res.status(404).json({ error: "Transfer not found" });
      return;
    }

    const getCmd = new GetObjectCommand({
      Bucket: BUCKET,
      Key: result.Item.s3Key,
      ResponseContentDisposition: attachmentDisposition(result.Item.fileName),
      ResponseContentType: "application/octet-stream",
    });
    const downloadUrl = await getSignedUrl(s3, getCmd, { expiresIn: ACCEPT_URL_EXPIRY_SEC });

    // The S3 object used to be left behind forever once the row was
    // deleted. It can't be deleted right here: the inbox's Accept button
    // downloads through the URL above AFTER this returns. So the row is
    // marked "accepted" (hidden from the inbox, /preview, /accept, vault)
    // and the hourly cleanup (util/queueCleanup.ts) deletes the object and
    // the row once that URL has expired. The TTL stays as a backstop.
    try {
      await db.send(new UpdateCommand({
        TableName: QUEUE_TABLE,
        Key: { recipientId: userId, queueId },
        UpdateExpression: "SET #status = :accepted, acceptedAt = :now",
        ConditionExpression: "#status = :pending",
        ExpressionAttributeNames: { "#status": "status" },
        ExpressionAttributeValues: { ":accepted": "accepted", ":pending": "pending", ":now": Date.now() },
      }));
    } catch (e: any) {
      // Raced with another accept / decline: the URL is still good.
      if (e?.name !== "ConditionalCheckFailedException") throw e;
    }

    res.json({ downloadUrl, fileName: result.Item.fileName, fileSize: result.Item.fileSize });
  } catch (err) {
    console.error("Queue accept error:", err);
    res.status(500).json({ error: errorMessage(err) });
  }
});

router.post("/:queueId/save-to-vault", vaultLimit, async (req, res) => {
  try {
    const { userId } = (req as any).user as JWTPayload;
    const { queueId } = req.params;

    const { GetCommand } = await import("@aws-sdk/lib-dynamodb");
    const result = await db.send(new GetCommand({
      TableName: QUEUE_TABLE,
      Key: { recipientId: userId, queueId },
    }));

    // Only finished uploads: an "uploading" row has no complete S3 object
    // yet, and its size hasn't been checked at /complete.
    if (!result.Item || result.Item.status !== "pending") {
      res.status(404).json({ error: "Transfer not found" });
      return;
    }

    const user = await getUserById(userId);
    if (!user) { res.status(404).json({ error: "User not found" }); return; }

    const STORAGE_TABLE = process.env.STORAGE_TABLE || "vorp-storage";
    const storageLimit = STORAGE_LIMIT_BYTES;

    const { CopyObjectCommand } = await import("@aws-sdk/client-s3");
    const fileId = (await import("uuid")).v4();
    // Rows created before /send validated names can still carry odd ones:
    // keep the key to one plain segment (same rule as /storage/upload),
    // and store a clean display name.
    const displayName = cleanFileName(result.Item.fileName)
      || String(result.Item.fileName || "file").replace(/[\u0000-\u001f\u007f\\/]/g, "_").trim().slice(0, 255) || "file";
    const safeNameForKey = displayName.replace(/[\\/]/g, "_").replace(/\.\./g, "_").slice(0, 200);
    const vaultKey = `storage/${userId}/${fileId}/${safeNameForKey}`;

    const storageItem: Record<string, any> = {
      userId,
      fileId,
      name: displayName,
      size: Number(result.Item.fileSize) || 0,
      mimeType: result.Item.mimeType || "application/octet-stream",
      s3Key: vaultKey,
      createdAt: new Date().toISOString(),
    };
    // Stored files expire after STORAGE_RETENTION_DAYS (DDB TTL on vorp-storage).
    storageItem.ttl = Math.floor(Date.now() / 1000) + STORAGE_RETENTION_DAYS * 24 * 60 * 60;

    // Quota check + row write happen together under the per-user quota lock
    // (two parallel saves used to both pass the read-sum check). The row
    // goes in before the copy so it holds the space; removed if the copy fails.
    const quota = await withStorageQuota(userId, async (totalUsed) => {
      if (totalUsed + storageItem.size > storageLimit) return false;
      await db.send(new PutCommand({ TableName: STORAGE_TABLE, Item: storageItem }));
      return true;
    });
    if (quota === "busy") {
      res.status(429).json({ error: "Another save is still starting. Try again in a moment." });
      return;
    }
    if (!quota) {
      res.status(403).json({ error: "Not enough vault storage space" });
      return;
    }
    const dropStorageRow = () => db.send(new DeleteCommand({ TableName: STORAGE_TABLE, Key: { userId, fileId } })).catch(() => {});

    try {
      await s3.send(new CopyObjectCommand({
        Bucket: BUCKET,
        CopySource: copySource(BUCKET, result.Item.s3Key),
        Key: vaultKey,
      }));
    } catch (e: any) {
      // S3 source object missing — happens when the multipart upload was
      // abandoned (status flipped to "pending" without S3 finalization).
      // Clean the orphan row so the receiver isn't stuck with a ghost item.
      await dropStorageRow();
      if (e.name === "NoSuchKey" || e.Code === "NoSuchKey" || e.$metadata?.httpStatusCode === 404) {
        await db.send(new DeleteCommand({
          TableName: QUEUE_TABLE,
          Key: { recipientId: userId, queueId },
        })).catch(() => {});
        res.status(410).json({ error: "Source file no longer available" });
        return;
      }
      throw e;
    }

    try {
      await s3.send(new DeleteObjectCommand({ Bucket: BUCKET, Key: result.Item.s3Key }));
    } catch { /* ignore */ }
    await db.send(new DeleteCommand({
      TableName: QUEUE_TABLE,
      Key: { recipientId: userId, queueId },
    }));

    // Log to transfer history so the receiver's "history" view picks
    // it up. Convention (per transfers route): senderId = caller, the
    // user this record belongs to; receiverId = the OTHER party.
    try {
      await recordTransfer({
        transferId: (await import("uuid")).v4(),
        senderId: userId,
        senderUsername: user.username || null,
        receiverId: result.Item.senderId || null,
        receiverUsername: result.Item.senderUsername || null,
        fileName: result.Item.fileName,
        fileSize: result.Item.fileSize,
        direction: "received",
        createdAt: new Date().toISOString(),
        ttl: Math.floor(Date.now() / 1000) + 30 * 24 * 60 * 60,
      } as any);
    } catch (e) {
      console.warn("[queue] save-to-vault: recordTransfer failed:", e);
    }

    res.json({ ok: true, fileId });
  } catch (err) {
    console.error("Queue save-to-vault error:", err);
    res.status(500).json({ error: errorMessage(err) });
  }
});

router.post("/:queueId/decline", async (req, res) => {
  try {
    const { userId } = (req as any).user as JWTPayload;
    const { queueId } = req.params;

    const { GetCommand } = await import("@aws-sdk/lib-dynamodb");
    const result = await db.send(new GetCommand({
      TableName: QUEUE_TABLE,
      Key: { recipientId: userId, queueId },
    }));

    if (result.Item) {
      try {
        await s3.send(new DeleteObjectCommand({
          Bucket: BUCKET,
          Key: result.Item.s3Key,
        }));
      } catch { /* ignore */ }

      await db.send(new DeleteCommand({
        TableName: QUEUE_TABLE,
        Key: { recipientId: userId, queueId },
      }));
    }

    res.json({ ok: true });
  } catch (err) {
    console.error("Queue decline error:", err);
    res.status(500).json({ error: errorMessage(err) });
  }
});

// Called by recipient after receiving via P2P — cleans up the S3/queue entry
router.post("/:queueId/p2p-received", async (req, res) => {
  try {
    const { userId } = (req as any).user as JWTPayload;
    const { queueId } = req.params;

    const { GetCommand } = await import("@aws-sdk/lib-dynamodb");
    const result = await db.send(new GetCommand({ TableName: QUEUE_TABLE, Key: { recipientId: userId, queueId } }));

    if (result.Item) {
      // Abort multipart if still in progress
      if (result.Item.uploadId) {
        try {
          await s3.send(new AbortMultipartUploadCommand({
            Bucket: BUCKET, Key: result.Item.s3Key, UploadId: result.Item.uploadId,
          }));
        } catch { /* ignore — may already be complete */ }
      }
      // Delete S3 object if it exists
      try {
        await s3.send(new DeleteObjectCommand({ Bucket: BUCKET, Key: result.Item.s3Key }));
      } catch { /* ignore */ }
      await db.send(new DeleteCommand({ TableName: QUEUE_TABLE, Key: { recipientId: userId, queueId } }));
    }

    res.json({ ok: true });
  } catch (err) {
    console.error("Queue p2p-received error:", err);
    res.status(500).json({ error: errorMessage(err) });
  }
});

export default router;
