import { Router } from "express";
import { v4 as uuid } from "uuid";
import { PutObjectCommand, GetObjectCommand, DeleteObjectsCommand, CopyObjectCommand } from "@aws-sdk/client-s3";
import { makeS3Client } from "../s3client.js";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { authMiddleware, type JWTPayload } from "../auth.js";
import { db, getUserById } from "../db.js";
import { PutCommand, QueryCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { copySource } from "../util/s3keys.js";
import { relationship } from "../util/friendship.js";
import { cleanFileName, BAD_FILE_NAME_ERROR } from "../util/fileName.js";
import { batchGetAll, batchWriteAll } from "../util/dynamo.js";
import { getUserSummaries } from "../util/users.js";
import { STORAGE_LIMIT_BYTES, STORAGE_RETENTION_DAYS } from "../limits.js";
import { rateLimitPerUser } from "../middleware/rateLimit.js";
import { withStorageQuota } from "../util/storageQuota.js";

const router: ReturnType<typeof Router> = Router();
router.use(authMiddleware);

const STORAGE_TABLE = process.env.STORAGE_TABLE || "vorp-storage";
const BUCKET = process.env.QUEUE_BUCKET || "vorp-file-queue";

// Rows auto-expire after STORAGE_RETENTION_DAYS (limits.ts). DDB TTL on
// vorp-storage is enabled; see infra notes. S3 objects stay until a sweeper
// cleans them — that's a separate concern, but the user-visible quota frees
// up immediately.

const s3 = makeS3Client();

router.get("/", async (req, res) => {
  try {
    const { userId } = (req as any).user as JWTPayload;

    // Paged: one Query only returns 1 MB of rows.
    const rows = await allStorageRows(userId);

    const files = rows.map((item: any) => ({
      fileId: item.fileId,
      name: item.name,
      size: item.size,
      mimeType: item.mimeType,
      createdAt: item.createdAt,
      parentFolder: item.parentFolder || "",
      isFolder: item.isFolder || false,
    }));

    files.sort((a: any, b: any) => b.createdAt.localeCompare(a.createdAt));

    const totalUsed = files.filter((f: any) => !f.isFolder).reduce((sum: number, f: any) => sum + (Number(f.size) || 0), 0);
    const storageLimit = STORAGE_LIMIT_BYTES;

    res.json({ files, totalUsed, storageLimit });
  } catch (err) {
    console.error("Storage list error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

router.post("/upload", rateLimitPerUser({ capacity: 60, refillPerSec: 0.4, bucket: "storage-upload" }), async (req, res) => {
  try {
    const { userId } = (req as any).user as JWTPayload;
    const { fileSize, mimeType, parentFolder } = req.body;

    if (!req.body.fileName || !fileSize) {
      res.status(400).json({ error: "fileName and fileSize required" });
      return;
    }

    const user = await getUserById(userId);
    if (!user) {
      res.status(404).json({ error: "User not found" });
      return;
    }

    // A negative size was stored as-is and subtracted from the quota sum,
    // so one bogus row bought unlimited space. Names go into the S3 key.
    if (!Number.isFinite(Number(fileSize)) || Number(fileSize) <= 0) {
      res.status(400).json({ error: "That file name or size doesn't look right." });
      return;
    }
    const fileName = cleanFileName(req.body.fileName);
    if (!fileName) { res.status(400).json({ error: BAD_FILE_NAME_ERROR }); return; }
    if (parentFolder !== undefined && parentFolder !== null
        && (typeof parentFolder !== "string" || parentFolder.length > 128)) {
      res.status(400).json({ error: "parentFolder must be a folder id" });
      return;
    }

    // Per-file limit: 2 GB (keeps S3 presigned uploads manageable)
    const FILE_SIZE_LIMIT = 2 * 1024 * 1024 * 1024;
    if (Number(fileSize) > FILE_SIZE_LIMIT) {
      res.status(403).json({ error: "File size limit is 2 GB per file." });
      return;
    }

    const storageLimit = STORAGE_LIMIT_BYTES;

    const fileId = uuid();
    // Sanitize filename for the S3 key so path traversal (../) and
    // backslashes can't escape the user's namespace. The *display* name
    // stored in DynamoDB keeps the original string.
    const safeNameForKey = fileName
      .replace(/[\\/]/g, "_")
      .replace(/\.\./g, "_")
      .slice(0, 200);
    const s3Key = `storage/${userId}/${fileId}/${safeNameForKey}`;

    const putCmd = new PutObjectCommand({
      Bucket: BUCKET,
      Key: s3Key,
      ContentType: typeof mimeType === "string" && mimeType ? mimeType.slice(0, 200) : "application/octet-stream",
      // Tie the URL to the size that was checked against the quota, so a
      // client can't declare 1 byte and PUT gigabytes. Both uploaders (the
      // app's fetch(File) and drive.rs Body::sized) send exactly fileSize
      // bytes, so real uploads are unaffected.
      ContentLength: Math.round(Number(fileSize)),
    });
    const uploadUrl = await getSignedUrl(s3, putCmd, { expiresIn: 900 });

    const item: Record<string, any> = {
      userId,
      fileId,
      name: fileName,
      size: Math.round(Number(fileSize)),
      mimeType: typeof mimeType === "string" && mimeType ? mimeType.slice(0, 200) : "application/octet-stream",
      s3Key,
      createdAt: new Date().toISOString(),
      parentFolder: parentFolder || "",
    };
    // Rows expire via DDB TTL (epoch-seconds).
    item.ttl = Math.floor(Date.now() / 1000) + STORAGE_RETENTION_DAYS * 24 * 60 * 60;

    // Quota sum + row write under the per-user quota lock, so parallel
    // uploads can't all pass the same read-sum check (util/storageQuota.ts).
    const fits = await withStorageQuota(userId, async (totalUsed) => {
      if (totalUsed + item.size > storageLimit) return false;
      await db.send(new PutCommand({ TableName: STORAGE_TABLE, Item: item }));
      return true;
    });
    if (fits === "busy") {
      res.status(429).json({ error: "Another upload is still starting. Try again in a moment." });
      return;
    }
    if (!fits) {
      const limitGb = (storageLimit / (1024 * 1024 * 1024)).toFixed(0);
      res.status(403).json({
        error: `Storage limit reached (${limitGb} GB). Delete some files to free up space.`,
      });
      return;
    }

    res.json({ fileId, uploadUrl });
  } catch (err) {
    console.error("Storage upload error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

router.patch("/:fileId", async (req, res) => {
  try {
    const { userId } = (req as any).user as JWTPayload;
    const { fileId } = req.params;
    const name = cleanFileName(req.body?.name);
    if (!name) {
      res.status(400).json({ error: BAD_FILE_NAME_ERROR });
      return;
    }

    await db.send(new UpdateCommand({
      TableName: STORAGE_TABLE,
      Key: { userId, fileId },
      UpdateExpression: "SET #name = :name",
      ExpressionAttributeNames: { "#name": "name" },
      ExpressionAttributeValues: { ":name": name },
      ConditionExpression: "attribute_exists(userId)",
    }));

    res.json({ ok: true });
  } catch (err: any) {
    if (err?.name === "ConditionalCheckFailedException") { res.status(404).json({ error: "File not found" }); return; }
    console.error("Storage rename error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

router.get("/:fileId/download", async (req, res) => {
  try {
    const { userId } = (req as any).user as JWTPayload;
    const { fileId } = req.params;

    const { GetCommand } = await import("@aws-sdk/lib-dynamodb");
    const result = await db.send(new GetCommand({
      TableName: STORAGE_TABLE,
      Key: { userId, fileId },
    }));

    if (!result.Item) {
      res.status(404).json({ error: "File not found" });
      return;
    }

    // RFC 5987: only ASCII in filename=; use filename*= for Unicode so
    // browsers don't mangle non-ASCII names like "文件.pdf".
    const rawName = String(result.Item.name ?? "download");
    const asciiFallback = rawName.replace(/[^\x20-\x7E]/g, "_");
    const encoded = encodeURIComponent(rawName);
    const getCmd = new GetObjectCommand({
      Bucket: BUCKET,
      Key: result.Item.s3Key,
      ResponseContentDisposition: `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`,
    });
    const downloadUrl = await getSignedUrl(s3, getCmd, { expiresIn: 3600 });

    res.json({ downloadUrl, fileName: result.Item.name, mimeType: result.Item.mimeType });
  } catch (err) {
    console.error("Storage download error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

/** Every row the user has in the VORP folder table (paged, capped). */
async function allStorageRows(userId: string, projection?: string, names?: Record<string, string>): Promise<any[]> {
  const rows: any[] = [];
  let startKey: Record<string, any> | undefined;
  let pages = 0;
  do {
    const page = await db.send(new QueryCommand({
      TableName: STORAGE_TABLE,
      KeyConditionExpression: "userId = :uid",
      ExpressionAttributeValues: { ":uid": userId },
      ...(projection ? { ProjectionExpression: projection } : {}),
      ...(names ? { ExpressionAttributeNames: names } : {}),
      ExclusiveStartKey: startKey,
    }));
    rows.push(...(page.Items || []));
    startKey = page.LastEvaluatedKey;
    pages++;
  } while (startKey && pages < 50);
  return rows;
}

// Most rows one DELETE removes in a single request. Bigger folders are
// removed in chunks: the response says `remaining` and the client (or the
// user clicking again) repeats the call; the folder row itself goes last,
// so nothing is orphaned in between.
const MAX_DELETE_PER_REQUEST = 1000;

router.delete("/:fileId", async (req, res) => {
  try {
    const { userId } = (req as any).user as JWTPayload;
    const { fileId } = req.params;

    const { GetCommand } = await import("@aws-sdk/lib-dynamodb");
    const result = await db.send(new GetCommand({
      TableName: STORAGE_TABLE,
      Key: { userId, fileId },
    }));

    if (!result.Item) { res.json({ ok: true }); return; }

    // Everything under the folder, not just direct children — nested
    // files used to be left behind, still counting against the quota
    // and still in S3. Visited set guards against parentFolder cycles.
    const victims: any[] = [];
    if (result.Item.isFolder) {
      const all = await allStorageRows(userId, "fileId, parentFolder, isFolder, s3Key");
      const visited = new Set<string>([fileId]);
      const stack: string[] = [fileId];
      while (stack.length) {
        const parent = stack.pop()!;
        for (const i of all) {
          if (i.parentFolder !== parent || visited.has(i.fileId)) continue;
          visited.add(i.fileId);
          victims.push(i);
          if (i.isFolder) stack.push(i.fileId);
        }
      }
    }

    // Deepest-first doesn't matter (rows are flat); just bound the batch
    // and delete the target itself only once all its children are gone.
    const batch = victims.slice(0, MAX_DELETE_PER_REQUEST);
    const remaining = victims.length - batch.length;
    if (remaining === 0) batch.push(result.Item);

    // S3: one DeleteObjects call per 1000 keys instead of one call per file.
    const keys = batch.map(i => i.s3Key).filter((k: unknown) => typeof k === "string" && k);
    for (let i = 0; i < keys.length; i += 1000) {
      try {
        await s3.send(new DeleteObjectsCommand({
          Bucket: BUCKET,
          Delete: { Objects: keys.slice(i, i + 1000).map((Key: string) => ({ Key })), Quiet: true },
        }));
      } catch (e) {
        console.warn("[storage] S3 batch delete failed (rows still removed):", e);
      }
    }
    // DynamoDB: BatchWriteItem, 25 per call, unprocessed items retried.
    const leftover = await batchWriteAll(
      STORAGE_TABLE,
      batch.map(i => ({ DeleteRequest: { Key: { userId, fileId: i.fileId } } })),
    );

    res.json({ ok: true, ...(remaining > 0 || leftover > 0 ? { remaining: remaining + leftover } : {}) });
  } catch (err) {
    console.error("Storage delete error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

router.post("/folder", async (req, res) => {
  try {
    const { userId } = (req as any).user as JWTPayload;
    const { parentFolder } = req.body;
    const name = cleanFileName(req.body?.name);
    if (!name) {
      res.status(400).json({ error: req.body?.name ? BAD_FILE_NAME_ERROR : "Folder name required" });
      return;
    }
    if (parentFolder !== undefined && parentFolder !== null
        && (typeof parentFolder !== "string" || parentFolder.length > 128)) {
      res.status(400).json({ error: "parentFolder must be a folder id" });
      return;
    }

    const folderId = uuid();
    await db.send(new PutCommand({
      TableName: STORAGE_TABLE,
      Item: {
        userId,
        fileId: folderId,
        name,
        size: 0,
        mimeType: "folder",
        s3Key: "",
        createdAt: new Date().toISOString(),
        parentFolder: parentFolder || "",
        isFolder: true,
      },
    }));

    res.json({ folderId, name });
  } catch (err) {
    console.error("Create folder error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

router.patch("/:fileId/move", async (req, res) => {
  try {
    const { userId } = (req as any).user as JWTPayload;
    const { fileId } = req.params;
    const { parentFolder } = req.body;

    if (parentFolder === undefined || typeof parentFolder !== "string") {
      res.status(400).json({ error: "parentFolder required" });
      return;
    }
    if (parentFolder === fileId) {
      res.status(400).json({ error: "A folder can't go inside itself" });
      return;
    }

    await db.send(new UpdateCommand({
      TableName: STORAGE_TABLE,
      Key: { userId, fileId },
      UpdateExpression: "SET parentFolder = :pf",
      ExpressionAttributeValues: { ":pf": parentFolder },
      ConditionExpression: "attribute_exists(userId)",
    }));

    res.json({ ok: true });
  } catch (err) {
    console.error("Move file error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// Server-side S3 copy avoids client download/reupload when sending files
// from the VORP folder to a friend's offline queue.
const QUEUE_TABLE = process.env.QUEUE_TABLE || "vorp-file-queue";
const MAX_FILES_PER_SEND = 100;

router.post("/send", rateLimitPerUser({ capacity: 30, refillPerSec: 0.2, bucket: "storage-send" }), async (req, res) => {
  try {
    const { userId } = (req as any).user as JWTPayload;
    const { fileIds, recipientId } = req.body;

    if (!recipientId || !fileIds || !Array.isArray(fileIds) || fileIds.length === 0) {
      res.status(400).json({ error: "recipientId and fileIds[] required" });
      return;
    }

    if (typeof recipientId !== "string" || fileIds.length > MAX_FILES_PER_SEND
        || !fileIds.every((f: unknown) => typeof f === "string" && f.length > 0 && f.length <= 128)) {
      res.status(400).json({ error: "recipientId and fileIds[] required" });
      return;
    }
    // Self-sends skipped the friend check and let one request loop up to
    // 100 server-side 2 GB copies into your own inbox. Friends only.
    if (recipientId === userId) {
      res.status(400).json({ error: "You can't send a file to yourself." });
      return;
    }
    // Lands files in the recipient's auto-downloading inbox: accepted
    // friends only, never across a block (same rule as /queue/send).
    {
      const rel = await relationship(userId, recipientId);
      if (!rel.friends || rel.blocked) {
        res.status(403).json({ error: "You can only send files to friends who've accepted your request." });
        return;
      }
    }
    const names = await getUserSummaries([recipientId, userId], ["username"]);
    const recipient = names.get(recipientId);
    if (!recipient) { res.status(404).json({ error: "Recipient not found" }); return; }
    const sender = names.get(userId);
    if (!sender) { res.status(404).json({ error: "User not found" }); return; }

    // One BatchGet for the files instead of one GetItem each.
    const files = await batchGetAll<any>(STORAGE_TABLE, fileIds.map((fileId: string) => ({ userId, fileId })));
    const byId = new Map(files.map(f => [f.fileId, f]));

    const rows: any[] = [];
    for (const fileId of fileIds as string[]) {
      const file = byId.get(fileId);
      if (!file || file.isFolder || !file.s3Key) continue;
      byId.delete(fileId); // a repeated id sends once

      const fileName = cleanFileName(file.name)
        || String(file.name || "file").replace(/[\u0000-\u001f\u007f\\/]/g, "_").trim().slice(0, 255) || "file";
      const queueId = uuid();
      const s3Key = `transfers/${queueId}/${fileName}`;

      await s3.send(new CopyObjectCommand({
        Bucket: BUCKET,
        CopySource: copySource(BUCKET, file.s3Key),
        Key: s3Key,
      }));

      rows.push({
        recipientId,
        recipientUsername: recipient.username || null,
        queueId,
        senderId: userId,
        senderUsername: sender.username || null,
        fileName,
        fileSize: Number(file.size) || 0,
        mimeType: file.mimeType || "application/octet-stream",
        s3Key,
        status: "pending",
        createdAt: new Date().toISOString(),
        ttl: Math.floor(Date.now() / 1000) + 24 * 60 * 60,
      });
    }

    const leftover = await batchWriteAll(QUEUE_TABLE, rows.map(Item => ({ PutRequest: { Item } })));
    res.json({ ok: true, sent: rows.length - leftover });
  } catch (err) {
    console.error("Storage send error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// POST /send-group was removed with the retired groups feature.

export default router;