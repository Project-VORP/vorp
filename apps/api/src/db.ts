import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DynamoDBDocumentClient,
  PutCommand,
  GetCommand,
  QueryCommand,
  DeleteCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import { FetchHttpHandler } from "@smithy/fetch-http-handler";

// IMPORTANT (Cloudflare Workers): force the SDK onto the native `fetch` HTTP
// handler. With nodejs_compat the SDK otherwise picks Node's https handler,
// which on Workers is slow + unreliable — DynamoDB calls were taking 7–35 s and
// timing out, breaking login and the friends list. fetch is native on Workers
// (and global on Node 18+), so this is correct on both. `maxAttempts` + a short
// `requestTimeout` make a bad call fail fast instead of hanging on retries.
const client = new DynamoDBClient({
  region: process.env.VORP_AWS_REGION || process.env.AWS_REGION || "us-east-1",
  ...(process.env.VORP_AWS_KEY_ID && {
    credentials: {
      accessKeyId: process.env.VORP_AWS_KEY_ID,
      secretAccessKey: process.env.VORP_AWS_SECRET || "",
    },
  }),
  maxAttempts: 3,
  requestHandler: new FetchHttpHandler({ requestTimeout: 6000 }),
});

export const db = DynamoDBDocumentClient.from(client);
// Raw client exposed for table-management commands (CreateTable etc.).
// The DocumentClient wrapper is enough for normal item ops.
export const rawDb = client;

// Table names
export const USERS_TABLE = process.env.USERS_TABLE || "vorp-users";
export const FRIENDS_TABLE = process.env.FRIENDS_TABLE || "vorp-friends";
export const TRANSFERS_TABLE = process.env.TRANSFERS_TABLE || "vorp-transfers";
export const CODES_TABLE = process.env.CODES_TABLE || "vorp-codes";

// --- Users ---

export interface User {
  userId: string;
  email: string;
  username: string;
  passwordHash: string;
  /** Bumped on password change/reset; older session tokens are refused. */
  tokenVersion?: number;
  /** true once the address was proven (emailed code, or Google said it's
   *  verified). Absent = unknown (older accounts); nothing sets it false. */
  emailVerified?: boolean;
  usageBytes: number;
  /** Bytes this person has uploaded to the AI's file store (workspaces). */
  aiStorageBytes?: number;
  bio?: string;
  profilePicUrl?: string;
  searchable?: boolean;
  createdAt: string;
  disabled?: boolean;
  /** Developer mode — unlocks transfer logs + dev tools. Granted manually
   *  (set true on the user record) after reviewing an access request. */
  developer?: boolean;
  /** SHA-256 hex of the active OTP (if any). Set by /auth/otp/request,
   *  cleared on successful verify or expiry. Stored as a hash so the
   *  raw 6-digit code isn't at rest in DynamoDB. */
  otpHash?: string;
  /** Unix ms when the OTP expires. Reads ignore otpHash past this. */
  otpExpiresAt?: number;
  /** What the OTP is good for — "login" issues a JWT, "reset" lets
   *  the holder set a new password. */
  otpPurpose?: "login" | "reset";
  /** Count of failed verifies for the current OTP. Locks the OTP at 5
   *  so a brute-force attacker can't enumerate 1,000,000 codes. */
  otpAttempts?: number;
  /** Unix ms of the last OTP request. Used to rate-limit resends. */
  otpRequestedAt?: number;
  /** Unix ms of the last self-rename (cooldown enforced in
   *  /auth/set-username; admin renames don't touch this). */
  lastUsernameChangeAt?: number;
  /** Base32-encoded TOTP secret. Present only if the user enrolled in
   *  2FA. Treat as a credential — never log it, never return it after
   *  the initial enrollment QR is shown. */
  totpSecret?: string;
  /** True once the user confirmed enrollment by submitting a valid code.
   *  /auth/login gates the 2FA prompt on this so a half-finished
   *  enrollment never locks anyone out. */
  totpEnabled?: boolean;
  /** SHA-256 hashes of the user's one-time backup codes. A successful
   *  use of any code splices it out of the list. Empty list = used
   *  them all; user has to re-enroll if they lose their authenticator. */
  totpBackupHashes?: string[];
  /** WebAuthn credentials the user enrolled. Each entry is a public
   *  key + credentialId issued during /auth/passkey/register/finish.
   *  Sign-in finds the user by looking up credentialId across all
   *  user records (via passkey-credid-index GSI on vorp-users) and
   *  verifies the assertion against the stored publicKey. */
  passkeys?: PasskeyCredential[];
}

