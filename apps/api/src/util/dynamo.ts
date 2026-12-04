/**
 * Batch helpers for DynamoDB that respect the API's hard limits.
 *
 * - BatchGetItem takes at most 100 keys per call and may hand back
 *   UnprocessedKeys under throttling. Callers used to send everything in one
 *   call (throws above 100) and drop the unprocessed rest silently.
 * - BatchWriteItem takes at most 25 put/delete requests per call and may hand
 *   back UnprocessedItems.
 *
 * Both retry the unprocessed part with a short backoff, a bounded number of
 * times, so one request can't spin forever (or blow the Workers subrequest
 * budget). Anything still unprocessed after the retries is returned to the
 * caller rather than thrown.
 */
import { BatchGetCommand, BatchWriteCommand } from "@aws-sdk/lib-dynamodb";
import { db } from "../db.js";

const MAX_RETRIES = 4;
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

/** Get many items from ONE table. Keys are de-duplicated. Order of the
 *  returned items is not guaranteed. */
export async function batchGetAll<T = Record<string, any>>(
  table: string,
  keys: Record<string, any>[],
  opts: { projection?: string; names?: Record<string, string> } = {},
): Promise<T[]> {
  const seen = new Set<string>();
  const unique = keys.filter(k => {
    const id = JSON.stringify(k);
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
  const out: T[] = [];
  for (let i = 0; i < unique.length; i += 100) {
    let pending: Record<string, any>[] = unique.slice(i, i + 100);
    for (let attempt = 0; pending.length > 0 && attempt <= MAX_RETRIES; attempt++) {
      if (attempt > 0) await sleep(50 * 2 ** attempt);
      const r = await db.send(new BatchGetCommand({
        RequestItems: {
          [table]: {
            Keys: pending,
            ...(opts.projection ? { ProjectionExpression: opts.projection } : {}),
            ...(opts.names ? { ExpressionAttributeNames: opts.names } : {}),
          },
        },
      }));
      out.push(...((r.Responses?.[table] as T[]) || []));
      pending = (r.UnprocessedKeys?.[table]?.Keys as Record<string, any>[]) || [];
    }
    if (pending.length > 0) {
      console.warn(`[dynamo] batchGetAll(${table}): ${pending.length} keys still unprocessed after retries`);
    }
  }
  return out;
}

export type WriteRequest =
  | { PutRequest: { Item: Record<string, any> } }
  | { DeleteRequest: { Key: Record<string, any> } };

/** Put/delete many items in ONE table, 25 per call. Returns how many
 *  requests were still unprocessed after the retries (0 = all done). */
export async function batchWriteAll(table: string, requests: WriteRequest[]): Promise<number> {
  let leftover = 0;
  for (let i = 0; i < requests.length; i += 25) {
    let pending: any[] = requests.slice(i, i + 25);
    for (let attempt = 0; pending.length > 0 && attempt <= MAX_RETRIES; attempt++) {
      if (attempt > 0) await sleep(50 * 2 ** attempt);
      const r = await db.send(new BatchWriteCommand({ RequestItems: { [table]: pending } }));
      pending = (r.UnprocessedItems?.[table] as any[]) || [];
    }
    if (pending.length > 0) {
      leftover += pending.length;
      console.warn(`[dynamo] batchWriteAll(${table}): ${pending.length} requests still unprocessed after retries`);
    }
  }
  return leftover;
}
