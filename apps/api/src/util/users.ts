/**
 * Lightweight, read-only user lookups for lists (friends, blocked, presence).
 *
 * getUserById reads the whole row. Calling it once per friend made
 * GET /friends fire N GetItems per request. These helpers do one
 * BatchGetItem per 100 users with a projection and never write.
 */
import { USERS_TABLE } from "../db.js";
import { batchGetAll } from "./dynamo.js";

export interface UserSummary {
  userId: string;
  username?: string;
  email?: string;
  profilePicUrl?: string;
  lastSeen?: number;
}

export async function getUserSummaries(
  userIds: string[],
  fields: Array<"username" | "email" | "profilePicUrl" | "lastSeen"> = ["username"],
): Promise<Map<string, UserSummary>> {
  const ids = [...new Set(userIds.filter(id => typeof id === "string" && id))];
  const map = new Map<string, UserSummary>();
  if (ids.length === 0) return map;
  const names: Record<string, string> = { "#uid": "userId" };
  const proj = ["#uid"];
  fields.forEach((f, i) => { names[`#f${i}`] = f; proj.push(`#f${i}`); });
  const items = await batchGetAll<UserSummary>(
    USERS_TABLE,
    ids.map(userId => ({ userId })),
    { projection: proj.join(", "), names },
  );
  for (const it of items) map.set(it.userId, it);
  return map;
}
