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
 *  3. delete the S3 object + row of delivered ("accepted") queue items once
 *     the download URL /accept handed out has expired, and of pending items
 *     about to hit their TTL (DynamoDB TTL deletes the row but never the
 *     object, so without this every relayed file stayed in S3 forever).
 * All are bounded per run so one cron tick stays inside the Workers
 * subrequest budget; the rest is picked up next hour. An S3 lifecycle rule
 * on transfers/ is the backstop for anything this misses.
 */
const QUEUE_TABLE = process.env.QUEUE_TABLE || "vorp-file-queue";
const BUCKET = process.env.QUEUE_BUCKET || "vorp-file-queue";
const QUEUE_PREFIX = "transfers/";
const MAX_AGE_MS = 3 * 24 * 60 * 60 * 1000;
/** Lifetime of the download URL /queue/:id/accept returns. The object must
 *  outlive it, so accepted rows are only swept after this (+ slack). */
export const ACCEPT_URL_EXPIRY_SEC = 3600;
const ACCEPTED_GRACE_MS = ACCEPT_URL_EXPIRY_SEC * 1000 + 10 * 60 * 1000;
/** Pending rows whose TTL falls within this window get swept now, while
 *  we can still see their s3Key. */
const TTL_LOOKAHEAD_SEC = 2 * 60 * 60;

let _s3: ReturnType<typeof makeS3Client> | null = null;
const s3 = () => (_s3 ??= makeS3Client());

const isNoSuchUpload = (e: any) =>
  e?.name === "NoSuchUpload" || e?.Code === "NoSuchUpload" || e?.$metadata?.httpStatusCode === 404;

export async function cleanupAbandonedQueueUploads(opts: {
  maxAborts?: number; maxListPages?: number; maxRowDeletes?: number; maxScanPages?: number; maxFinished?: number;
} = {}): Promise<{ aborted: number; listed: number; rowsDeleted: number; finishedDeleted: number; errors: number }> {
  const maxAborts = opts.maxAborts ?? 200;
  const maxFinished = opts.maxFinished ?? 100;
  const maxListPages = opts.maxListPages ?? 10;
  const maxRowDeletes = opts.maxRowDeletes ?? 50;
  const maxScanPages = opts.maxScanPages ?? 5;
  const cutoff = Date.now() - MAX_AGE_MS;
  let aborted = 0, listed = 0, rowsDeleted = 0, finishedDeleted = 0, errors = 0;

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

  // 3. Delivered rows past their download window, and pending rows about
  //    to TTL out: delete the object, then the row.
  try {
    const nowSec = Math.floor(Date.now() / 1000);
    let start: Record<string, any> | undefined;
    const done: any[] = [];
    for (let page = 0; page < maxScanPages && done.length < maxFinished; page++) {
      const r = await db.send(new ScanCommand({
        TableName: QUEUE_TABLE,
        FilterExpression: "(#status = :accepted AND acceptedAt < :acceptCutoff) OR (#status = :pending AND #ttl < :soon)",
        ExpressionAttributeNames: { "#status": "status", "#ttl": "ttl" },
        ExpressionAttributeValues: {
          ":accepted": "accepted", ":acceptCutoff": Date.now() - ACCEPTED_GRACE_MS,
          ":pending": "pending", ":soon": nowSec + TTL_LOOKAHEAD_SEC,
        },
        ProjectionExpression: "recipientId, queueId, s3Key, #status",
        ExclusiveStartKey: start,
      }));
      done.push(...(r.Items || []));
      start = r.LastEvaluatedKey as Record<string, any> | undefined;
      if (!start) break;
    }
    for (const row of done.slice(0, maxFinished)) {
      // Only transfers/<queueId>/... belongs to one row. prewarm/ objects
      // can back several releases and expire by their own lifecycle rule.
      if (typeof row.s3Key === "string" && row.s3Key.startsWith(QUEUE_PREFIX)) {
        try {
          await s3().send(new DeleteObjectCommand({ Bucket: BUCKET, Key: row.s3Key }));
        } catch (e) {
          errors++;
          console.warn("[queue-cleanup] finished object delete failed:", row.s3Key, (e as any)?.name || e);
          continue; // keep the row so the next run retries
        }
      }
      try {
        await db.send(new DeleteCommand({
          TableName: QUEUE_TABLE,
          Key: { recipientId: row.recipientId, queueId: row.queueId },
          ConditionExpression: "#status = :status",
          ExpressionAttributeNames: { "#status": "status" },
          ExpressionAttributeValues: { ":status": row.status },
        }));
        finishedDeleted++;
      } catch (e: any) {
        if (e?.name !== "ConditionalCheckFailedException") {
          errors++;
          console.warn("[queue-cleanup] finished row delete failed:", row.queueId, e?.name || e);
        }
      }
    }
  } catch (e) {
    errors++;
    console.error("[queue-cleanup] finished-row scan failed:", e);
  }

  if (aborted || rowsDeleted || finishedDeleted || errors) {
    console.log(`[queue-cleanup] aborted=${aborted} listed=${listed} rowsDeleted=${rowsDeleted} finishedDeleted=${finishedDeleted} errors=${errors}`);
  }
  return { aborted, listed, rowsDeleted, finishedDeleted, errors };
}