export interface PasskeyCredential {
  /** Base64URL-encoded credential ID returned by the authenticator. */
  credentialId: string;
  /** Base64URL-encoded COSE public key. */
  publicKey: string;
  /** Monotonic counter; we update it on each successful verify so a
   *  cloned authenticator submitting a stale counter is detected. */
  signCount: number;
  /** Transports the authenticator advertises (usb, nfc, ble, internal,
   *  hybrid). The browser uses this to nudge the user to the right
   *  device on subsequent sign-ins. */
  transports?: string[];
  /** Optional human label so users can see "Aditya's iPhone" in a
   *  future passkey-management UI. Trimmed UA fingerprint for v1. */
  label?: string;
  /** Unix ms when this passkey was first registered. */
  createdAt: number;
}

export async function createUser(user: User) {
  await db.send(
    new PutCommand({
      TableName: USERS_TABLE,
      Item: user,
      ConditionExpression: "attribute_not_exists(userId)",
    })
  );
}

export async function getUserById(userId: string): Promise<User | null> {
  const result = await db.send(
    new GetCommand({ TableName: USERS_TABLE, Key: { userId } })
  );
  return (result.Item as User) || null;
}

export async function getUserByEmail(email: string): Promise<User | null> {
  // Accounts are stored with a lowercased email. Look that up first; fall
  // back to the exact string for older rows created with mixed case (early
  // Google / email-code sign-ups) so those people can still sign in.
  const raw = String(email ?? "").trim();
  const lower = raw.toLowerCase();
  const byEmail = async (e: string) => {
    const result = await db.send(
      new QueryCommand({
        TableName: USERS_TABLE,
        IndexName: "email-index",
        KeyConditionExpression: "email = :email",
        ExpressionAttributeValues: { ":email": e },
      })
    );
    return oldestUser(result.Items as User[] | undefined);
  };
  if (!lower) return null;
  return (await byEmail(lower)) || (raw !== lower ? await byEmail(raw) : null);
}

export async function getUserByUsername(username: string): Promise<User | null> {
  const result = await db.send(
    new QueryCommand({
      TableName: USERS_TABLE,
      IndexName: "username-index",
      KeyConditionExpression: "username = :username",
      ExpressionAttributeValues: { ":username": username },
    })
  );
  return oldestUser(result.Items as User[] | undefined);
}

/** GSI queries return matching rows in no guaranteed order. If historical
 *  duplicates exist (same email/username on several rows), always resolve to
 *  the OLDEST account so lookups are deterministic. Rows with no createdAt
 *  predate the field, so they sort first; ties break on userId. */
function byAge(a: User, b: User): number {
  const ca = String(a.createdAt || ""), cb = String(b.createdAt || "");
  if (ca !== cb) return ca < cb ? -1 : 1;
  return a.userId < b.userId ? -1 : a.userId > b.userId ? 1 : 0;
}
function oldestUser(items: User[] | undefined): User | null {
  if (!items || items.length === 0) return null;
  if (items.length === 1) return items[0];
  return items.slice().sort(byAge)[0];
}

