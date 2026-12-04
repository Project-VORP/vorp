import { Router } from "express";
import { db } from "../db.js";
import { PutCommand, UpdateCommand, DeleteCommand } from "@aws-sdk/lib-dynamodb";

const router = Router();
const TABLE = process.env.SIGNAL_TABLE || "vorp-signal";
const TTL_SEC = 600; // 10 min

function ttl() {
  return Math.floor(Date.now() / 1000) + TTL_SEC;
}

// Create a room
router.post("/room", async (req, res) => {
  const { roomId } = req.body;
  if (!roomId) { res.status(400).json({ error: "roomId required" }); return; }
  try {
    await db.send(new PutCommand({
      TableName: TABLE,
      Item: {
        roomId,
        hasReceiver: false,
        senderMsgs: [],   // messages queued for sender
        receiverMsgs: [],  // messages queued for receiver
        ttl: ttl(),
      },
      ConditionExpression: "attribute_not_exists(roomId)",
    }));
    res.json({ roomId });
  } catch (err: any) {
    if (err.name === "ConditionalCheckFailedException") {
      res.status(409).json({ error: "Room already exists" });
    } else {
      console.error("Create room error:", err);
      res.status(500).json({ error: "Internal server error" });
    }
  }
});

// Join a room
router.post("/room/:roomId/join", async (req, res) => {
  try {
    await db.send(new UpdateCommand({
      TableName: TABLE,
      Key: { roomId: req.params.roomId },
      UpdateExpression: "SET hasReceiver = :t, senderMsgs = list_append(senderMsgs, :msg), #ttl = :ttl",
      ConditionExpression: "attribute_exists(roomId) AND hasReceiver = :f",
      ExpressionAttributeNames: { "#ttl": "ttl" },
      ExpressionAttributeValues: {
        ":t": true,
        ":f": false,
        ":msg": [{ type: "peer-joined" }],
        ":ttl": ttl(),
      },
    }));
    res.json({ roomId: req.params.roomId });
  } catch (err: any) {
    if (err.name === "ConditionalCheckFailedException") {
      res.status(404).json({ error: "Room not found or full" });
    } else {
      console.error("Join room error:", err);
      res.status(500).json({ error: "Internal server error" });
    }
  }
});

// Send a signaling message
router.post("/room/:roomId/send", async (req, res) => {
  const { role, message } = req.body;
  if (!role || !message) { res.status(400).json({ error: "role and message required" }); return; }
  const targetField = role === "sender" ? "receiverMsgs" : "senderMsgs";
  try {
    await db.send(new UpdateCommand({
      TableName: TABLE,
      Key: { roomId: req.params.roomId },
      UpdateExpression: `SET ${targetField} = list_append(${targetField}, :msg), #ttl = :ttl`,
      ExpressionAttributeNames: { "#ttl": "ttl" },
      ExpressionAttributeValues: { ":msg": [message], ":ttl": ttl() },
    }));
    res.json({ ok: true });
  } catch (err) {
    console.error("Send signal error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// Poll for messages — atomic read-and-clear
router.get("/room/:roomId/poll", async (req, res) => {
  const role = req.query.role as string;
  if (!role) { res.status(400).json({ error: "role query param required" }); return; }
  const field = role === "sender" ? "senderMsgs" : "receiverMsgs";
  try {
    // Read-and-clear in ONE conditional update. The old Get-then-Set lost
    // any message the peer appended between the two calls (an ICE
    // candidate or the answer itself), stalling the connection.
    let msgs: unknown[] = [];
    try {
      const result = await db.send(new UpdateCommand({
        TableName: TABLE,
        Key: { roomId: req.params.roomId },
        UpdateExpression: `SET ${field} = :empty`,
        ConditionExpression: "attribute_exists(roomId)",
        ExpressionAttributeValues: { ":empty": [] },
        ReturnValues: "UPDATED_OLD",
      }));
      msgs = (result.Attributes?.[field] as unknown[]) || [];
    } catch (e: any) {
      if (e?.name === "ConditionalCheckFailedException") { res.json({ messages: [] }); return; }
      throw e;
    }
    res.json({ messages: msgs });
  } catch (err) {
    console.error("Poll error:", err);
    res.json({ messages: [] });
  }
});

// Delete room
router.delete("/room/:roomId", async (req, res) => {
  try {
    await db.send(new DeleteCommand({ TableName: TABLE, Key: { roomId: req.params.roomId } }));
  } catch { /* ignore */ }
  res.json({ ok: true });
});

export default router;
