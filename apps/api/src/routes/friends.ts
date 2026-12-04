import { Router } from "express";
import { S3Client, GetObjectCommand } from "@aws-sdk/client-s3";
import { makeS3Client } from "../s3client.js";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { authMiddleware, type JWTPayload } from "../auth.js";
import {
  addFriend,
  getFriends,
  getFriendRecord,
  updateFriendStatus,
  removeFriend,
  getUserByUsername,
  db,
} from "../db.js";
import { PutCommand, DeleteCommand, QueryCommand } from "@aws-sdk/lib-dynamodb";
import { isBlockedEitherWay } from "../util/blocks.js";
import { getUserSummaries } from "../util/users.js";
import { z } from "zod";
import { validateBody } from "../middleware/validate.js";
import { rateLimitPerUser } from "../middleware/rateLimit.js";

const FriendRequestSchema = z.object({
  username: z.string().trim().min(1).max(64),
});

const BLOCKS_TABLE = "vorp-blocks";

const s3 = makeS3Client();

async function getProfilePicSignedUrl(profilePicUrl?: string): Promise<string> {
  if (!profilePicUrl) return "";
  const match = profilePicUrl.match(/^s3:\/\/([^/]+)\/(.+)$/);
  if (!match) return "";
  try {
    return await getSignedUrl(s3, new GetObjectCommand({ Bucket: match[1], Key: match[2] }), { expiresIn: 3600 });
  } catch { return ""; }
}

const router: ReturnType<typeof Router> = Router();
router.use(authMiddleware);