export async function updateUserUsage(userId: string, addBytes: number) {
  // Callers pass client-supplied sizes; a NaN/Infinity/string here either
  // 500s inside DynamoDB or (negative) silently rewinds the meter. Refunds
  // (negative) are legitimate, so only reject non-finite values.
  if (typeof addBytes !== "number" || !Number.isFinite(addBytes)) {
    throw new Error(`updateUserUsage: invalid byte count ${String(addBytes)}`);
  }
  await db.send(
    new UpdateCommand({
      TableName: USERS_TABLE,
      Key: { userId },
      // if_not_exists: rows created without usageBytes made the plain
      // `usageBytes + :bytes` fail with a ValidationException.
      UpdateExpression: "SET usageBytes = if_not_exists(usageBytes, :zero) + :bytes",
      ExpressionAttributeValues: { ":bytes": Math.round(addBytes), ":zero": 0 },
    })
  );
}

/** Set a new password AND bump tokenVersion, which signs out every session
 *  issued before this call (see authMiddleware). Returns the new version so
 *  the caller can hand the current device a fresh token. */
export async function updatePasswordHash(userId: string, passwordHash: string): Promise<number> {
  const r = await db.send(
    new UpdateCommand({
      TableName: USERS_TABLE,
      Key: { userId },
      UpdateExpression: "SET passwordHash = :hash ADD tokenVersion :one",
      ExpressionAttributeValues: { ":hash": passwordHash, ":one": 1 },
      ReturnValues: "UPDATED_NEW",
    })
  );
  return Number(r.Attributes?.tokenVersion) || 0;
}

/** Bump tokenVersion alone, signing out every session issued before this
 *  call (2FA on/off, passkey removed). Same atomic ADD as updatePasswordHash.
 *  Returns the new version so the caller can hand the current device a
 *  fresh token. */
export async function bumpTokenVersion(userId: string): Promise<number> {
  const r = await db.send(
    new UpdateCommand({
      TableName: USERS_TABLE,
      Key: { userId },
      UpdateExpression: "ADD tokenVersion :one",
      ConditionExpression: "attribute_exists(userId)",
      ExpressionAttributeValues: { ":one": 1 },
      ReturnValues: "UPDATED_NEW",
    })
  );
  return Number(r.Attributes?.tokenVersion) || 0;
}

/** Record that this account's email address has been proven (emailed code
 *  or a Google-verified address). Only ever sets true. Never throws: a
 *  failure here must not break the sign-in that proved it. */
export async function markEmailVerified(userId: string): Promise<void> {
  try {
    await db.send(
      new UpdateCommand({
        TableName: USERS_TABLE,
        Key: { userId },
        UpdateExpression: "SET emailVerified = :t",
        ConditionExpression: "attribute_exists(userId)",
        ExpressionAttributeValues: { ":t": true },
      })
    );
  } catch (e: any) {
    if (e?.name !== "ConditionalCheckFailedException") {
      console.warn("[db] markEmailVerified failed:", e?.name || e);
    }
  }
}

export async function updateUsername(userId: string, username: string) {
  await db.send(
    new UpdateCommand({
      TableName: USERS_TABLE,
      Key: { userId },
      UpdateExpression: "SET username = :username, lastUsernameChangeAt = :now",
      ExpressionAttributeValues: { ":username": username, ":now": Date.now() },
    })
  );
}

/** Store a fresh OTP for a user. Overwrites any previous one — there's
 *  always at most one active code per account. */
export async function setOtpForUser(
  userId: string,
  otpHash: string,
  expiresAt: number,
  purpose: "login" | "reset",
  requestedAt: number,
) {
  await db.send(
    new UpdateCommand({
      TableName: USERS_TABLE,
      Key: { userId },
      UpdateExpression: "SET otpHash = :h, otpExpiresAt = :e, otpPurpose = :p, otpAttempts = :a, otpRequestedAt = :r",
      ExpressionAttributeValues: { ":h": otpHash, ":e": expiresAt, ":p": purpose, ":a": 0, ":r": requestedAt },
    })
  );
}

