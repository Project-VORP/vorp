import { Router } from "express";
import { v4 as uuid } from "uuid";
import { PutCommand } from "@aws-sdk/lib-dynamodb";
import {
  CreateTableCommand,
  DescribeTableCommand,
  UpdateTimeToLiveCommand,
  ResourceNotFoundException,
} from "@aws-sdk/client-dynamodb";
import { db, rawDb } from "../db.js";
import { getClientIp } from "../auth.js";
import { enforceRateLimits } from "../middleware/rateLimit.js";

const FEEDBACK_TABLE = process.env.FEEDBACK_TABLE || "vorp-feedback";

// Self-healing table creation. Runs once per cold-start when the
// table genuinely doesn't exist. Subsequent requests skip the
// roundtrip via this in-memory flag.
let tableEnsured = false;

async function ensureFeedbackTable(): Promise<void> {
  if (tableEnsured) return;
  try {
    await rawDb.send(new DescribeTableCommand({ TableName: FEEDBACK_TABLE }));
    tableEnsured = true;
    return;
  } catch (err: any) {
    if (!(err instanceof ResourceNotFoundException) && err?.name !== "ResourceNotFoundException") throw err;
  }
  console.log("[feedback] table missing, creating", FEEDBACK_TABLE);
  await rawDb.send(new CreateTableCommand({
    TableName: FEEDBACK_TABLE,
    AttributeDefinitions: [{ AttributeName: "feedbackId", AttributeType: "S" }],
    KeySchema: [{ AttributeName: "feedbackId", KeyType: "HASH" }],
    BillingMode: "PAY_PER_REQUEST",
  }));
  // Poll for ACTIVE — pay-per-request tables come up in seconds.
  for (let i = 0; i < 30; i++) {
    await new Promise(r => setTimeout(r, 1000));
    try {
      const desc = await rawDb.send(new DescribeTableCommand({ TableName: FEEDBACK_TABLE }));
      if (desc.Table?.TableStatus === "ACTIVE") break;
    } catch {}
  }
  // Best-effort enable TTL on the `ttl` attribute. Won't error the
  // request flow if it fails.
  try {
    await rawDb.send(new UpdateTimeToLiveCommand({
      TableName: FEEDBACK_TABLE,
      TimeToLiveSpecification: { AttributeName: "ttl", Enabled: true },
    }));
  } catch (e) {
    console.warn("[feedback] TTL enable failed (non-fatal):", e);
  }
  tableEnsured = true;
  console.log("[feedback] table ready");
}

const router = Router();

/**
 * Public feedback / bug-report submission. No auth — the form on
 * projectvorp.com/feedback posts here. Stored in `vorp-feedback`
 * (DynamoDB), with a 90-day TTL so old reports don't accumulate.
 *
 * Rate-limit: shared DynamoDB fixed windows by IP (the old in-memory Map
 * reset on nearly every Workers isolate, so it didn't limit anything).
 */

router.post("/", async (req, res) => {
  try {
    const ip = getClientIp(req);
    if (!(await enforceRateLimits(res, [
      { bucket: "feedback-ip-10m", id: ip, limit: 5, windowSec: 600 },
      { bucket: "feedback-ip-1d", id: ip, limit: 30, windowSec: 86_400 },
    ], "Slow down — too many submissions. Please try again later."))) return;

    // Self-heal the table on first cold-start. Cheap: skipped on
    // subsequent requests via the in-memory flag.
    await ensureFeedbackTable();

    const { email, subject, message } = req.body || {};

    // Trim + cap. Subject one line, message up to 4kb. Reject empties.
    const trimmedSubject = String(subject || "").trim().slice(0, 200);
    const trimmedMessage = String(message || "").trim().slice(0, 4000);
    const trimmedEmail = String(email || "").trim().slice(0, 200);

    if (!trimmedSubject || !trimmedMessage) {
      res.status(400).json({ error: "Subject and message are required." });
      return;
    }

    const item = {
      feedbackId: uuid(),
      createdAt: new Date().toISOString(),
      ip,
      email: trimmedEmail || null,
      subject: trimmedSubject,
      message: trimmedMessage,
      userAgent: (req.headers["user-agent"] || "").slice(0, 250),
      // 90-day retention via DynamoDB TTL on the `ttl` attribute.
      ttl: Math.floor(Date.now() / 1000) + 90 * 24 * 60 * 60,
    };

    await db.send(new PutCommand({ TableName: FEEDBACK_TABLE, Item: item }));

    res.status(201).json({ ok: true });
  } catch (err: any) {
    console.error("[feedback] put failed:", err);
    res.status(500).json({ error: "Failed to record feedback. Please try again." });
  }
});

export default router;