router.post("/request", rateLimitPerUser({ capacity: 20, refillPerSec: 0.3 }), validateBody(FriendRequestSchema), async (req, res) => {
  try {
    const { userId } = (req as any).user as JWTPayload;
    const { username } = req.body;

    const friend = await getUserByUsername(username);
    if (!friend) {
      res.status(404).json({ error: "User not found" });
      return;
    }

    if (friend.userId === userId) {
      res.status(400).json({ error: "Cannot add yourself" });
      return;
    }

    // Blocks are meant to be invisible and two-way: a user you blocked (or
    // who blocked you) can't drop a fresh friend request on you by typing
    // your username. Same generic 404 as a missing user so it doesn't
    // reveal the block.
    if (await isBlockedEitherWay(userId, friend.userId)) {
      res.status(404).json({ error: "User not found" });
      return;
    }

    const existing = await getFriendRecord(userId, friend.userId);
    if (existing) {
      res.status(409).json({ error: "Friend request already exists" });
      return;
    }

    const now = new Date().toISOString();

    await addFriend({
      userId,
      friendId: friend.userId,
      status: "outgoing",
      createdAt: now,
    });

    // Mirror record so recipient sees it as "incoming"
    await addFriend({
      userId: friend.userId,
      friendId: userId,
      status: "incoming",
      createdAt: now,
    });

    res.status(201).json({ message: "Friend request sent", friendId: friend.userId });
  } catch (err) {
    console.error("Friend request error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

router.post("/accept", async (req, res) => {
  try {
    const { userId } = (req as any).user as JWTPayload;
    const { friendId } = req.body;

    if (!friendId) {
      res.status(400).json({ error: "friendId required" });
      return;
    }

    if (typeof friendId !== "string") {
      res.status(400).json({ error: "friendId required" });
      return;
    }
    const record = await getFriendRecord(userId, friendId);
    if (!record || record.status !== "incoming") {
      res.status(404).json({ error: "No incoming request found" });
      return;
    }

    await updateFriendStatus(userId, friendId, "accepted");
    await updateFriendStatus(friendId, userId, "accepted");

    res.json({ message: "Friend request accepted" });
  } catch (err) {
    console.error("Accept friend error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// Lightweight list for the signaling worker: who this user's accepted
// friends are and whom they've blocked. The worker calls it with the
// user's own token at `register` so it stops trusting the friend list the
// client claims (which let anyone watch any user's online status).
router.get("/ids", async (req, res) => {
  try {
    const { userId } = (req as any).user as JWTPayload;
    const [records, blocks] = await Promise.all([
      getFriends(userId),
      db.send(new QueryCommand({
        TableName: BLOCKS_TABLE,
        KeyConditionExpression: "userId = :uid",
        ExpressionAttributeValues: { ":uid": userId },
        ProjectionExpression: "blockedId",
      })),
    ]);
    res.json({
      userId,
      friendIds: records.filter(r => r.status === "accepted").map(r => r.friendId),
      blockedIds: (blocks.Items || []).map((b: any) => b.blockedId),
    });
  } catch (err) {
    console.error("Friend ids error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

router.get("/", async (req, res) => {
  try {
    const { userId } = (req as any).user as JWTPayload;
    const records = await getFriends(userId);
    // One projected BatchGet per 100 friends instead of a full getUserById
    // per friend.
    const users = await getUserSummaries(records.map(r => r.friendId), ["username", "email", "profilePicUrl"]);

    const friends = await Promise.all(
      records.map(async (r) => {
        const user = users.get(r.friendId);
        // Presigning is local HMAC work, no network call.
        const profilePicUrl = user ? await getProfilePicSignedUrl(user.profilePicUrl) : "";
        return {
          friendId: r.friendId,
          username: user?.username || "Unknown",
          // Email only for accepted friends. Pending rows include anyone who
          // sent YOU a request — and your row in THEIR list — so returning it
          // for every status let anyone learn a user's email just by sending
          // a friend request to their username.
          email: r.status === "accepted" ? (user?.email || "") : "",
          status: r.status,
          pinned: !!(r as any).pinned,
          createdAt: r.createdAt,
          profilePicUrl,
        };
      })
    );

    res.json({ friends });
  } catch (err) {
    console.error("List friends error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

router.post("/pin", async (req, res) => {
  try {
    const { userId } = (req as any).user as JWTPayload;
    const { friendId, pinned } = req.body;

    if (!friendId || typeof pinned !== "boolean") {
      res.status(400).json({ error: "friendId and pinned (boolean) required" });
      return;
    }

    const record = await getFriendRecord(userId, friendId);
    if (!record || record.status !== "accepted") {
      res.status(404).json({ error: "Friend not found" });
      return;
    }

    if (pinned) {
      const allFriends = await getFriends(userId);
      const pinnedCount = allFriends.filter((f: any) => f.pinned).length;
      if (pinnedCount >= 5) {
        res.status(403).json({ error: "You can only pin up to 5 friends" });
        return;
      }
    }

    const { UpdateCommand } = await import("@aws-sdk/lib-dynamodb");
    const { db, FRIENDS_TABLE } = await import("../db.js");
    await db.send(new UpdateCommand({
      TableName: FRIENDS_TABLE,
      Key: { userId, friendId },
      UpdateExpression: "SET pinned = :pinned",
      ExpressionAttributeValues: { ":pinned": pinned },
    }));

    res.json({ ok: true });
  } catch (err) {
    console.error("Pin friend error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

router.delete("/:friendId", async (req, res) => {
  try {
    const { userId } = (req as any).user as JWTPayload;
    const { friendId } = req.params;

    await removeFriend(userId, friendId);
    await removeFriend(friendId, userId);

    res.json({ message: "Friend removed" });
  } catch (err) {
    console.error("Remove friend error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

router.post("/block", async (req, res) => {
  try {
    const { userId } = (req as any).user as JWTPayload;
    const { targetUserId } = req.body;
    if (!targetUserId) { res.status(400).json({ error: "targetUserId required" }); return; }
    if (targetUserId === userId) { res.status(400).json({ error: "Cannot block yourself" }); return; }

    await db.send(new PutCommand({
      TableName: BLOCKS_TABLE,
      Item: { userId, blockedId: targetUserId, createdAt: new Date().toISOString() },
    }));

    await removeFriend(userId, targetUserId).catch(() => {});
    await removeFriend(targetUserId, userId).catch(() => {});

    res.json({ ok: true });
  } catch (err) {
    console.error("Block error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

router.delete("/block/:targetUserId", async (req, res) => {
  try {
    const { userId } = (req as any).user as JWTPayload;
    const { targetUserId } = req.params;
    await db.send(new DeleteCommand({ TableName: BLOCKS_TABLE, Key: { userId, blockedId: targetUserId } }));
    res.json({ ok: true });
  } catch (err) {
    console.error("Unblock error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

router.get("/blocked", async (req, res) => {
  try {
    const { userId } = (req as any).user as JWTPayload;
    const result = await db.send(new QueryCommand({
      TableName: BLOCKS_TABLE,
      KeyConditionExpression: "userId = :uid",
      ExpressionAttributeValues: { ":uid": userId },
    }));

    const items = (result.Items || []) as any[];
    const users = await getUserSummaries(items.map(i => i.blockedId), ["username"]);
    const blocked = items.map((item: any) => ({
      userId: item.blockedId,
      username: users.get(item.blockedId)?.username || "Unknown",
      createdAt: item.createdAt,
    }));

    res.json({ blocked });
  } catch (err) {
    console.error("List blocked error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

export default router;
