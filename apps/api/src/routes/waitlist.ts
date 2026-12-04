import { Router } from "express";
import { db } from "../db.js";
import { PutCommand, QueryCommand } from "@aws-sdk/lib-dynamodb";
import { getClientIp } from "../auth.js";
import { enforceRateLimits } from "../middleware/rateLimit.js";

const router = Router();
const WAITLIST_TABLE = "vorp-waitlist";

router.post("/", async (req, res) => {
  try {
    // Shared (DynamoDB) per-IP limit, so the endpoint can't be hammered
    // to stuff the list or probe which addresses are on it.
    const ip = getClientIp(req);
    if (!(await enforceRateLimits(res, [
      { bucket: "waitlist-ip-10m", id: ip, limit: 5, windowSec: 600 },
      { bucket: "waitlist-ip-1d", id: ip, limit: 30, windowSec: 86_400 },
    ], "Too many sign-ups from here. Please try again later."))) return;

    const { email } = req.body || {};

    if (!email || typeof email !== "string") {
      return res.status(400).json({ error: "Email is required" });
    }

    const normalized = email.toLowerCase().trim();

    if (normalized.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized)) {
      return res.status(400).json({ error: "Invalid email address" });
    }

    const existing = await db.send(
      new QueryCommand({
        TableName: WAITLIST_TABLE,
        IndexName: "email-index",
        KeyConditionExpression: "email = :email",
        ExpressionAttributeValues: { ":email": normalized },
      })
    );

    if (existing.Items && existing.Items.length > 0) {
      return res.json({ message: "You're already on the waitlist!", alreadyExists: true });
    }

    const id = crypto.randomUUID();
    await db.send(
      new PutCommand({
        TableName: WAITLIST_TABLE,
        Item: {
          id,
          email: normalized,
          createdAt: new Date().toISOString(),
        },
      })
    );

    res.json({ message: "You're on the waitlist!", alreadyExists: false });
  } catch (err: any) {
    console.error("Waitlist error:", err);
    res.status(500).json({ error: "Failed to join waitlist" });
  }
});

export default router;
