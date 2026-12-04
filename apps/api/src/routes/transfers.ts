import { Router } from "express";
import { v4 as uuid } from "uuid";
import { authMiddleware, type JWTPayload } from "../auth.js";
import { GetCommand, PutCommand } from "@aws-sdk/lib-dynamodb";
import { db, TRANSFERS_TABLE, recordTransfer, getTransfersByUser, updateUserUsage, getUserById, hideTransferFor } from "../db.js";
import { relationship } from "../util/friendship.js";
import { getUserSummaries } from "../util/users.js";
import { rateLimitPerUser } from "../middleware/rateLimit.js";

const router = Router();
router.use(authMiddleware);

/**
 * Record a transfer event. Both peers call this from their own side of a
 * P2P / drop-link transfer so the activity view can show sent + received.
 *
 *   direction = "sent"     — caller sent the file; receiverId is the recipient
 *   direction = "received" — caller received the file; receiverId is the sender
 *
 * Either way the row is keyed on senderId=caller so the senderId-index
 * query returns the caller's full history. The `direction` field tells us
 * which side they were on, and `otherUsername` holds the display name of
 * the other party.
 */
router.post("/", rateLimitPerUser({ capacity: 120, refillPerSec: 0.5, bucket: "transfers-record" }), async (req, res) => {
  try {
    const { userId } = (req as any).user as JWTPayload;
    const { fileName, fileSize, receiverId, direction } = req.body;

    if (!fileName || !fileSize) {
      res.status(400).json({ error: "fileName and fileSize required" });
      return;
    }
    // fileSize is added straight onto the user's metered usage, so a
    // negative (or NaN) value used to wind the monthly counter backwards.
    const sizeNum = Number(fileSize);
    if (!Number.isFinite(sizeNum) || sizeNum <= 0 || typeof fileName !== "string" || fileName.length > 1024) {
      res.status(400).json({ error: "fileName must be text and fileSize a positive number" });
      return;
    }
    if (receiverId !== undefined && receiverId !== null && (typeof receiverId !== "string" || receiverId.length > 128)) {
      res.status(400).json({ error: "receiverId must be text" });
      return;
    }

    // Every row shows up in the OTHER party's history too (receiverId-index),
    // so anyone could inject rows into a stranger's history by naming them.
    // Transfers only happen between accepted friends; require that.
    if (receiverId && receiverId !== userId) {
      const rel = await relationship(userId, receiverId);
      if (!rel.friends || rel.blocked) {
        res.status(403).json({ error: "You can only record transfers with your friends." });
        return;
      }
    }

    const dir: "sent" | "received" = direction === "received" ? "received" : "sent";

    const self = await getUserById(userId);

    let otherUsername: string | null = null;
    if (receiverId) {
      const other = (await getUserSummaries([receiverId], ["username"])).get(receiverId);
      otherUsername = other?.username || null;
    }

    const transfer = {
      transferId: uuid(),
      senderId: userId,                          // index key = caller
      senderUsername: self?.username || null,
      receiverId: receiverId || null,            // the "other party" from caller's POV
      receiverUsername: otherUsername,
      fileName: fileName.replace(/[\u0000-\u001f\u007f]/g, "_").slice(0, 1024),
      fileSize: sizeNum,
      direction: dir,
      createdAt: new Date().toISOString(),
      ttl: Math.floor(Date.now() / 1000) + 30 * 24 * 60 * 60, // 30-day retention for activity
    };

    await recordTransfer(transfer);
    if (dir === "sent") await updateUserUsage(userId, transfer.fileSize);

    res.status(201).json(transfer);
  } catch (err) {
    console.error("Record transfer error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// "Clear history" marker. Clearing used to issue one UpdateItem per row
// (hundreds of subrequests for a long history). Instead we store ONE
// marker row per user holding the time they cleared; GET hides every row
// created at or before it. The marker lives in the transfers table under a
// key that can't collide with a uuid transferId and carries no senderId /
// receiverId, so it never shows up in either GSI.
const clearMarkerKey = (userId: string) => ({ transferId: `cleared#${userId}` });

async function getClearedAt(userId: string): Promise<string> {
  try {
    const r = await db.send(new GetCommand({ TableName: TRANSFERS_TABLE, Key: clearMarkerKey(userId) }));
    return typeof r.Item?.clearedAt === "string" ? r.Item.clearedAt : "";
  } catch (e) {
    console.warn("[transfers] clear marker read failed:", e);
    return "";
  }
}

router.get("/", async (req, res) => {
  try {
    const { userId } = (req as any).user as JWTPayload;
    const [transfers, clearedAt] = await Promise.all([getTransfersByUser(userId), getClearedAt(userId)]);
    const visible = clearedAt ? transfers.filter(t => String(t.createdAt) > clearedAt) : transfers;
    visible.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    res.json({ transfers: visible.map(({ hiddenFor: _h, ...t }) => t) });
  } catch (err) {
    console.error("List transfers error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// Clear ALL of the caller's history. Rows are shared by both parties, so
// nothing is deleted — the caller's clear marker just moves to "now", which
// hides everything up to this moment for them only. Rows still expire via
// TTL. One write, however long the history.
router.delete("/", async (req, res) => {
  try {
    const { userId } = (req as any).user as JWTPayload;
    const clearedAt = new Date().toISOString();
    await db.send(new PutCommand({
      TableName: TRANSFERS_TABLE,
      Item: { ...clearMarkerKey(userId), kind: "history-cleared", clearedAt },
    }));
    res.json({ ok: true, clearedAt });
  } catch (err) {
    console.error("Clear transfers error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// Remove a single history entry from the caller's view (only if they're a
// party to it). Hidden for the caller only — see above.
router.delete("/:transferId", async (req, res) => {
  try {
    const { userId } = (req as any).user as JWTPayload;
    const { transferId } = req.params;
    if (transferId.startsWith("cleared#")) { res.status(404).json({ error: "Not found" }); return; }
    const got = await db.send(new GetCommand({ TableName: TRANSFERS_TABLE, Key: { transferId } }));
    if (!got.Item) { res.json({ ok: true }); return; }
    if (got.Item.senderId !== userId && got.Item.receiverId !== userId) {
      res.status(403).json({ error: "Not authorized" });
      return;
    }
    await hideTransferFor(transferId, userId);
    res.json({ ok: true });
  } catch (err) {
    console.error("Delete transfer error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

export default router;