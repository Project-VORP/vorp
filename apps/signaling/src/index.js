import { createServer } from "http";
import { WebSocketServer, WebSocket } from "ws";

const PORT = parseInt(process.env.PORT || "8080", 10);
const NEARBY_METERS = 500; // temporarily wide for testing

const rooms = new Map();
const userRecords = new Map();
const flowRateLimit = new Map();
const MAX_FLOW_PER_MIN = 10;
const blockLists = new Map();

const server = createServer((req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  if (req.url === "/health") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ status: "ok", rooms: rooms.size, users: userRecords.size }));
  } else {
    res.writeHead(404);
    res.end();
  }
});

const wss = new WebSocketServer({ server });

server.listen(PORT, () => {
  console.log(`Signaling server running on port ${PORT}`);
});

function sendTo(ws, msg) {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(msg));
  }
}

function distanceMeters(lat1, lng1, lat2, lng2) {
  const R = 6_371_000;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function checkRateLimit(userId) {
  const now = Date.now();
  const entry = flowRateLimit.get(userId);
  if (!entry || now > entry.resetAt) {
    flowRateLimit.set(userId, { count: 1, resetAt: now + 60_000 });
    return true;
  }
  if (entry.count >= MAX_FLOW_PER_MIN) return false;
  entry.count++;
  return true;
}

wss.on("connection", (ws) => {
  let currentRoom = null;
  let registeredUserId = null;

  ws.on("message", (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      sendTo(ws, { type: "error", message: "Invalid JSON" });
      return;
    }

    switch (msg.type) {

      case "register": {
        const { userId, username, discovery, friendIds, lat, lng } = msg;
        if (!userId) { sendTo(ws, { type: "error", message: "userId required" }); return; }

        const existing = userRecords.get(userId);
        if (existing && existing.ws !== ws && existing.ws.readyState === WebSocket.OPEN) {
          sendTo(existing.ws, { type: "evicted" });
          existing.ws.close();
        }

        registeredUserId = userId;
        userRecords.set(userId, {
          ws,
          username: username || "Unknown",
          discovery: discovery || "everyone",
          friendIds: new Set(Array.isArray(friendIds) ? friendIds : []),
          lat: typeof lat === "number" ? lat : null,
          lng: typeof lng === "number" ? lng : null,
        });

        sendTo(ws, { type: "registered", userId });
        break;
      }

      case "get-nearby": {
        if (!registeredUserId) { sendTo(ws, { type: "error", message: "Not registered" }); return; }
        const me = userRecords.get(registeredUserId);
        if (!me) break;

        if (me.lat === null || me.lng === null) {
          sendTo(ws, { type: "nearby-users", users: [], noLocation: true });
          break;
        }

        const nearby = [];
        for (const [uid, record] of userRecords) {
          if (uid === registeredUserId) continue;
          if (record.ws.readyState !== WebSocket.OPEN) continue;
          if (record.discovery === "hidden") continue;
          if (record.lat === null || record.lng === null) continue;
          if (distanceMeters(me.lat, me.lng, record.lat, record.lng) > NEARBY_METERS) continue;
          if (record.discovery === "connections" && !record.friendIds.has(registeredUserId)) continue;
          if (blockLists.get(registeredUserId)?.has(uid)) continue;
          nearby.push({ userId: uid, username: record.username });
        }

        sendTo(ws, { type: "nearby-users", users: nearby });
        break;
      }

      case "flow-request": {
        const { toUserId, roomId, senderName, senderId, fileName, fileSize, mimeType } = msg;
        if (!toUserId || !roomId) { sendTo(ws, { type: "error", message: "toUserId and roomId required" }); return; }
        if (!registeredUserId) { sendTo(ws, { type: "error", message: "Not registered" }); return; }

        if (!checkRateLimit(registeredUserId)) {
          sendTo(ws, { type: "flow-error", reason: "rate-limited", message: "Too many requests. Slow down." });
          return;
        }

        const receiverRecord = userRecords.get(toUserId);
        if (!receiverRecord || receiverRecord.ws.readyState !== WebSocket.OPEN) {
          sendTo(ws, { type: "flow-error", reason: "offline", message: "User is offline" });
          return;
        }

        if (blockLists.get(toUserId)?.has(registeredUserId)) {
          sendTo(ws, { type: "flow-error", reason: "blocked", message: "User unavailable" });
          return;
        }

        sendTo(receiverRecord.ws, { type: "flow-request", roomId, senderName, senderId, fileName, fileSize, mimeType });
        sendTo(ws, { type: "flow-delivered", roomId });
        break;
      }

      case "flow-accept": {
        const { toUserId, roomId } = msg;
        if (!toUserId || !roomId) return;
        const record = userRecords.get(toUserId);
        if (record) sendTo(record.ws, { type: "flow-accepted", roomId });
        break;
      }

      case "flow-decline": {
        const { toUserId, roomId } = msg;
        if (!toUserId || !roomId) return;
        const record = userRecords.get(toUserId);
        if (record) sendTo(record.ws, { type: "flow-declined", roomId });
        break;
      }

      case "flow-cancel": {
        const { toUserId, roomId } = msg;
        if (!toUserId || !roomId) return;
        const record = userRecords.get(toUserId);
        if (record) sendTo(record.ws, { type: "flow-cancelled", roomId });
        break;
      }

      case "flow-block": {
        const { targetUserId } = msg;
        if (!registeredUserId || !targetUserId) return;
        if (!blockLists.has(registeredUserId)) blockLists.set(registeredUserId, new Set());
        blockLists.get(registeredUserId).add(targetUserId);
        sendTo(ws, { type: "flow-blocked", targetUserId });
        break;
      }

      case "flow-unblock": {
        const { targetUserId } = msg;
        if (!registeredUserId || !targetUserId) return;
        blockLists.get(registeredUserId)?.delete(targetUserId);
        break;
      }

      case "create-room": {
        const roomId = msg.roomId;
        if (rooms.has(roomId)) { sendTo(ws, { type: "error", message: "Room already exists" }); return; }
        rooms.set(roomId, { sender: ws, receiver: null });
        currentRoom = roomId;
        sendTo(ws, { type: "room-created", roomId });
        break;
      }

      case "join-room": {
        const roomId = msg.roomId;
        const room = rooms.get(roomId);
        if (!room) { sendTo(ws, { type: "error", message: "Room not found" }); return; }
        if (room.receiver) { sendTo(ws, { type: "error", message: "Room is full" }); return; }
        room.receiver = ws;
        currentRoom = roomId;
        sendTo(room.sender, { type: "peer-joined" });
        sendTo(ws, { type: "room-joined", roomId });
        break;
      }

      case "offer":
      case "answer":
      case "ice-candidate": {
        if (!currentRoom) { sendTo(ws, { type: "error", message: "Not in a room" }); return; }
        const room = rooms.get(currentRoom);
        if (!room) return;
        const target = ws === room.sender ? room.receiver : room.sender;
        if (target && target.readyState === WebSocket.OPEN) target.send(JSON.stringify(msg));
        break;
      }

      case "ping":
        sendTo(ws, { type: "pong" });
        break;

      default:
        sendTo(ws, { type: "error", message: `Unknown message type: ${msg.type}` });
    }
  });

  ws.on("close", () => {
    if (registeredUserId && userRecords.get(registeredUserId)?.ws === ws) {
      userRecords.delete(registeredUserId);
    }
    if (currentRoom) {
      const room = rooms.get(currentRoom);
      if (room) {
        const other = ws === room.sender ? room.receiver : room.sender;
        if (other && other.readyState === WebSocket.OPEN) sendTo(other, { type: "peer-disconnected" });
        rooms.delete(currentRoom);
      }
    }
  });
});
