import { PutCommand, DeleteCommand, QueryCommand, ScanCommand } from "@aws-sdk/lib-dynamodb";
import { db, USERS_TABLE } from "../db.js";
import { ensureTable } from "./ensureTable.js";
import { batchWriteAll, type WriteRequest } from "./dynamo.js";

/**
 * Prefix index for username search.
 *
 * username-index is a hash-key GSI, so it can only do exact matches. This
 * small table makes "type the first few letters" work without scanning:
 *   pk = first 3 lowercase chars of the username
 *   sk = the whole lowercased username
 * and a search is Query(pk = q[0..3], begins_with(sk, q)).
 *
 * Maintained from reserveUsername / releaseUsername (util/usernames.ts), which
 * every sign-up and rename path already goes through. Rows are hints only:
 * the search re-reads the user rows and drops anything stale, so a missed
 * write can't leak anything, it just hides a name until the backfill runs.
 */
export const USERNAME_PREFIX_TABLE = process.env.USERNAME_PREFIX_TABLE || "vorp-username-prefix";
export const PREFIX_LEN = 3;

function ensurePrefixTable(): Promise<void> {
  return ensureTable({
    TableName: USERNAME_PREFIX_TABLE,
    BillingMode: "PAY_PER_REQUEST",
    AttributeDefinitions: [
      { AttributeName: "pk", AttributeType: "S" },
      { AttributeName: "sk", AttributeType: "S" },
    ],
    KeySchema: [
      { AttributeName: "pk", KeyType: "HASH" },
      { AttributeName: "sk", KeyType: "RANGE" },
    ],
  });
}

function keyFor(username: string): { pk: string; sk: string } | null {
  const sk = String(username || "").trim().toLowerCase();
  if (sk.length < PREFIX_LEN) return null;
  return { pk: sk.slice(0, PREFIX_LEN), sk };
}

/** Add (or overwrite) the prefix row for `username`. Never throws. */
export async function putUsernamePrefix(username: string, userId: string): Promise<void> {
  const k = keyFor(username);
  if (!k) return;
  try {
    await ensurePrefixTable();
    await db.send(new PutCommand({
      TableName: USERNAME_PREFIX_TABLE,
      Item: { ...k, userId, username: k.sk },
    }));
  } catch (e: any) {
    console.warn("[username-prefix] put failed:", e?.name || e);
  }
}

/** Remove the prefix row for `username` if it belongs to `userId`. Never throws. */
export async function deleteUsernamePrefix(username: string | undefined, userId: string): Promise<void> {
  const k = username ? keyFor(username) : null;
  if (!k) return;
  try {
    await ensurePrefixTable();
    await db.send(new DeleteCommand({
      TableName: USERNAME_PREFIX_TABLE,
      Key: k,
      ConditionExpression: "userId = :uid",
      ExpressionAttributeValues: { ":uid": userId },
    }));
  } catch (e: any) {
    if (e?.name !== "ConditionalCheckFailedException") {
      console.warn("[username-prefix] delete failed:", e?.name || e);
    }
  }
}

/** Up to `limit` { userId, username } whose lowercased username starts with
 *  `query` (which must be PREFIX_LEN+ chars). Empty if the table isn't there. */
export async function searchUsernamePrefix(query: string, limit = 20): Promise<Array<{ userId: string; username: string }>> {
  const q = String(query || "").trim().toLowerCase();
  if (q.length < PREFIX_LEN) return [];
  try {
    const r = await db.send(new QueryCommand({
      TableName: USERNAME_PREFIX_TABLE,
      KeyConditionExpression: "pk = :pk AND begins_with(sk, :q)",
      ExpressionAttributeValues: { ":pk": q.slice(0, PREFIX_LEN), ":q": q },
      ProjectionExpression: "userId, username",
      Limit: limit,
    }));
    return ((r.Items || []) as any[])
      .filter(it => typeof it.userId === "string" && typeof it.username === "string")
      .map(it => ({ userId: it.userId, username: it.username }));
  } catch (e: any) {
    if (e?.name === "ResourceNotFoundException") return [];
    throw e;
  }
}

/**
 * One backfill step: scan up to `maxPages` pages of vorp-users starting at
 * `startKey` and write a prefix row for each user with a username. Puts are
 * idempotent (same key, same values), so clicking again is safe. Returns the
 * key to continue from (absent when the whole table has been read).
 */
export async function backfillUsernamePrefixes(opts: {
  startKey?: Record<string, any>;
  maxPages?: number;
  pageSize?: number;
} = {}): Promise<{ scanned: number; written: number; nextKey?: Record<string, any> }> {
  await ensurePrefixTable();
  const maxPages = Math.min(10, Math.max(1, opts.maxPages ?? 3));
  const pageSize = Math.min(200, Math.max(10, opts.pageSize ?? 100));
  let start = opts.startKey;
  let scanned = 0, written = 0;
  for (let page = 0; page < maxPages; page++) {
    const r = await db.send(new ScanCommand({
      TableName: USERS_TABLE,
      ProjectionExpression: "userId, username",
      Limit: pageSize,
      ExclusiveStartKey: start,
    }));
    const items = (r.Items || []) as Array<{ userId?: string; username?: string }>;
    scanned += items.length;
    const writes: WriteRequest[] = [];
    for (const it of items) {
      if (!it.userId || !it.username) continue;
      const k = keyFor(it.username);
      if (!k) continue;
      writes.push({ PutRequest: { Item: { ...k, userId: it.userId, username: k.sk } } });
    }
    // 25 puts per BatchWrite keeps one click well inside the Workers
    // subrequest budget. Leftovers are just retried on the next click.
    const leftover = await batchWriteAll(USERNAME_PREFIX_TABLE, writes);
    written += writes.length - leftover;
    start = r.LastEvaluatedKey as Record<string, any> | undefined;
    if (!start) break;
  }
  return { scanned, written, ...(start ? { nextKey: start } : {}) };
}
