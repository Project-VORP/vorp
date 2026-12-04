import { Router } from "express";
import { authMiddleware, type JWTPayload } from "../auth.js";
import { db, USERS_TABLE, FRIENDS_TABLE } from "../db.js";
import { UpdateCommand, QueryCommand } from "@aws-sdk/lib-dynamodb";
import { getUserSummaries } from "../util/users.js";

const router: ReturnType<typeof Router> = Router();
router.use(authMiddleware);

// Live online/offline comes from the signaling WebSocket, not from here.
// The app still pings every 2 minutes; writing the user row on every ping
// was pure write cost (nothing reads it in real time). So lastSeen is now a
// coarse "last active" stamp written at most once per PING_WRITE_EVERY_MS
// per user: skipped in-isolate when we wrote recently, and guarded by a
// condition across isolates so a burst can't write more often.
const PING_WRITE_EVERY_MS = 30 * 60_000;
// `online` below means "active within the last write window" — it's coarse
// by design now; live presence is the signaling worker's job.
const ONLINE_THRESHOLD_MS = PING_WRITE_EVERY_MS + 5 * 60_000;

const _lastWrite = new Map<string, number>();

router.post("/ping", async (req, res) => {
  try {
    const { userId } = (req as any).user as JWTPayload;
    const now = Date.now();
    const last = _lastWrite.get(userId) || 0;
    if (now - last < PING_WRITE_EVERY_MS) { res.json({ ok: true }); return; }
    _lastWrite.set(userId, now);
    if (_lastWrite.size > 50_000) _lastWrite.clear(); // bound isolate memory
    try {
      await db.send(new UpdateCommand({
        TableName: USERS_TABLE,
        Key: { userId },
        UpdateExpression: "SET lastSeen = :ts",
        ConditionExpression: "attribute_exists(userId) AND (attribute_not_exists(lastSeen) OR lastSeen < :cutoff)",
        ExpressionAttributeValues: { ":ts": now, ":cutoff": now - PING_WRITE_EVERY_MS },
      }));
    } catch (e: any) {
      if (e?.name !== "ConditionalCheckFailedException") throw e;
    }
    res.json({ ok: true });
  } catch (err) {
    console.error("Presence ping error:", err);
    res.status(500).json({ error: "Failed to update presence" });
  }
});

// Coarse last-active status of all accepted friends.
router.get("/friends", async (req, res) => {
  try {
    const { userId } = (req as any).user as JWTPayload;

    const friendIds: string[] = [];
    let startKey: Record<string, any> | undefined;
    let pages = 0;
    do {
      const page = await db.send(new QueryCommand({
        TableName: FRIENDS_TABLE,
        KeyConditionExpression: "userId = :uid",
        FilterExpression: "#s = :accepted",
        ExpressionAttributeNames: { "#s": "status" },
        ExpressionAttributeValues: { ":uid": userId, ":accepted": "accepted" },
        ProjectionExpression: "friendId",
        ExclusiveStartKey: startKey,
      }));
      friendIds.push(...(page.Items || []).map((f: any) => f.friendId));
      startKey = page.LastEvaluatedKey;
      pages++;
    } while (startKey && pages < 10);

    if (friendIds.length === 0) {
      res.json({ friends: [] });
      return;
    }

    // Chunked BatchGet (100 keys per call) with UnprocessedKeys retried.
    const users = await getUserSummaries(friendIds, ["lastSeen"]);
    const now = Date.now();
    const result = friendIds.map(fid => {
      const lastSeen = Number(users.get(fid)?.lastSeen) || 0;
      return { friendId: fid, online: now - lastSeen < ONLINE_THRESHOLD_MS, lastSeen };
    });

    res.json({ friends: result });
  } catch (err) {
    console.error("Presence friends error:", err);
    res.status(500).json({ error: "Failed to get presence" });
  }
});

export default router;
