import { QueryCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { db, USERS_TABLE } from "../db.js";

/**
 * Per-user lock around "sum my storage rows, then write a new one".
 *
 * Quota used to be read-sum-then-write, so N parallel uploads/saves all
 * read the same total and all passed. A running counter (like
 * reserveAiStorage in workspaces.ts) would drift here: storage rows expire
 * by DynamoDB TTL, which can't decrement anything. So instead the check and
 * the row write run under a short lease on the user row
 * (`storageQuotaLockUntil`, conditional SET), which serializes them per user.
 * The lease expires on its own if a request dies holding it.
 */
const STORAGE_TABLE = process.env.STORAGE_TABLE || "vorp-storage";
const LEASE_MS = 10_000;
const ACQUIRE_TRIES = 6;
const RETRY_MS = 250;

const isCondFail = (e: any) => e?.name === "ConditionalCheckFailedException";

async function acquire(userId: string): Promise<number | null> {
  for (let i = 0; i < ACQUIRE_TRIES; i++) {
    const now = Date.now();
    const until = now + LEASE_MS;
    try {
      await db.send(new UpdateCommand({
        TableName: USERS_TABLE,
        Key: { userId },
        UpdateExpression: "SET storageQuotaLockUntil = :until",
        ConditionExpression: "attribute_exists(userId) AND (attribute_not_exists(storageQuotaLockUntil) OR storageQuotaLockUntil < :now)",
        ExpressionAttributeValues: { ":until": until, ":now": now },
      }));
      return until;
    } catch (e) {
      if (!isCondFail(e)) throw e;
    }
    await new Promise(r => setTimeout(r, RETRY_MS));
  }
  return null;
}

async function release(userId: string, until: number): Promise<void> {
  try {
    await db.send(new UpdateCommand({
      TableName: USERS_TABLE,
      Key: { userId },
      UpdateExpression: "REMOVE storageQuotaLockUntil",
      ConditionExpression: "storageQuotaLockUntil = :mine",
      ExpressionAttributeValues: { ":mine": until },
    }));
  } catch (e) {
    if (!isCondFail(e)) console.warn("[storageQuota] release failed:", e);
  }
}

/** Bytes the user's VORP-folder rows add up to (paged, capped). */
export async function storageBytesUsed(userId: string): Promise<number> {
  let total = 0;
  let startKey: Record<string, any> | undefined;
  let pages = 0;
  do {
    const page = await db.send(new QueryCommand({
      TableName: STORAGE_TABLE,
      KeyConditionExpression: "userId = :uid",
      ExpressionAttributeValues: { ":uid": userId },
      ProjectionExpression: "#s",
      ExpressionAttributeNames: { "#s": "size" },
      ExclusiveStartKey: startKey,
    }));
    total += (page.Items || []).reduce((sum: number, item: any) => sum + (Number(item.size) || 0), 0);
    startKey = page.LastEvaluatedKey;
    pages++;
  } while (startKey && pages < 50);
  return total;
}

/**
 * Run `fn(totalUsed)` while holding the user's quota lease. `fn` should do
 * the quota comparison AND the row write. Returns "busy" if the lease
 * couldn't be had within ~1.5 s (another request for this user is mid-write).
 */
export async function withStorageQuota<T>(userId: string, fn: (totalUsed: number) => Promise<T>): Promise<T | "busy"> {
  const until = await acquire(userId);
  if (until === null) return "busy";
  try {
    return await fn(await storageBytesUsed(userId));
  } finally {
    await release(userId, until);
  }
}
