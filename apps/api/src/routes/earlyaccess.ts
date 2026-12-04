import { Router } from "express";
import { v4 as uuid } from "uuid";
import { PutCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import {
  CreateTableCommand,
  DescribeTableCommand,
  UpdateTimeToLiveCommand,
  ResourceNotFoundException,
} from "@aws-sdk/client-dynamodb";
import { db, rawDb } from "../db.js";
import { sendEmail, welcomeEmail } from "../util/email.js";
import { runInBackground } from "../util/background.js";
import { getClientIp } from "../auth.js";
import { enforceRateLimits, hitRateLimit } from "../middleware/rateLimit.js";

const TABLE = process.env.EARLY_ACCESS_TABLE || "vorp-earlyaccess";
const RAW_USERS_TABLE = process.env.RAW_USERS_TABLE || "vorp-raw-users";

let tableEnsured = false;
let rawUsersEnsured = false;

/** Raw email capture table: hash key on `email` (so a repeat submit just
 *  refreshes the row instead of duplicating). No TTL, these are leads we
 *  keep. Self-heals on first write, same pattern as ensureTable. */
async function ensureRawUsersTable(): Promise<void> {
  if (rawUsersEnsured) return;
  try {
    await rawDb.send(new DescribeTableCommand({ TableName: RAW_USERS_TABLE }));
    rawUsersEnsured = true;
    return;
  } catch (err: any) {
    if (!(err instanceof ResourceNotFoundException) && err?.name !== "ResourceNotFoundException") throw err;
  }
  console.log("[earlyaccess] raw-users table missing, creating", RAW_USERS_TABLE);
  await rawDb.send(new CreateTableCommand({
    TableName: RAW_USERS_TABLE,
    AttributeDefinitions: [{ AttributeName: "email", AttributeType: "S" }],
    KeySchema: [{ AttributeName: "email", KeyType: "HASH" }],
    BillingMode: "PAY_PER_REQUEST",
  }));
  for (let i = 0; i < 30; i++) {
    await new Promise(r => setTimeout(r, 1000));
    try {
      const desc = await rawDb.send(new DescribeTableCommand({ TableName: RAW_USERS_TABLE }));
      if (desc.Table?.TableStatus === "ACTIVE") break;
    } catch {}
  }
  rawUsersEnsured = true;
  console.log("[earlyaccess] raw-users table ready");
}

/**
 * Self-healing table creation. Cold-start once, then skipped.
 * Single-attribute hash key on `id` (uuid). No GSIs — the
 * volume is low enough that a Scan from the Console works fine.
 */
async function ensureTable(): Promise<void> {
  if (tableEnsured) return;
  try {
    await rawDb.send(new DescribeTableCommand({ TableName: TABLE }));
    tableEnsured = true;
    return;
  } catch (err: any) {
    if (!(err instanceof ResourceNotFoundException) && err?.name !== "ResourceNotFoundException") throw err;
  }
  console.log("[earlyaccess] table missing, creating", TABLE);
  await rawDb.send(new CreateTableCommand({
    TableName: TABLE,
    AttributeDefinitions: [{ AttributeName: "id", AttributeType: "S" }],
    KeySchema: [{ AttributeName: "id", KeyType: "HASH" }],
    BillingMode: "PAY_PER_REQUEST",
  }));
  for (let i = 0; i < 30; i++) {
    await new Promise(r => setTimeout(r, 1000));
    try {
      const desc = await rawDb.send(new DescribeTableCommand({ TableName: TABLE }));
      if (desc.Table?.TableStatus === "ACTIVE") break;
    } catch {}
  }
  /* 1-year TTL so old leads expire gracefully. */
  try {
    await rawDb.send(new UpdateTimeToLiveCommand({
      TableName: TABLE,
      TimeToLiveSpecification: { AttributeName: "ttl", Enabled: true },
    }));
  } catch (e) {
    console.warn("[earlyaccess] TTL enable failed (non-fatal):", e);
  }
  tableEnsured = true;
  console.log("[earlyaccess] table ready");
}

const router = Router();


const trim = (v: unknown, cap = 2000) => String(v || "").trim().slice(0, cap);

router.post("/", async (req, res) => {
  try {
    // Every submit sends a welcome email to the address given, so without
    // a shared limit this was an open email relay. Per-IP fixed windows in
    // DynamoDB (the old in-memory Map reset on every Workers isolate).
    const ip = getClientIp(req);
    if (!(await enforceRateLimits(res, [
      { bucket: "earlyaccess-ip-10m", id: ip, limit: 5, windowSec: 600 },
      { bucket: "earlyaccess-ip-1d", id: ip, limit: 20, windowSec: 86_400 },
    ], "Slow down — too many submissions. Please try again later."))) return;

    await ensureTable();

    const b = req.body || {};
    const name = trim(b.name, 200);
    const email = trim(b.email, 240);
    const why = trim(b.why, 2000);
    const currentTool = trim(b.currentTool, 400);
    const fileTypes = trim(b.fileTypes, 400);
    const role = trim(b.role, 400);
    const source = trim(b.source, 400);
    const jobsInterested = b.jobsInterested === true;

    // v0.9.17: the landing's email gate sends only an email (name/why are
    // legacy fields from the long Early Access form, kept optional).
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      res.status(400).json({ error: "A valid email is required." });
      return;
    }

    const item = {
      id: uuid(),
      createdAt: new Date().toISOString(),
      ip,
      userAgent: (req.headers["user-agent"] || "").slice(0, 250),
      name,
      email,
      why,
      currentTool,
      fileTypes,
      role,
      source,
      jobsInterested,
      /* 1-year retention via TTL on the `ttl` attribute. */
      ttl: Math.floor(Date.now() / 1000) + 365 * 24 * 60 * 60,
    };

    await db.send(new PutCommand({ TableName: TABLE, Item: item }));

    // Raw email capture: every email that hits the download gate, keyed by
    // email so repeats refresh rather than duplicate. Best-effort; a failure
    // here must not block the download.
    runInBackground(req, (async () => {
      try {
        await ensureRawUsersTable();
        // Update (not put) so a repeat sign-up keeps the real first-seen
        // time.
        const now = new Date().toISOString();
        await db.send(new UpdateCommand({
          TableName: RAW_USERS_TABLE,
          Key: { email: email.trim().toLowerCase() },
          UpdateExpression: "SET #src = :src, ip = :ip, lastSeen = :now, firstSeen = if_not_exists(firstSeen, :now)",
          ExpressionAttributeNames: { "#src": "source" },
          ExpressionAttributeValues: { ":src": source || "landing-gate", ":ip": ip, ":now": now },
        }));
      } catch (e) {
        console.error("[earlyaccess] raw-users write failed:", e);
      }
    })());

    // Thank-you email, fire-and-forget: a failed send must never fail the
    // signup (Resend hiccups, unverified sandbox addresses, etc).
    // Handed to waitUntil so the Worker doesn't cancel it once we respond.
    // Per-RECIPIENT cap too: at most one welcome email per address per day,
    // however many IPs submit it, so nobody can be mail-bombed through us.
    runInBackground(req, (async () => {
      const perAddress = await hitRateLimit("earlyaccess-welcome", email.toLowerCase(), 1, 86_400);
      if (!perAddress.ok) return;
      await sendEmail({ to: email, ...welcomeEmail() });
    })().catch(err => console.error("[earlyaccess] welcome email failed:", err)));

    res.status(201).json({ ok: true });
  } catch (err: any) {
    console.error("[earlyaccess] put failed:", err);
    res.status(500).json({ error: "Failed to record your submission. Please try again." });
  }
});

export default router;