/** Wipe the OTP fields after a successful verify (or admin cleanup). */
export async function clearOtpForUser(userId: string) {
  await db.send(
    new UpdateCommand({
      TableName: USERS_TABLE,
      Key: { userId },
      UpdateExpression: "REMOVE otpHash, otpExpiresAt, otpPurpose, otpAttempts",
    })
  );
}

/** Bump the failed-verify counter. Called on each bad code attempt;
 *  the route locks the OTP at 5 attempts. */
export async function bumpOtpAttempts(userId: string) {
  await db.send(
    new UpdateCommand({
      TableName: USERS_TABLE,
      Key: { userId },
      UpdateExpression: "ADD otpAttempts :one",
      ExpressionAttributeValues: { ":one": 1 },
    })
  );
}

export async function addPasskeyForUser(userId: string, cred: PasskeyCredential) {
  // Append to the user's passkey list. DynamoDB list_append needs a
  // default for the case when the attribute doesn't exist yet (new
  // enrollment on a user who has none). if_not_exists handles that.
  await db.send(
    new UpdateCommand({
      TableName: USERS_TABLE,
      Key: { userId },
      UpdateExpression: "SET passkeys = list_append(if_not_exists(passkeys, :empty), :one)",
      ExpressionAttributeValues: { ":empty": [], ":one": [cred] },
    })
  );
}

/** Replace the passkey list (e.g. after bumping signCount on a
 *  successful sign-in, or after the user revokes one). */
export async function setPasskeysForUser(userId: string, passkeys: PasskeyCredential[]) {
  await db.send(
    new UpdateCommand({
      TableName: USERS_TABLE,
      Key: { userId },
      UpdateExpression: "SET passkeys = :p",
      ExpressionAttributeValues: { ":p": passkeys },
    })
  );
}

/** Stash a candidate TOTP secret on the user record before confirmation.
 *  totpEnabled stays false until /auth/2fa/confirm succeeds — until then
 *  /auth/login ignores the secret and lets the user in without a code.
 *  Calling this again before confirmation rotates the candidate. */
export async function setTotpCandidate(userId: string, secret: string) {
  await db.send(
    new UpdateCommand({
      TableName: USERS_TABLE,
      Key: { userId },
      UpdateExpression: "SET totpSecret = :s, totpEnabled = :off",
      ExpressionAttributeValues: { ":s": secret, ":off": false },
    })
  );
}

/** Flip 2FA on and store the freshly-generated backup-code hashes. Called
 *  from /auth/2fa/confirm after the user proves they have the secret in
 *  their authenticator. */
export async function enableTotp(userId: string, backupHashes: string[]) {
  await db.send(
    new UpdateCommand({
      TableName: USERS_TABLE,
      Key: { userId },
      UpdateExpression: "SET totpEnabled = :on, totpBackupHashes = :h",
      ExpressionAttributeValues: { ":on": true, ":h": backupHashes },
    })
  );
}

/** Disable 2FA and wipe the secret + backup codes. */
export async function disableTotp(userId: string) {
  await db.send(
    new UpdateCommand({
      TableName: USERS_TABLE,
      Key: { userId },
      UpdateExpression: "REMOVE totpSecret, totpEnabled, totpBackupHashes",
    })
  );
}

/** Replace the backup-code hash list after consuming one. */
export async function setTotpBackupHashes(userId: string, hashes: string[]) {
  await db.send(
    new UpdateCommand({
      TableName: USERS_TABLE,
      Key: { userId },
      UpdateExpression: "SET totpBackupHashes = :h",
      ExpressionAttributeValues: { ":h": hashes },
    })
  );
}

/** Admin rename — does NOT bump lastUsernameChangeAt, so the user's
 *  self-rename rate-limit clock keeps running from whenever they last
 *  changed it themselves. */
