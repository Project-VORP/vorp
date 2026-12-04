import {
  ListMultipartUploadsCommand, AbortMultipartUploadCommand, DeleteObjectCommand,
} from "@aws-sdk/client-s3";
import { ScanCommand, DeleteCommand } from "@aws-sdk/lib-dynamodb";
import { db } from "../db.js";
import { makeS3Client } from "../s3client.js";

/**
 * Hourly cleanup for offline-queue uploads that never reached /complete.
 *
 * The queue bucket has no lifecycle rule, so a multipart upload the sender
 * abandoned keeps its parts (billed) forever. Queue rows carry a 3-day TTL,
 * after which /complete can't succeed anyway, so anything older is dead:
 *  1. abort multipart uploads under transfers/ started more than 3 days ago;
 *  2. delete queue rows still "uploading" after 3 days (TTL usually got there
 *     first; this covers TTL lag), aborting their upload / deleting their
 *     single-PUT object on the way.
 * Both are bounded per run so one cron tick stays inside the Workers
 * subrequest budget; the rest is picked up next hour.
 */
const QUEUE_TABLE = process.env.QUEUE_TABLE || "vorp-file-queue";
const BUCKET = process.env.QUEUE_BUCKET || "vorp-file-queue";
const QUEUE_PREFIX = "transfers/";
const MAX_AGE_MS = 3 * 24 * 60 * 60 * 1000;

let _s3: ReturnType<typeof makeS3Client> | null = null;
const s3 = () => (_s3 ??= makeS3Client());

const isNoSuchUpload = (e: any) =>
  e?.name === "NoSuchUpload" || e?.Code === "NoSuchUpload" || e?.$metadata?.httpStatusCode === 404;

export async function cleanupAbandonedQueueUploads(opts: {
  maxAborts?: number; maxListPages?: number; maxRowDeletes?: number; maxScanPages?: number;
} = {}): Promise<{ aborted: number; listed: number; rowsDeleted: number; errors: number }> {
  const maxAborts = opts.maxAborts ?? 200;
  const maxListPages = opts.maxListPages ?? 10;
  const maxRowDeletes = opts.maxRowDeletes ?? 50;
  const maxScanPages = opts.maxScanPages ?? 5;
  const cutoff = Date.now() - MAX_AGE_MS;
  let aborted = 0, listed = 0, rowsDeleted = 0, errors = 0;

  // 1. Abandoned multipart uploads (listed in key order, not by age, so walk
  //    pages with the markers and skip the young ones).
  try {
    let keyMarker: string | undefined;
    let uploadIdMarker: string | undefined;
    for (let page = 0; page < maxListPages && aborted < maxAborts; page++) {
      const r = await s3().send(new ListMultipartUploadsCommand({
        Bucket: BUCKET,
        Prefix: QUEUE_PREFIX,
        KeyMarker: keyMarker,
        UploadIdMarker: uploadIdMarker,
        MaxUploads: 1000,
      }));
      for (const u of r.Uploads || []) {
        listed++;
        if (aborted >= maxAborts) break;
        const started = u.Initiated ? new Date(u.Initiated).getTime() : NaN;
        if (!u.Key || !u.UploadId || !Number.isFinite(started) || started > cutoff) continue;
        try {
          await s3().send(new AbortMultipartUploadCommand({ Bucket: BUCKET, Key: u.Key, UploadId: u.UploadId }));
          aborted++;
        } catch (e) {
          if (isNoSuchUpload(e)) continue;
          errors++;
          console.warn("[queue-cleanup] abort failed:", u.Key, (e as any)?.name || e);
        }
      }
      if (!r.IsTruncated) break;
      keyMarker = r.NextKeyMarker;
      uploadIdMarker = r.NextUploadIdMarker;
      if (!keyMarker && !uploadIdMarker) break;
    }
  } catch (e) {
    errors++;
    console.error("[queue-cleanup] list multipart uploads failed:", e);
  }

  // 2. Queue rows stuck in "uploading".
  try {
    const cutoffIso = new Date(cutoff).toISOString();
    let start: Record<string, any> | undefined;
    const stuck: any[] = [];
    for (let page = 0; page < maxScanPages && stuck.length < maxRowDeletes; page++) {
      const r = await db.send(new ScanCommand({
        TableName: QUEUE_TABLE,
        FilterExpression: "#status = :uploading AND createdAt < :cutoff",
        ExpressionAttributeNames: { "#status": "status" },
        ExpressionAttributeValues: { ":uploading": "uploading", ":cutoff": cutoffIso },
        ProjectionExpression: "recipientId, queueId, s3Key, uploadId, createdAt, #status",
        ExclusiveStartKey: start,
      }));
      stuck.push(...(r.Items || []));
      start = r.LastEvaluatedKey as Record<string, any> | undefined;
      if (!start) break;
    }
    for (const row of stuck.slice(0, maxRowDeletes)) {
      try {
        // Conditional: if /complete flipped it to pending meanwhile, leave it.
        await db.send(new DeleteCommand({
          TableName: QUEUE_TABLE,
          Key: { recipientId: row.recipientId, queueId: row.queueId },
          ConditionExpression: "#status = :uploading",
          ExpressionAttributeNames: { "#status": "status" },
          ExpressionAttributeValues: { ":uploading": "uploading" },
        }));
        rowsDeleted++;
      } catch (e: any) {
        if (e?.name !== "ConditionalCheckFailedException") {
          errors++;
          console.warn("[queue-cleanup] row delete failed:", row.queueId, e?.name || e);
        }
        continue;
      }
      // The S3 key is transfers/<queueId>/... and belongs to this row only.
      if (typeof row.s3Key === "string" && row.s3Key.startsWith(QUEUE_PREFIX)) {
        try {
          if (row.uploadId) {
            await s3().send(new AbortMultipartUploadCommand({ Bucket: BUCKET, Key: row.s3Key, UploadId: row.uploadId }));
          } else {
            await s3().send(new DeleteObjectCommand({ Bucket: BUCKET, Key: row.s3Key }));
          }
        } catch (e) {
          if (!isNoSuchUpload(e)) console.warn("[queue-cleanup] object cleanup failed:", row.s3Key, (e as any)?.name || e);
        }
      }
    }
  } catch (e) {
    errors++;
    console.error("[queue-cleanup] stuck-row scan failed:", e);
  }

  if (aborted || rowsDeleted || errors) {
    console.log(`[queue-cleanup] aborted=${aborted} listed=${listed} rowsDeleted=${rowsDeleted} errors=${errors}`);
  }
  return { aborted, listed, rowsDeleted, errors };
}
