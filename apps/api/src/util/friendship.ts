/**
 * Can `senderId` drop a file into `recipientId`'s inbox?
 *
 * The desktop auto-downloads whatever lands in a user's offline queue, so
 * the queue must only accept files from people the recipient actually
 * accepted as a friend. A friendship is stored as two rows in the friends
 * table ({userId: a, friendId: b} and {userId: b, friendId: a}); both must
 * be "accepted" (a half-accepted or one-sided row is a pending request, or
 * a leftover from a removal). Blocks (either direction) always win.
 *
 * One BatchGetItem across both tables (4 keys) instead of four GetItems:
 * this runs on every send.
 */
import { BatchGetCommand } from "@aws-sdk/lib-dynamodb";
import { db, FRIENDS_TABLE } from "../db.js";

const BLOCKS_TABLE = "vorp-blocks";

export async function areAcceptedFriends(a: string, b: string): Promise<boolean> {
  const rel = await relationship(a, b);
  return rel.friends && !rel.blocked;
}

/** Throws only on DynamoDB failure. Self is never a "friend". */
export async function relationship(a: string, b: string): Promise<{ friends: boolean; blocked: boolean }> {
  if (!a || !b || typeof a !== "string" || typeof b !== "string" || a === b) {
    return { friends: false, blocked: false };
  }
  let request: Record<string, any> = {
    [FRIENDS_TABLE]: {
      Keys: [{ userId: a, friendId: b }, { userId: b, friendId: a }],
      ProjectionExpression: "userId, friendId, #s",
      ExpressionAttributeNames: { "#s": "status" },
    },
    [BLOCKS_TABLE]: {
      Keys: [{ userId: a, blockedId: b }, { userId: b, blockedId: a }],
      ProjectionExpression: "userId, blockedId",
    },
  };
  const friendRows: any[] = [];
  const blockRows: any[] = [];
  for (let attempt = 0; attempt < 5 && Object.keys(request).length > 0; attempt++) {
    if (attempt > 0) await new Promise(r => setTimeout(r, 50 * 2 ** attempt));
    const r = await db.send(new BatchGetCommand({ RequestItems: request }));
    friendRows.push(...(r.Responses?.[FRIENDS_TABLE] || []));
    blockRows.push(...(r.Responses?.[BLOCKS_TABLE] || []));
    request = (r.UnprocessedKeys as Record<string, any>) || {};
  }
  if (Object.keys(request).length > 0) {
    // Couldn't read everything: fail closed.
    throw new Error("friendship lookup incomplete");
  }
  const ab = friendRows.find(f => f.userId === a && f.friendId === b);
  const ba = friendRows.find(f => f.userId === b && f.friendId === a);
  return {
    friends: ab?.status === "accepted" && ba?.status === "accepted",
    blocked: blockRows.length > 0,
  };
}