export async function updateUsernameAdmin(userId: string, username: string) {
  await db.send(
    new UpdateCommand({
      TableName: USERS_TABLE,
      Key: { userId },
      UpdateExpression: "SET username = :username",
      ExpressionAttributeValues: { ":username": username },
    })
  );
}

export async function updateProfile(userId: string, updates: { bio?: string; profilePicUrl?: string; searchable?: boolean }) {
  const exprs: string[] = [];
  const values: Record<string, any> = {};
  if (updates.bio !== undefined) {
    exprs.push("bio = :bio");
    values[":bio"] = updates.bio;
  }
  if (updates.profilePicUrl !== undefined) {
    exprs.push("profilePicUrl = :pic");
    values[":pic"] = updates.profilePicUrl;
  }
  if (updates.searchable !== undefined) {
    exprs.push("searchable = :searchable");
    values[":searchable"] = updates.searchable;
  }
  if (exprs.length === 0) return;
  await db.send(
    new UpdateCommand({
      TableName: USERS_TABLE,
      Key: { userId },
      UpdateExpression: "SET " + exprs.join(", "),
      ExpressionAttributeValues: values,
    })
  );
}

export async function getUsersByUsername(username: string): Promise<User[]> {
  const result = await db.send(
    new QueryCommand({
      TableName: USERS_TABLE,
      IndexName: "username-index",
      KeyConditionExpression: "username = :username",
      ExpressionAttributeValues: { ":username": username },
    })
  );
  return ((result.Items as User[]) || []).slice().sort(byAge); // oldest first
}

// --- Friends ---

export interface FriendRecord {
  userId: string;
  friendId: string;
  status: "outgoing" | "incoming" | "accepted";
  createdAt: string;
}

export async function addFriend(record: FriendRecord) {
  await db.send(
    new PutCommand({ TableName: FRIENDS_TABLE, Item: record })
  );
}

export async function getFriends(userId: string): Promise<FriendRecord[]> {
  const result = await db.send(
    new QueryCommand({
      TableName: FRIENDS_TABLE,
      KeyConditionExpression: "userId = :uid",
      ExpressionAttributeValues: { ":uid": userId },
    })
  );
  return (result.Items as FriendRecord[]) || [];
}

export async function getFriendRecord(
  userId: string,
  friendId: string
): Promise<FriendRecord | null> {
  const result = await db.send(
    new GetCommand({
      TableName: FRIENDS_TABLE,
      Key: { userId, friendId },
    })
  );
  return (result.Item as FriendRecord) || null;
}

export async function updateFriendStatus(
  userId: string,
  friendId: string,
  status: "accepted"
) {
  await db.send(
    new UpdateCommand({
      TableName: FRIENDS_TABLE,
      Key: { userId, friendId },
      UpdateExpression: "SET #status = :status",
      ExpressionAttributeNames: { "#status": "status" },
      ExpressionAttributeValues: { ":status": status },
    })
  );
}

export async function removeFriend(userId: string, friendId: string) {
  await db.send(
    new DeleteCommand({
      TableName: FRIENDS_TABLE,
      Key: { userId, friendId },
    })
  );
}

// --- Transfers (stats) ---

export interface TransferRecord {
  transferId: string;
  senderId: string;
  senderUsername?: string | null;
  receiverId: string | null;
  receiverUsername?: string | null;
  fileName: string;
  fileSize: number;
  direction?: "sent" | "received";
  createdAt: string;
  ttl?: number;
  /** userIds who removed this row from their own history view. */
  hiddenFor?: string[];
}

export async function recordTransfer(record: TransferRecord) {
  // Rows with a receiverId also surface in THAT person's history (via
  // receiverId-index), where the app shows them as "received from <caller>".
  // A "received" row is the caller's own account of what someone sent them,
  // so storing the sender as receiverId let any friend plant fake entries
  // in the other person's history (and double-listed real ones, since the
  // sender records their own "sent" row). Keep the other party for the
  // caller's view under `peerId`, off the index.
  const item: Record<string, unknown> = { ...record };
  if (record.direction === "received") {
    if (record.receiverId) item.peerId = record.receiverId;
    delete item.receiverId;
  }
  await db.send(
    new PutCommand({ TableName: TRANSFERS_TABLE, Item: item })
  );
}

