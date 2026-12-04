import type { Request, Response, NextFunction } from "express";
import {
  CreateTableCommand,
  DescribeTableCommand,
  ResourceNotFoundException,
  UpdateTimeToLiveCommand,
} from "@aws-sdk/client-dynamodb";
import { GetCommand, PutCommand } from "@aws-sdk/lib-dynamodb";
import { db, rawDb } from "../db.js";
import { runInBackground } from "../util/background.js";

const TABLE = process.env.IDEMPOTENCY_TABLE || "vorp-idempotency";
const TTL_SECONDS = 24 * 60 * 60; // 24h — long enough for retry storms, short enough to expire stale records.

let tableEnsured = false;

async function ensureTable(): Promise<void> {
  if (tableEnsured) return;
  try {
    await rawDb.send(new DescribeTableCommand({ TableName: TABLE }));
    tableEnsured = true;
    return;
  } catch (err: any) {
    if (!(err instanceof ResourceNotFoundException) && err?.name !== "ResourceNotFoundException") throw err;
  }
  console.log("[idempotency] table missing, creating", TABLE);
  await rawDb.send(new CreateTableCommand({
    TableName: TABLE,
    AttributeDefinitions: [{ AttributeName: "key", AttributeType: "S" }],
    KeySchema: [{ AttributeName: "key", KeyType: "HASH" }],
    BillingMode: "PAY_PER_REQUEST",
  }));
  for (let i = 0; i < 30; i++) {
    await new Promise(r => setTimeout(r, 1000));
    try {
      const desc = await rawDb.send(new DescribeTableCommand({ TableName: TABLE }));
      if (desc.Table?.TableStatus === "ACTIVE") break;
    } catch {}
  }
  try {
    await rawDb.send(new UpdateTimeToLiveCommand({
      TableName: TABLE,
      TimeToLiveSpecification: { AttributeName: "ttl", Enabled: true },
    }));
  } catch (e) {
    console.warn("[idempotency] TTL enable failed (non-fatal):", e);
  }
  tableEnsured = true;
  console.log("[idempotency] table ready");
}

/**
 * Express middleware that makes a route idempotent on a per-user basis.
 *
 * Client sends `Idempotency-Key: <uuid>` (any opaque string). On the
 * first request we record the response body + status; on any retry
 * with the same key we return the recorded response without
 * re-running the handler. Records expire after 24h via DynamoDB TTL.
 *
 * Scoping the key by userId means a user's key collides with their
 * own retries, never another user's.
 */
export function withIdempotency(opName: string) {
  return async function idempotency(req: Request, res: Response, next: NextFunction): Promise<void> {
    const rawKey = (req.headers["idempotency-key"] || req.headers["x-idempotency-key"]) as string | undefined;
    if (!rawKey) { next(); return; }

    // Per-user scoping — pull userId from auth payload if available.
    const userId = (req as any).user?.userId || "anon";
    const key = `${opName}:${userId}:${String(rawKey).slice(0, 200)}`;

    try {
      await ensureTable();
      const cached = await db.send(new GetCommand({ TableName: TABLE, Key: { key } }));
      if (cached.Item?.responseBody) {
        res.status(cached.Item.statusCode || 200);
        res.setHeader("Idempotent-Replay", "true");
        res.json(JSON.parse(cached.Item.responseBody));
        return;
      }
    } catch (err) {
      console.error("[idempotency] lookup failed (continuing without cache):", err);
    }

    // Capture the response so we can persist it after the handler runs.
    const origJson = res.json.bind(res);
    let captured: any = undefined;
    let statusCode = 200;
    res.json = (body: any) => {
      captured = body;
      statusCode = res.statusCode;
      return origJson(body);
    };

    res.on("finish", () => {
      // Only cache success-ish responses. 4xx/5xx might be retryable
      // and shouldn't be replayed forever.
      if (statusCode >= 200 && statusCode < 300 && captured !== undefined) {
        runInBackground(req, db.send(new PutCommand({
          TableName: TABLE,
          Item: {
            key,
            statusCode,
            responseBody: JSON.stringify(captured),
            createdAt: new Date().toISOString(),
            ttl: Math.floor(Date.now() / 1000) + TTL_SECONDS,
          },
        })).catch(err => {
          console.error("[idempotency] cache write failed (non-fatal):", err);
        }));
      }
    });

    next();
  };
}
