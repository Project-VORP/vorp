import { PutCommand, DeleteCommand } from "@aws-sdk/lib-dynamodb";
import { db, getUsersByUsername } from "../db.js";
import { ensureTable } from "./ensureTable.js";
import { putUsernamePrefix, deleteUsernamePrefix } from "./usernamePrefix.js";

/**
 * Atomic username uniqueness.
 *
 * vorp-users is keyed by userId and `username` only lives on a GSI, which is
 * eventually consistent and can't carry a uniqueness constraint — two
 * sign-ups racing (or any sign-up path that forgot to check) could both get
 * the same name. Every claim now writes a `username#<lowercased>` item to a
 * small reservations table with attribute_not_exists, so exactly one claimer
 * wins no matter how requests interleave.
 *
 * Accounts created before this existed have no reservation item; their only
 * record is the username-index, so the index is checked first. (Those rows are
 * old, so index lag doesn't matter for them; new rows are covered by the
 * conditional put.)
 *
 * Use from: /auth/register, /auth/set-username and the admin rename.
 */
export const RESERVATIONS_TABLE = process.env.RESERVATIONS_TABLE || "vorp-reservations";

function ensureReservationsTable(): Promise<void> {
  return ensureTable({
    TableName: RESERVATIONS_TABLE,
    BillingMode: "PAY_PER_REQUEST",
    AttributeDefinitions: [{ AttributeName: "id", AttributeType: "S" }],
    KeySchema: [{ AttributeName: "id", KeyType: "HASH" }],
  });
}

const resKey = (username: string) => `username#${username.trim().toLowerCase()}`;

/**
 * Claim `username` for `userId`. Returns false if another account already has
 * it. Re-claiming a name you already hold is a no-op success.
 */
export async function reserveUsername(username: string, userId: string): Promise<boolean> {
  const lower = username.trim().toLowerCase();
  if (!lower) return false;
  const holders = await getUsersByUsername(lower);
  if (holders.some(u => u.userId !== userId)) return false;
  await ensureReservationsTable();
  try {
    await db.send(new PutCommand({
      TableName: RESERVATIONS_TABLE,
      Item: { id: resKey(lower), userId, createdAt: new Date().toISOString() },
      ConditionExpression: "attribute_not_exists(id) OR userId = :uid",
      ExpressionAttributeValues: { ":uid": userId },
    }));
    // Search prefix row (best effort, never throws). Released together with
    // the reservation, so failed sign-ups and renames clean it up too.
    await putUsernamePrefix(lower, userId);
    return true;
  } catch (e: any) {
    if (e?.name === "ConditionalCheckFailedException") return false;
    throw e;
  }
}

/** Free a name this account held (after a rename, or a failed sign-up).
 *  Only deletes the reservation if it's actually ours. Never throws. */
export async function releaseUsername(username: string | undefined, userId: string): Promise<void> {
  if (!username) return;
  await deleteUsernamePrefix(username, userId);
  try {
    await ensureReservationsTable();
    await db.send(new DeleteCommand({
      TableName: RESERVATIONS_TABLE,
      Key: { id: resKey(username) },
      ConditionExpression: "userId = :uid",
      ExpressionAttributeValues: { ":uid": userId },
    }));
  } catch (e: any) {
    if (e?.name !== "ConditionalCheckFailedException") {
      console.warn("[usernames] release failed:", e?.name || e);
    }
  }
}