export async function getTransfersByUser(userId: string): Promise<TransferRecord[]> {
  // Query both directions and merge — the user's "history" is everything
  // they were a party to, sent OR received. Two GSIs: senderId-index
  // and receiverId-index (added in v0.6.16). De-dup by transferId in
  // case a row ever has both fields equal (shouldn't, but defensive).
  // Each Query returns at most 1 MB, so follow LastEvaluatedKey (capped)
  // instead of silently cutting long histories off.
  const queryAll = async (indexName: string, field: string): Promise<TransferRecord[]> => {
    const out: TransferRecord[] = [];
    let startKey: Record<string, any> | undefined;
    let pages = 0;
    do {
      const r = await db.send(new QueryCommand({
        TableName: TRANSFERS_TABLE,
        IndexName: indexName,
        KeyConditionExpression: `${field} = :uid`,
        ExpressionAttributeValues: { ":uid": userId },
        ExclusiveStartKey: startKey,
      }));
      out.push(...((r.Items as TransferRecord[]) || []));
      startKey = r.LastEvaluatedKey;
      pages++;
    } while (startKey && pages < 20);
    return out;
  };
  const [sent, recv] = await Promise.all([
    queryAll("senderId-index", "senderId"),
    queryAll("receiverId-index", "receiverId").catch(() => [] as TransferRecord[]),
  ]);
  const seen = new Set<string>();
  const merged: TransferRecord[] = [];
  for (const t of [...sent, ...recv]) {
    if (seen.has(t.transferId)) continue;
    seen.add(t.transferId);
    // Rows the user cleared from their own history (see hideTransferFor).
    if (Array.isArray(t.hiddenFor) && t.hiddenFor.includes(userId)) continue;
    merged.push(t);
  }
  return merged;
}

/** Hide a history row for ONE user. Rows are shared by both parties, so
 *  clearing your history must not delete the other person's copy. Stored
 *  as a list attribute; list_append is atomic so two parties hiding the
 *  same row at once don't clobber each other. */
export async function hideTransferFor(transferId: string, userId: string): Promise<void> {
  try {
    await db.send(new UpdateCommand({
      TableName: TRANSFERS_TABLE,
      Key: { transferId },
      UpdateExpression: "SET hiddenFor = list_append(if_not_exists(hiddenFor, :empty), :me)",
      // Skip if already hidden for this user, or if the row is gone.
      ConditionExpression: "attribute_exists(transferId) AND NOT contains(hiddenFor, :uid)",
      ExpressionAttributeValues: { ":empty": [], ":me": [userId], ":uid": userId },
    }));
  } catch (e: any) {
    if (e?.name !== "ConditionalCheckFailedException") throw e;
  }
}

// ─── Auth Codes ─────────────────────────────────────────────────────────────

export interface AuthCode {
  email: string;
  code: string;
  expiresAt: number;
  createdAt: string;
}

export async function saveAuthCode(email: string, code: string, expiresAt: number) {
  await db.send(
    new PutCommand({
      TableName: CODES_TABLE,
      Item: { email, code, expiresAt, createdAt: new Date().toISOString() },
    })
  );
}

export async function getAuthCode(email: string): Promise<AuthCode | null> {
  const result = await db.send(
    new GetCommand({ TableName: CODES_TABLE, Key: { email } })
  );
  return (result.Item as AuthCode) || null;
}

export async function deleteAuthCode(email: string) {
  await db.send(
    new DeleteCommand({ TableName: CODES_TABLE, Key: { email } })
  );
}
