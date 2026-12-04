// Workspaces: a shared space for a few friends. Files on one side, one AI
// thread on the other. Everyone sees the same thread, and the AI can read
// every file that was added to the workspace.
//
// Files still travel peer to peer between members (the app does that). Here
// we only keep the file list, and for files the AI can read we keep a copy in
// S3 (text for documents and PDFs, the bytes for images), so every later
// question can use it without the app re-sending it.
//
// The model runs on NVIDIA's hosted API (build.nvidia.com, OpenAI-style chat
// completions), paid from our NVIDIA credits.

import { Router } from "express";
import { v4 as uuid } from "uuid";
import { GetObjectCommand, PutObjectCommand, DeleteObjectCommand, ListObjectsV2Command } from "@aws-sdk/client-s3";
import { extractText, getDocumentProxy } from "unpdf";
import {
  GetCommand, PutCommand, QueryCommand, DeleteCommand, UpdateCommand,
  BatchGetCommand, BatchWriteCommand, ScanCommand,
} from "@aws-sdk/lib-dynamodb";
import { authMiddleware, type JWTPayload } from "../auth.js";
import { rateLimitPerUser } from "../middleware/rateLimit.js";
import { db, getUserById, getFriendRecord, USERS_TABLE } from "../db.js";
import { ensureTable } from "../util/ensureTable.js";
import { AI_STORAGE_BYTES } from "../limits.js";
import { makeS3Client } from "../s3client.js";

const router: ReturnType<typeof Router> = Router();
router.use(authMiddleware);

const WS_TABLE = process.env.WORKSPACES_TABLE || "vorp-workspaces";
const WS_MEMBERS_TABLE = process.env.WORKSPACE_MEMBERS_TABLE || "vorp-workspace-members";
const WS_MESSAGES_TABLE = process.env.WORKSPACE_MESSAGES_TABLE || "vorp-workspace-messages";

/** Nemotron 3.5 Super VL: reads images, calls tools, answers in seconds.
 *  (Kimi K3.1 Pro timed out on every call, Nov 2026.) Override with
 *  NVIDIA_MODEL (must support tools; see integrate.api.nvidia.com/v1/models). */
const MODEL = process.env.NVIDIA_MODEL || "nvidia/nemotron-3.5-super-vl-120b-a12b";
const NVIDIA_URL = (process.env.NVIDIA_BASE_URL || "https://integrate.api.nvidia.com/v1") + "/chat/completions";
/** AI copies live in the queue bucket under this prefix. */
const AI_BUCKET = process.env.QUEUE_BUCKET || "vorp-file-queue";
const AI_PREFIX = "workspace-ai/";
/**
 * Monthly AI allowance, the same for everyone: 20 questions a month, with a
 * $2 cap on real API cost so a few questions about huge files can't run up
 * the bill. Each person uses their own allowance, whoever owns the workspace.
 */
const MONTHLY_QUESTIONS = 20;
const AI_BUDGET_USD = 2.0;
/** What a question would cost at typical hosted rates for this size of model,
 *  US dollars per million tokens. NVIDIA credits pay the real bill; this just
 *  keeps the allowance meaning the same thing. Counted 10% high to be safe. */
const PRICE = { input: 0.6, output: 2.5 };
const SAFETY = 1.1;
/** Used to turn the remaining allowance into "about N questions left" until
 *  the person has a few questions of their own history. */
const DEFAULT_COST_PER_QUESTION = 0.03;

function costOf(u: any): number {
  if (!u) return 0;
  const usd = ((u.prompt_tokens || 0) * PRICE.input + (u.completion_tokens || 0) * PRICE.output) / 1e6;
  return usd * SAFETY;
}
const MAX_MEMBERS = 12;
const MB = 1024 * 1024;
/** Largest file we copy for the AI at all. The Worker has 128 MB: a file
 *  arrives as base64 inside JSON (4/3 the size) and gets decoded once, so keep
 *  this well under that. Bigger files are still workspace files, just not
 *  readable by the AI. Keep in step with AI_MAX_BYTES in WorkspacePanel.tsx. */
const MAX_AI_FILE_BYTES = 10 * MB;
/** Per-type limits, so one file can't make every question fail. */
const AI_LIMITS = { text: 500 * 1024, image: 3 * MB, pdf: 10 * MB, pdfPages: 100, imagePx: 8000 };
/** Text kept from one PDF. */
const MAX_PDF_TEXT = 1 * MB;
const MAX_FILES_IN_CONTEXT = 25;
/** Images go inline as base64, so keep the request (and the Worker's
 *  memory) bounded. */
const MAX_IMAGES_IN_CONTEXT = 6;
/** Rough token cost of one image, for fitting the request. */
const IMAGE_TOKENS = 1600;
const MAX_FILES = 500;
const HISTORY_MESSAGES = 40;

/** Input tokens one question may send (files + thread). Files are dropped,
 *  biggest first, until the question fits. */
const INPUT_TOKEN_CAP = 100_000;
/** Tool-use rounds per question (each round is a full model call). */
const MAX_ROUNDS = 4;
/** Output tokens per round. Also keeps one call well inside the ask lock. */
const MAX_OUTPUT_TOKENS = 8000;
/** A round with less room than this isn't worth starting. */
const MIN_OUTPUT_TOKENS = 1024;
/** Per-user ask lock. Refreshed before every round. */
const ASK_LOCK_MS = 3 * 60_000;
/** How long an "answering" marker stays visible without a heartbeat. */
const ANSWERING_WINDOW_MS = ASK_LOCK_MS;
/** One model call may not outlive the lock. */
const CALL_TIMEOUT_MS = 150_000;

interface WsMember { userId: string; username: string }
interface WsFile {
  fileId: string;
  name: string;
  size: number;
  mime: string;
  fromId: string;
  fromName: string;
  at: number;
  /** S3 key of the AI copy when the AI can read this file. (Files added
   *  before the NVIDIA switch hold an old Anthropic id; those read as gone.) */
  aiFileId?: string;
  aiKind?: "document" | "image";
  /** Who the AI copy is counted against (AI storage quota), and its size. */
  aiOwnerId?: string;
  aiBytes?: number;
  /** Why the AI can't read it, in plain words, when we know. */
  aiNote?: string;
}
interface Workspace {
  workspaceId: string;
  name: string;
  ownerId: string;
  members: WsMember[];
  files: WsFile[];
  createdAt: number;
  updatedAt: number;
  /** Display-only file count, so the list can skip loading every file list. */
  fileCount?: number;
  /** Bumped on every members write; members are only written when it matches. */
  memRev?: number;
  /** Tombstone: set first when a workspace is deleted. Reads treat it as gone. */
  deleted?: boolean;
  deletedAt?: number;
  answering?: { byName: string; since: number; at?: number } | null;
}
interface WsMessage {
  workspaceId: string;
  sk: string;
  id: string;
  role: "user" | "ai" | "event";
  authorId: string;
  authorName: string;
  text: string;
  at: number;
  sources?: string[];
  created?: string[];
}

let tablesReady = false;
async function ensureTables() {
  if (tablesReady) return;
  await ensureTable({
    TableName: WS_TABLE,
    BillingMode: "PAY_PER_REQUEST",
    AttributeDefinitions: [{ AttributeName: "workspaceId", AttributeType: "S" }],
    KeySchema: [{ AttributeName: "workspaceId", KeyType: "HASH" }],
  });
  await ensureTable({
    TableName: WS_MEMBERS_TABLE,
    BillingMode: "PAY_PER_REQUEST",
    AttributeDefinitions: [
      { AttributeName: "userId", AttributeType: "S" },
      { AttributeName: "workspaceId", AttributeType: "S" },
    ],
    KeySchema: [
      { AttributeName: "userId", KeyType: "HASH" },
      { AttributeName: "workspaceId", KeyType: "RANGE" },
    ],
  });
  await ensureTable({
    TableName: WS_MESSAGES_TABLE,
    BillingMode: "PAY_PER_REQUEST",
    AttributeDefinitions: [
      { AttributeName: "workspaceId", AttributeType: "S" },
      { AttributeName: "sk", AttributeType: "S" },
    ],
    KeySchema: [
      { AttributeName: "workspaceId", KeyType: "HASH" },
      { AttributeName: "sk", KeyType: "RANGE" },
    ],
  });
  tablesReady = true;
}

const aiKey = () => process.env.NVIDIA_API_KEY || "";

let _s3: ReturnType<typeof makeS3Client> | null = null;
const s3 = () => (_s3 ??= makeS3Client());

/** An error answer from the model API. */
class AiError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

type ChatPart = { type: "text"; text: string } | { type: "image_url"; image_url: { url: string } };
type ToolCall = { id: string; type: "function"; function: { name: string; arguments: string } };
type ChatMsg =
  | { role: "system"; content: string }
  | { role: "user"; content: string | ChatPart[] }
  | { role: "assistant"; content: string | null; tool_calls?: ToolCall[] }
  | { role: "tool"; tool_call_id: string; content: string };
interface ChatResp {
  choices: { message: { content?: string | null; tool_calls?: ToolCall[] }; finish_reason?: string }[];
  usage?: { prompt_tokens?: number; completion_tokens?: number };
}

/** One chat call. Retries once on a "busy" answer, which comes back fast.
 *  Gateway timeouts aren't retried: a second long wait would outlive the
 *  ask lock. */
async function chat(body: Record<string, unknown>, timeoutMs: number): Promise<ChatResp> {
  const json = JSON.stringify({ model: MODEL, ...body });
  for (let attempt = 0; ; attempt++) {
    const r = await fetch(NVIDIA_URL, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json", authorization: `Bearer ${aiKey()}` },
      body: json,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (r.ok) return await r.json() as ChatResp;
    const text = await r.text().catch(() => "");
    if (attempt === 0 && (r.status === 429 || r.status === 503)) {
      await new Promise(ok => setTimeout(ok, 1500));
      continue;
    }
    throw new AiError(r.status, `NVIDIA API ${r.status}: ${text.slice(0, 500)}`);
  }
}

const monthKey = () => new Date().toISOString().slice(0, 7);

/** consistent = true where correctness needs the latest copy (anything that
 *  writes based on what it read). Polls use cheaper eventually consistent
 *  reads. A tombstoned (deleted) workspace reads as missing. */
async function getWorkspace(id: string, consistent = true): Promise<Workspace | null> {
  const r = await db.send(new GetCommand({ TableName: WS_TABLE, Key: { workspaceId: id }, ConsistentRead: consistent }));
  const ws = (r.Item as Workspace) || null;
  if (!ws || ws.deleted) return null;
  return ws;
}

/** Only for brand-new workspaces. Changes to an existing one go through
 *  updateWs so two people acting at once can't overwrite each other, and a
 *  deleted workspace can't be written back into existence. */
async function saveWorkspace(ws: Workspace) {
  ws.updatedAt = Date.now();
  await db.send(new PutCommand({ TableName: WS_TABLE, Item: ws }));
}

function isCondFail(e: unknown): boolean {
  return (e as { name?: string })?.name === "ConditionalCheckFailedException";
}

/** Targeted update of an existing, not-deleted workspace. The expression must
 *  set updatedAt = :now. Returns the new item, or null when the workspace is
 *  gone or the condition didn't hold. */
async function updateWs(
  id: string, update: string, values: Record<string, unknown> = {},
  condition?: string, names?: Record<string, string>,
): Promise<Workspace | null> {
  const base = "attribute_exists(workspaceId) AND attribute_not_exists(deleted)";
  try {
    const r = await db.send(new UpdateCommand({
      TableName: WS_TABLE,
      Key: { workspaceId: id },
      UpdateExpression: update,
      ConditionExpression: condition ? `${base} AND (${condition})` : base,
      ExpressionAttributeValues: { ...values, ":now": Date.now() },
      ...(names ? { ExpressionAttributeNames: names } : {}),
      ReturnValues: "ALL_NEW",
    }));
    return (r.Attributes as Workspace) || null;
  } catch (e) {
    if (isCondFail(e)) return null;
    throw e;
  }
}

/** Clears the "answering" marker, but only if it's still the one we set. */
async function clearAnswering(id: string, since: number) {
  return updateWs(id, "SET updatedAt = :now REMOVE answering", { ":s": since }, "answering.since = :s");
}

/** Keeps our "answering" marker alive between rounds. Doesn't bump updatedAt
 *  (polls get the marker with every answer anyway). */
async function heartbeatAnswering(id: string, since: number) {
  try {
    await db.send(new UpdateCommand({
      TableName: WS_TABLE,
      Key: { workspaceId: id },
      UpdateExpression: "SET answering.#at = :t",
      ConditionExpression: "answering.since = :s",
      ExpressionAttributeNames: { "#at": "at" },
      ExpressionAttributeValues: { ":t": Date.now(), ":s": since },
    }));
  } catch (e) { if (!isCondFail(e)) console.warn("[workspaces] heartbeat", e); }
}

/** Removes one file by id, retrying if the list shifted under us.
 *  "missing" = it wasn't there. */
async function removeFile(id: string, fileId: string): Promise<Workspace | "missing" | null> {
  for (let attempt = 0; attempt < 4; attempt++) {
    const ws = await getWorkspace(id);
    if (!ws) return null;
    const idx = ws.files.findIndex(x => x.fileId === fileId);
    if (idx < 0) return "missing";
    const out = await updateWs(id,
      `REMOVE #l[${idx}] SET updatedAt = :now, fileCount = if_not_exists(fileCount, :base) - :one`,
      { ":v": fileId, ":base": ws.files.length, ":one": 1 }, `#l[${idx}].#k = :v`, { "#l": "files", "#k": "fileId" });
    if (out) return out;
  }
  throw new Error("workspace kept changing");
}

function dedupeMembers(list: WsMember[] | undefined): WsMember[] {
  const seen = new Set<string>();
  return (list || []).filter(m => (seen.has(m.userId) ? false : (seen.add(m.userId), true)));
}

/** Rewrites the member list from a fresh read, only if nobody else changed it
 *  in between (memRev). Two people adding the same friend at once can't
 *  create a duplicate, and an old duplicate is cleaned up on the next write.
 *  `change` returns the new list, or null for "nothing to do". */
async function writeMembers(
  id: string, change: (current: WsMember[], ws: Workspace) => WsMember[] | null,
): Promise<{ ws: Workspace; changed: boolean } | null> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const ws = await getWorkspace(id);
    if (!ws) return null;
    const current = dedupeMembers(ws.members);
    const next = change(current, ws);
    if (!next) return { ws, changed: false };
    const rev = ws.memRev;
    const out = await updateWs(id, "SET #m = :m, memRev = :r1, updatedAt = :now",
      { ":m": dedupeMembers(next), ":r1": (rev || 0) + 1, ...(rev !== undefined ? { ":r": rev } : {}) },
      rev !== undefined ? "memRev = :r" : "attribute_not_exists(memRev)", { "#m": "members" });
    if (out) return { ws: out, changed: true };
  }
  throw new Error("workspace kept changing");
}

/** Strips anything that isn't safe in a Windows file name. */
function safeFileName(raw: string, max: number, fallback: string): string {
  const base = (raw.split(/[/\\]/).pop() || "")
    // eslint-disable-next-line no-control-regex
    .replace(/[<>:"|?*\x00-\x1f]/g, "_")
    .replace(/^[.\s]+/, "")
    .replace(/[.\s]+$/, "")
    .slice(0, max);
  return base || fallback;
}

/** Extensions the AI may create. Plain text and code that Windows opens in an
 *  editor, never something that runs on double-click. Anything else gets
 *  ".txt" added (run.bat -> run.bat.txt), so it opens as text. */
const CREATE_EXT_OK = new Set([
  "txt", "md", "markdown", "csv", "tsv", "json", "log", "xml", "yaml", "yml", "toml",
  "srt", "vtt", "tex", "sql", "css", "diff", "patch",
  "ts", "tsx", "jsx", "java", "c", "h", "cpp", "hpp", "cs", "go", "rs", "swift", "kt",
]);
const WIN_RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i;

export function safeCreatedName(raw: string): string {
  let name = safeFileName(raw, 120, "file.txt");
  if (WIN_RESERVED.test(name)) name = `_${name}`;
  const dot = name.lastIndexOf(".");
  const ext = dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
  if (!CREATE_EXT_OK.has(ext)) name = `${name}.txt`;
  return name;
}

/** Loads the workspace and checks the caller is in it. fast = a poll: try a
 *  cheap read first, and only fall back to a consistent one when it looks
 *  missing (a just-created workspace must never read as gone, or the app
 *  drops it). */
async function loadForMember(id: string, userId: string, fast = false): Promise<Workspace | null> {
  const ok = (w: Workspace | null) => !!w && w.members.some(m => m.userId === userId);
  let ws = await getWorkspace(id, !fast);
  if (fast && !ok(ws)) ws = await getWorkspace(id, true);
  return ok(ws) ? ws : null;
}

async function addMessage(m: Omit<WsMessage, "sk" | "id" | "at"> & { at?: number }): Promise<WsMessage> {
  const at = m.at ?? Date.now();
  const id = uuid();
  const item: WsMessage = { ...m, id, at, sk: `${String(at).padStart(15, "0")}#${id}` };
  await db.send(new PutCommand({ TableName: WS_MESSAGES_TABLE, Item: item }));
  return item;
}

/** since = 0: the newest `limit` messages. since > 0: the oldest `limit`
 *  messages after it, so a caller paging forward never skips a gap. Callers
 *  should pass a since a little in the past and dedupe by id, because
 *  messages from slower requests can land with a slightly older `at` (and
 *  polls read eventually consistent). */
async function listMessages(id: string, since = 0, limit = 200, consistent = false): Promise<WsMessage[]> {
  const forward = since > 0;
  const r = await db.send(new QueryCommand({
    TableName: WS_MESSAGES_TABLE,
    KeyConditionExpression: "workspaceId = :w AND sk > :s",
    ExpressionAttributeValues: { ":w": id, ":s": forward ? String(since).padStart(15, "0") : "0" },
    ScanIndexForward: forward,
    ConsistentRead: consistent,
    Limit: limit,
  }));
  const items = (r.Items as WsMessage[]) || [];
  return forward ? items : items.reverse();
}

async function isFriend(a: string, b: string): Promise<boolean> {
  const rec = await getFriendRecord(a, b);
  return rec?.status === "accepted";
}

interface AiUsage { month: string; count: number; spentUsd: number; budgetUsd: number; left: number; pct: number; resets: number }

function aiUsage(user: any, extra = { count: 0, usd: 0 }): AiUsage {
  const month = monthKey();
  const same = user.aiMonth === month;
  const count = (same ? Number(user.aiCount || 0) : 0) + extra.count;
  const spentUsd = (same ? Number(user.aiCostMicros || 0) / 1e6 : 0) + extra.usd;
  const budgetUsd = AI_BUDGET_USD;
  const remaining = Math.max(0, budgetUsd - spentUsd);
  const avg = count >= 3 ? spentUsd / count : DEFAULT_COST_PER_QUESTION;
  const now = new Date();
  let left = remaining <= 0 ? 0 : Math.max(1, Math.floor(remaining / Math.max(avg, 0.005)));
  left = Math.min(left, Math.max(0, MONTHLY_QUESTIONS - count));
  return {
    month, count, spentUsd, budgetUsd, left,
    pct: Math.min(100, Math.round((spentUsd / budgetUsd) * 100)),
    resets: Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1),
  };
}

/** Adds `count` questions and `usd` (may be negative, to settle a
 *  reservation) to this month's tally. Atomic, so parallel writes all count. */
async function chargeAi(userId: string, usd: number, count: number) {
  const month = monthKey();
  const micros = Math.round(usd * 1e6);
  if (!micros && !count) return;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await db.send(new UpdateCommand({
        TableName: USERS_TABLE,
        Key: { userId },
        UpdateExpression: "ADD aiCount :c, aiCostMicros :u",
        ConditionExpression: "aiMonth = :m",
        ExpressionAttributeValues: { ":m": month, ":c": count, ":u": micros },
      }));
      return;
    } catch (e) { if (!isCondFail(e)) throw e; }
    try {
      // First charge of a new month: start the tally over.
      await db.send(new UpdateCommand({
        TableName: USERS_TABLE,
        Key: { userId },
        UpdateExpression: "SET aiMonth = :m, aiCount = :c, aiCostMicros = :u",
        ConditionExpression: "attribute_not_exists(aiMonth) OR aiMonth <> :m",
        ExpressionAttributeValues: { ":m": month, ":c": count, ":u": Math.max(0, micros) },
      }));
      return;
    } catch (e) { if (!isCondFail(e)) throw e; }
  }
}

/** One question at a time per person, across all their workspaces, so firing
 *  many questions at once can't get past the allowance check. Returns the
 *  lock's expiry (our handle on it), or 0 when someone else holds it. */
async function claimAsk(userId: string): Promise<number> {
  const now = Date.now();
  const until = now + ASK_LOCK_MS;
  try {
    await db.send(new UpdateCommand({
      TableName: USERS_TABLE,
      Key: { userId },
      UpdateExpression: "SET aiBusyUntil = :until",
      ConditionExpression: "attribute_exists(userId) AND (attribute_not_exists(aiBusyUntil) OR aiBusyUntil < :now)",
      ExpressionAttributeValues: { ":until": until, ":now": now },
    }));
    return until;
  } catch (e) {
    if (isCondFail(e)) return 0;
    throw e;
  }
}

/** Pushes our lock out another ASK_LOCK_MS. 0 = we lost it. */
async function refreshAsk(userId: string, mine: number): Promise<number> {
  const until = Math.max(Date.now() + ASK_LOCK_MS, mine + 1);
  try {
    await db.send(new UpdateCommand({
      TableName: USERS_TABLE,
      Key: { userId },
      UpdateExpression: "SET aiBusyUntil = :until",
      ConditionExpression: "aiBusyUntil = :mine",
      ExpressionAttributeValues: { ":until": until, ":mine": mine },
    }));
    return until;
  } catch (e) {
    if (isCondFail(e)) return 0;
    throw e;
  }
}

async function releaseAsk(userId: string, mine: number) {
  try {
    await db.send(new UpdateCommand({
      TableName: USERS_TABLE, Key: { userId }, UpdateExpression: "REMOVE aiBusyUntil",
      ConditionExpression: "aiBusyUntil = :mine", ExpressionAttributeValues: { ":mine": mine },
    }));
  } catch (e) { if (!isCondFail(e)) console.warn("[workspaces] release ask lock", e); }
}

// ─── AI storage quota (bytes kept in the Files API, per person) ─────────────

/** Counts `bytes` against the person's AI storage, if it fits. */
async function reserveAiStorage(user: any, bytes: number): Promise<boolean> {
  const quota = AI_STORAGE_BYTES;
  if (bytes > quota) return false;
  try {
    await db.send(new UpdateCommand({
      TableName: USERS_TABLE,
      Key: { userId: user.userId },
      UpdateExpression: "ADD aiStorageBytes :b",
      ConditionExpression: "attribute_exists(userId) AND (attribute_not_exists(aiStorageBytes) OR aiStorageBytes <= :max)",
      ExpressionAttributeValues: { ":b": bytes, ":max": quota - bytes },
    }));
    return true;
  } catch (e) {
    if (isCondFail(e)) return false;
    throw e;
  }
}

async function releaseAiStorage(userId: string | undefined, bytes: number | undefined) {
  if (!userId || !bytes) return;
  try {
    await db.send(new UpdateCommand({
      TableName: USERS_TABLE, Key: { userId }, UpdateExpression: "ADD aiStorageBytes :b",
      ConditionExpression: "attribute_exists(userId)", ExpressionAttributeValues: { ":b": -bytes },
    }));
  } catch (e) { if (!isCondFail(e)) console.warn("[workspaces] release AI storage", e); }
}

/** Deletes AI copies and gives their bytes back to whoever they were
 *  counted against. Bounded by the caller. */
async function deleteAiCopies(files: WsFile[]) {
  const owners = new Map<string, number>();
  await Promise.all(files.filter(f => f.aiFileId).map(async f => {
    if (f.aiFileId!.startsWith(AI_PREFIX)) {
      await s3().send(new DeleteObjectCommand({ Bucket: AI_BUCKET, Key: f.aiFileId! })).catch(() => {});
    }
    if (f.aiOwnerId && f.aiBytes) owners.set(f.aiOwnerId, (owners.get(f.aiOwnerId) || 0) + f.aiBytes);
  }));
  await Promise.all([...owners].map(([u, b]) => releaseAiStorage(u, b)));
}

// ─── What the AI can read ───────────────────────────────────────────────────

// Script types (bat, cmd, ps1, sh) are left out on purpose: they're run, not
// read, when opened on Windows.
const TEXT_EXT = new Set(["txt", "md", "markdown", "csv", "tsv", "json", "xml", "html", "htm", "css", "js", "jsx", "ts", "tsx", "py", "java", "c", "h", "cpp", "hpp", "cs", "go", "rs", "rb", "php", "swift", "kt", "sql", "yaml", "yml", "toml", "ini", "cfg", "log", "env", "srt", "vtt", "tex", "rtf"]);
const IMAGE_MIME: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp" };

/** How the AI can read a file, judging by its name. null = it can't. */
export function aiKindFor(name: string): { kind: "document" | "image"; mime: string } | null {
  const ext = (name.split(".").pop() || "").toLowerCase();
  if (ext === "pdf") return { kind: "document", mime: "application/pdf" };
  if (IMAGE_MIME[ext]) return { kind: "image", mime: IMAGE_MIME[ext] };
  if (TEXT_EXT.has(ext)) return { kind: "document", mime: "text/plain" };
  return null;
}

/** The size limit for the AI copy of this kind of file. */
function aiLimitFor(mime: string): number {
  if (mime === "application/pdf") return AI_LIMITS.pdf;
  if (mime.startsWith("image/")) return AI_LIMITS.image;
  return AI_LIMITS.text;
}

const fmtMb = (n: number) => (n >= MB ? `${Math.round(n / MB)} MB` : `${Math.round(n / 1024)} KB`);

/** Counts "/Type /Page" (not "/Pages") in a PDF without copying it into a
 *  string. 0 when the pages are hidden in compressed streams (unknown). */
function pdfPageCount(b: Uint8Array): number {
  const pat = [0x2f, 0x54, 0x79, 0x70, 0x65]; // "/Type"
  let n = 0;
  for (let i = 0; i < b.length - 12; i++) {
    if (b[i] !== 0x2f || b[i + 1] !== 0x54) continue;
    let ok = true;
    for (let k = 2; k < pat.length; k++) if (b[i + k] !== pat[k]) { ok = false; break; }
    if (!ok) continue;
    let j = i + 5;
    while (j < b.length && (b[j] === 0x20 || b[j] === 0x0a || b[j] === 0x0d)) j++;
    // "/Page" followed by anything but "s"
    if (b[j] === 0x2f && b[j + 1] === 0x50 && b[j + 2] === 0x61 && b[j + 3] === 0x67 && b[j + 4] === 0x65 && b[j + 5] !== 0x73) n++;
  }
  return n;
}

/** Image width/height from PNG, GIF or JPEG headers; null if unknown. */
function imageSize(b: Uint8Array): { w: number; h: number } | null {
  if (b.length > 24 && b[0] === 0x89 && b[1] === 0x50) {
    const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
    return { w: dv.getUint32(16), h: dv.getUint32(20) };
  }
  if (b.length > 10 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) {
    return { w: b[6] | (b[7] << 8), h: b[8] | (b[9] << 8) };
  }
  if (b.length > 4 && b[0] === 0xff && b[1] === 0xd8) {
    let i = 2;
    while (i + 9 < b.length) {
      if (b[i] !== 0xff) { i++; continue; }
      const marker = b[i + 1];
      const len = (b[i + 2] << 8) | b[i + 3];
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { h: (b[i + 5] << 8) | b[i + 6], w: (b[i + 7] << 8) | b[i + 8] };
      }
      i += 2 + len;
    }
  }
  return null;
}

/** null = fine for the AI; otherwise why not, in plain words. */
function aiProblem(mime: string, bytes: Uint8Array): string | null {
  const limit = aiLimitFor(mime);
  if (bytes.byteLength > limit) return `over ${fmtMb(limit)}`;
  if (mime === "application/pdf") {
    const pages = pdfPageCount(bytes);
    if (pages > AI_LIMITS.pdfPages) return `over ${AI_LIMITS.pdfPages} pages`;
  } else if (mime.startsWith("image/")) {
    const d = imageSize(bytes);
    if (d && (d.w > AI_LIMITS.imagePx || d.h > AI_LIMITS.imagePx)) return `over ${AI_LIMITS.imagePx} pixels across`;
  } else {
    // A "text" file with NUL bytes is binary; the API would refuse it.
    const head = bytes.subarray(0, 8192);
    for (let i = 0; i < head.length; i++) if (head[i] === 0) return "not a text file";
  }
  return null;
}

/** Why a file can't be stored for the AI, in plain words (goes in aiNote). */
class NotReadableError extends Error {}

/** What the AI copy holds: text for documents (PDFs turned into text here,
 *  once), the bytes for images. */
async function aiCopyOf(bytes: Uint8Array, mime: string): Promise<{ body: Uint8Array; type: string }> {
  if (mime.startsWith("image/")) return { body: bytes, type: mime };
  if (mime !== "application/pdf") return { body: bytes, type: "text/plain; charset=utf-8" };
  let text = "";
  try {
    const pdf = await getDocumentProxy(new Uint8Array(bytes));
    const r = await extractText(pdf, { mergePages: false });
    text = (r.text as string[]).map((t, i) => `[Page ${i + 1}]\n${t.trim()}`).join("\n\n");
  } catch {
    throw new NotReadableError("VORP AI couldn't open it");
  }
  if (!text.replace(/\[Page \d+\]/g, "").trim()) throw new NotReadableError("no text in it (a scan?)");
  let body = new TextEncoder().encode(text);
  if (body.byteLength > MAX_PDF_TEXT) body = new TextEncoder().encode(new TextDecoder().decode(body.subarray(0, MAX_PDF_TEXT)) + "\n[The rest of this PDF was cut off.]");
  return { body, type: "text/plain; charset=utf-8" };
}

/** Stores the AI copy. Returns its key and stored size. */
async function uploadForAi(wsId: string, fileId: string, bytes: Uint8Array, mime: string): Promise<{ key: string; bytes: number }> {
  const copy = await aiCopyOf(bytes, mime);
  const key = `${AI_PREFIX}${wsId}/${fileId}`;
  await s3().send(new PutObjectCommand({ Bucket: AI_BUCKET, Key: key, Body: copy.body, ContentType: copy.type }));
  return { key, bytes: copy.body.byteLength };
}

/** One file as the AI will see it. */
interface AiCopy { file: WsFile; text?: string; dataUrl?: string; tokens: number }

const estTokens = (s: string) => Math.ceil(s.length / 3);

function bytesToBase64(b: Uint8Array): string {
  let s = "";
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
  return btoa(s);
}

/** Reads a file's AI copy. null = it's gone (or from before the switch). */
async function loadAiCopy(f: WsFile): Promise<AiCopy | null> {
  if (!f.aiFileId?.startsWith(AI_PREFIX)) return null;
  try {
    const r = await s3().send(new GetObjectCommand({ Bucket: AI_BUCKET, Key: f.aiFileId }));
    const bytes = await r.Body!.transformToByteArray();
    if (f.aiKind === "image") {
      return { file: f, dataUrl: `data:${aiKindFor(f.name)?.mime || "image/png"};base64,${bytesToBase64(bytes)}`, tokens: IMAGE_TOKENS };
    }
    const text = new TextDecoder().decode(bytes);
    return { file: f, text, tokens: estTokens(text) };
  } catch (e: any) {
    if (e?.name === "NoSuchKey" || e?.$metadata?.httpStatusCode === 404) return null;
    throw e;
  }
}

function publicAnswering(ws: Workspace) {
  const a = ws.answering;
  return a && Date.now() - (a.at || a.since) < ANSWERING_WINDOW_MS ? { byName: a.byName, since: a.since } : null;
}

function publicWorkspace(ws: Workspace) {
  const members = dedupeMembers(ws.members);
  return {
    workspaceId: ws.workspaceId,
    name: ws.name,
    ownerId: ws.ownerId,
    members,
    files: ws.files.map(f => ({
      fileId: f.fileId, name: f.name, size: f.size, mime: f.mime,
      fromId: f.fromId, fromName: f.fromName, at: f.at, aiReadable: !!f.aiFileId,
      ...(f.aiNote && !f.aiFileId ? { aiNote: f.aiNote } : {}),
    })),
    memberCount: members.length,
    fileCount: ws.files.length,
    createdAt: ws.createdAt,
    updatedAt: ws.updatedAt,
    answering: publicAnswering(ws),
  };
}

/** List entry without the file list (see GET / ?summary=1). */
function summaryWorkspace(ws: Workspace) {
  const members = dedupeMembers(ws.members);
  return {
    workspaceId: ws.workspaceId,
    name: ws.name,
    ownerId: ws.ownerId,
    members,
    memberCount: members.length,
    fileCount: typeof ws.fileCount === "number" ? Math.max(0, ws.fileCount) : null,
    createdAt: ws.createdAt,
    updatedAt: ws.updatedAt,
    answering: publicAnswering(ws),
  };
}

// ─── Usage ──────────────────────────────────────────────────────────────────

router.get("/usage", async (req, res) => {
  try {
    const { userId } = (req as any).user as JWTPayload;
    const user = await getUserById(userId);
    if (!user) { res.status(401).json({ error: "User not found" }); return; }
    res.json({
      ...aiUsage(user),
      available: !!aiKey(),
      storageBytes: Math.max(0, Number((user as any).aiStorageBytes || 0)),
      storageQuota: AI_STORAGE_BYTES,
    });
  } catch (err) {
    console.error("[workspaces] usage", err);
    res.status(500).json({ error: "Couldn't load your AI allowance" });
  }
});

// ─── Workspaces ─────────────────────────────────────────────────────────────

/** Loads many workspaces in one BatchGet per 100 (one subrequest instead of
 *  one per workspace), eventually consistent. */
async function batchGetWorkspaces(ids: string[], projection?: string, names?: Record<string, string>): Promise<Workspace[]> {
  const out: Workspace[] = [];
  for (let i = 0; i < ids.length; i += 100) {
    let keys: Record<string, unknown>[] | undefined = ids.slice(i, i + 100).map(workspaceId => ({ workspaceId }));
    for (let attempt = 0; keys?.length && attempt < 3; attempt++) {
      const r = await db.send(new BatchGetCommand({
        RequestItems: {
          [WS_TABLE]: {
            Keys: keys,
            ...(projection ? { ProjectionExpression: projection } : {}),
            ...(names ? { ExpressionAttributeNames: names } : {}),
          },
        },
      }));
      out.push(...((r.Responses?.[WS_TABLE] as Workspace[]) || []));
      keys = r.UnprocessedKeys?.[WS_TABLE]?.Keys as Record<string, unknown>[] | undefined;
    }
  }
  return out;
}

router.get("/", async (req, res) => {
  try {
    await ensureTables();
    const { userId } = (req as any).user as JWTPayload;
    const r = await db.send(new QueryCommand({
      TableName: WS_MEMBERS_TABLE,
      KeyConditionExpression: "userId = :u",
      ExpressionAttributeValues: { ":u": userId },
    }));
    const ids = ((r.Items as { workspaceId: string }[]) || []).map(i => i.workspaceId);
    // ?summary=1 (current app): no file lists. Older apps expect the full
    // workspace, so they still get it, just in one batch read.
    const summary = req.query.summary === "1";
    const all = summary
      ? await batchGetWorkspaces(ids,
          "workspaceId, #n, ownerId, members, createdAt, updatedAt, answering, fileCount, deleted",
          { "#n": "name" })
      : await batchGetWorkspaces(ids);
    const mine = all.filter(w => !w.deleted && (w.members || []).some(m => m.userId === userId));
    mine.sort((a, b) => b.updatedAt - a.updatedAt);
    res.json({ workspaces: mine.map(w => (summary ? summaryWorkspace(w) : publicWorkspace(w))), summary });
  } catch (err) {
    console.error("[workspaces] list", err);
    res.status(500).json({ error: "Couldn't load workspaces" });
  }
});

router.post("/", async (req, res) => {
  try {
    await ensureTables();
    const { userId } = (req as any).user as JWTPayload;
    const user = await getUserById(userId);
    if (!user) { res.status(401).json({ error: "User not found" }); return; }
    const name = String(req.body?.name || "").trim().slice(0, 80);
    const memberIds: string[] = Array.isArray(req.body?.memberIds) ? [...new Set<string>(req.body.memberIds.map(String))] : [];
    if (!name) { res.status(400).json({ error: "Give the workspace a name" }); return; }
    if (memberIds.length + 1 > MAX_MEMBERS) { res.status(400).json({ error: `Up to ${MAX_MEMBERS} people per workspace` }); return; }

    const members: WsMember[] = [{ userId, username: user.username }];
    for (const id of memberIds) {
      if (id === userId) continue;
      if (!(await isFriend(userId, id))) { res.status(400).json({ error: "You can only add friends" }); return; }
      const u = await getUserById(id);
      if (u) members.push({ userId: id, username: u.username });
    }

    const now = Date.now();
    const ws: Workspace = { workspaceId: uuid(), name, ownerId: userId, members, files: [], fileCount: 0, memRev: 0, createdAt: now, updatedAt: now };
    await saveWorkspace(ws);
    await Promise.all(members.map(m => db.send(new PutCommand({
      TableName: WS_MEMBERS_TABLE, Item: { userId: m.userId, workspaceId: ws.workspaceId, joinedAt: now },
    }))));
    await addMessage({ workspaceId: ws.workspaceId, role: "event", authorId: userId, authorName: user.username, text: `${user.username} created the workspace` });
    res.status(201).json({ workspace: publicWorkspace(ws) });
  } catch (err) {
    console.error("[workspaces] create", err);
    res.status(500).json({ error: "Couldn't create the workspace" });
  }
});

// The app polls this. ?v=<updatedAt the app already has> leaves the
// workspace body out when nothing changed (the answering marker and new
// messages still come back).
router.get("/:id", async (req, res) => {
  try {
    const { userId } = (req as any).user as JWTPayload;
    const ws = await loadForMember(req.params.id, userId, true);
    if (!ws) { res.status(404).json({ error: "Workspace not found" }); return; }
    const since = Number(req.query.since || 0) || 0;
    const v = Number(req.query.v || 0) || 0;
    const messages = await listMessages(ws.workspaceId, since);
    if (v && v === ws.updatedAt) {
      res.json({ unchanged: true, updatedAt: ws.updatedAt, answering: publicAnswering(ws), messages });
      return;
    }
    res.json({ workspace: publicWorkspace(ws), messages });
  } catch (err) {
    console.error("[workspaces] get", err);
    res.status(500).json({ error: "Couldn't load the workspace" });
  }
});

router.patch("/:id", async (req, res) => {
  try {
    const { userId } = (req as any).user as JWTPayload;
    const ws = await loadForMember(req.params.id, userId);
    if (!ws) { res.status(404).json({ error: "Workspace not found" }); return; }
    const name = String(req.body?.name || "").trim().slice(0, 80);
    if (!name) { res.status(400).json({ error: "Give the workspace a name" }); return; }
    const out = await updateWs(ws.workspaceId, "SET #n = :name, updatedAt = :now", { ":name": name }, undefined, { "#n": "name" });
    if (!out) { res.status(404).json({ error: "Workspace not found" }); return; }
    res.json({ workspace: publicWorkspace(out) });
  } catch (err) {
    console.error("[workspaces] rename", err);
    res.status(500).json({ error: "Couldn't rename the workspace" });
  }
});

// ─── Deleting (tombstone first, then clean up in bounded batches) ───────────

/** Per call: BatchWrite calls for messages, and AI copy deletes. Keeps one
 *  request well under the Worker's subrequest limit. */
const PURGE_MESSAGE_BATCHES = 6;
const PURGE_FILE_DELETES = 10;

/** Removes a tombstoned workspace's rows and AI copies, a bounded amount per
 *  call. Returns true once everything is gone (the item itself included);
 *  false means call again later (cleanupWorkspaces does). */
async function purgeWorkspace(ws: Workspace): Promise<boolean> {
  // Member rows (at most MAX_MEMBERS, one BatchWrite).
  const members = dedupeMembers(ws.members);
  if (members.length) {
    await batchDelete(WS_MEMBERS_TABLE, members.map(m => ({ userId: m.userId, workspaceId: ws.workspaceId })));
  }

  // Messages, 25 per BatchWrite.
  let messagesDone = false;
  for (let b = 0; b < PURGE_MESSAGE_BATCHES; b++) {
    const r = await db.send(new QueryCommand({
      TableName: WS_MESSAGES_TABLE,
      KeyConditionExpression: "workspaceId = :w",
      ExpressionAttributeValues: { ":w": ws.workspaceId },
      ProjectionExpression: "workspaceId, sk",
      Limit: 25,
    }));
    const items = (r.Items as { workspaceId: string; sk: string }[]) || [];
    if (!items.length) { messagesDone = true; break; }
    const left = await batchDelete(WS_MESSAGES_TABLE, items.map(i => ({ workspaceId: i.workspaceId, sk: i.sk })));
    if (left) break; // throttled; try again next run
    if (!r.LastEvaluatedKey) { messagesDone = true; break; }
  }

  // AI copies.
  const withAi = (ws.files || []).filter(f => f.aiFileId);
  const now = withAi.slice(0, PURGE_FILE_DELETES);
  if (now.length) await deleteAiCopies(now);
  const rest = withAi.slice(now.length);

  if (messagesDone && !rest.length) {
    await db.send(new DeleteCommand({ TableName: WS_TABLE, Key: { workspaceId: ws.workspaceId } }));
    return true;
  }
  // Remember only what's still to delete (no file list, no members).
  await db.send(new UpdateCommand({
    TableName: WS_TABLE,
    Key: { workspaceId: ws.workspaceId },
    UpdateExpression: "SET files = :rest, members = :none",
    ConditionExpression: "deleted = :t",
    ExpressionAttributeValues: { ":rest": rest, ":none": [], ":t": true },
  })).catch(e => { if (!isCondFail(e)) throw e; });
  return false;
}

/** BatchWriteItem deletes, 25 keys per call, one retry of unprocessed items.
 *  Returns how many keys are still left (throttled). */
async function batchDelete(table: string, keys: Record<string, unknown>[]): Promise<number> {
  let left = 0;
  for (let i = 0; i < keys.length; i += 25) {
    let reqs: any[] | undefined = keys.slice(i, i + 25).map(Key => ({ DeleteRequest: { Key } }));
    for (let attempt = 0; reqs?.length && attempt < 2; attempt++) {
      const r = await db.send(new BatchWriteCommand({ RequestItems: { [table]: reqs } }));
      reqs = r.UnprocessedItems?.[table] as any[] | undefined;
    }
    left += reqs?.length || 0;
  }
  return left;
}

router.delete("/:id", async (req, res) => {
  try {
    const { userId } = (req as any).user as JWTPayload;
    const ws = await loadForMember(req.params.id, userId);
    if (!ws) { res.status(404).json({ error: "Workspace not found" }); return; }
    if (ws.ownerId !== userId) { res.status(403).json({ error: "Only the person who made it can delete it" }); return; }
    // Tombstone first: from here every read answers 404 and no write lands.
    const tomb = await updateWs(ws.workspaceId, "SET deleted = :t, deletedAt = :now, updatedAt = :now REMOVE answering", { ":t": true });
    if (!tomb) { res.status(404).json({ error: "Workspace not found" }); return; }
    let done = false;
    try { done = await purgeWorkspace(tomb); } catch (e) {
      // It's already gone for everyone; cleanupWorkspaces finishes the rest.
      console.warn("[workspaces] purge left for cleanup", e);
    }
    res.json({ ok: true, ...(done ? {} : { cleanup: "pending" }) });
  } catch (err) {
    console.error("[workspaces] delete", err);
    res.status(500).json({ error: "Couldn't delete the workspace" });
  }
});

/**
 * Scheduled cleanup (run from a cron trigger, e.g. hourly):
 *  1. finishes deleting tombstoned workspaces (bounded per run), and
 *  2. deletes AI copies no workspace refers to any more (bounded).
 * Safe to run any time and as often as you like.
 */
export async function cleanupWorkspaces(opts: { maxWorkspaces?: number; maxOrphanDeletes?: number } = {}) {
  const maxWs = opts.maxWorkspaces ?? 5;
  let purged = 0, pending = 0;
  try {
    let start: Record<string, unknown> | undefined;
    const found: Workspace[] = [];
    for (let page = 0; page < 5 && found.length < maxWs; page++) {
      const r = await db.send(new ScanCommand({
        TableName: WS_TABLE,
        FilterExpression: "deleted = :t",
        ExpressionAttributeValues: { ":t": true },
        ExclusiveStartKey: start,
      }));
      found.push(...((r.Items as Workspace[]) || []));
      start = r.LastEvaluatedKey as Record<string, unknown> | undefined;
      if (!start) break;
    }
    for (const ws of found.slice(0, maxWs)) {
      if (await purgeWorkspace(ws)) purged++; else pending++;
    }
  } catch (e) { console.error("[workspaces] cleanup tombstones", e); }
  const orphans = await cleanupOrphanAiFiles(opts.maxOrphanDeletes ?? 50);
  return { purged, pending, orphans };
}

/** Deletes AI copies (under AI_PREFIX) older than a day that no workspace
 *  refers to. Gives up (deletes nothing) if it can't read every workspace
 *  this run, so it never deletes a file that's still in use. */
async function cleanupOrphanAiFiles(maxDeletes: number): Promise<{ deleted: number; skipped?: string }> {
  const referenced = new Set<string>();
  let start: Record<string, unknown> | undefined;
  let pages = 0;
  try {
    do {
      const r = await db.send(new ScanCommand({ TableName: WS_TABLE, ProjectionExpression: "files", ExclusiveStartKey: start }));
      for (const it of (r.Items || []) as { files?: WsFile[] }[]) for (const f of it.files || []) if (f.aiFileId) referenced.add(f.aiFileId);
      start = r.LastEvaluatedKey as Record<string, unknown> | undefined;
      if (++pages >= 30 && start) return { deleted: 0, skipped: "too many workspaces to check in one run" };
    } while (start);
  } catch (e) {
    console.error("[workspaces] orphan scan", e);
    return { deleted: 0, skipped: "scan failed" };
  }
  const cutoff = Date.now() - 24 * 60 * 60 * 1000;
  const doomed: string[] = [];
  try {
    let token: string | undefined;
    for (let n = 0; n < 10; n++) {
      const page = await s3().send(new ListObjectsV2Command({ Bucket: AI_BUCKET, Prefix: AI_PREFIX, ContinuationToken: token, MaxKeys: 1000 }));
      for (const o of page.Contents || []) {
        if (o.Key && !referenced.has(o.Key) && o.LastModified && o.LastModified.getTime() < cutoff) doomed.push(o.Key);
        if (doomed.length >= maxDeletes) break;
      }
      token = page.NextContinuationToken;
      if (doomed.length >= maxDeletes || !token) break;
    }
  } catch (e) {
    console.error("[workspaces] orphan list", e);
  }
  let deleted = 0;
  for (let i = 0; i < doomed.length; i += 10) {
    const r = await Promise.allSettled(doomed.slice(i, i + 10).map(Key => s3().send(new DeleteObjectCommand({ Bucket: AI_BUCKET, Key }))));
    deleted += r.filter(x => x.status === "fulfilled").length;
  }
  return { deleted };
}

// ─── Members ────────────────────────────────────────────────────────────────

router.post("/:id/members", rateLimitPerUser({ capacity: 30, refillPerSec: 0.2, bucket: "ws-members" }), async (req, res) => {
  try {
    const { userId } = (req as any).user as JWTPayload;
    const ws = await loadForMember(String(req.params.id), userId);
    if (!ws) { res.status(404).json({ error: "Workspace not found" }); return; }
    // Only the owner decides who's in. Otherwise any member could pull their
    // own friends (strangers to the owner) into someone else's workspace.
    if (ws.ownerId !== userId) { res.status(403).json({ error: "Only the person who made it can add people" }); return; }
    const me = ws.members.find(m => m.userId === userId)!;
    const ids: string[] = Array.isArray(req.body?.userIds) ? [...new Set<string>(req.body.userIds.map(String))] : [];
    const current = dedupeMembers(ws.members);
    const candidates: WsMember[] = [];
    for (const id of ids) {
      if (current.some(m => m.userId === id)) continue;
      if (current.length + candidates.length >= MAX_MEMBERS) break;
      if (!(await isFriend(userId, id))) continue;
      const u = await getUserById(id);
      if (!u) continue;
      candidates.push({ userId: id, username: u.username });
    }
    let added: WsMember[] = [];
    let out: Workspace = ws;
    if (candidates.length) {
      // Re-read and write only if the member list didn't change meanwhile, so
      // concurrent adds never duplicate anyone or go past the cap.
      const r = await writeMembers(ws.workspaceId, (cur) => {
        const fresh = candidates.filter(c => !cur.some(m => m.userId === c.userId)).slice(0, Math.max(0, MAX_MEMBERS - cur.length));
        added = fresh;
        return fresh.length ? [...cur, ...fresh] : null;
      });
      if (!r) { res.status(404).json({ error: "Workspace not found" }); return; }
      out = r.ws;
      if (!r.changed) added = [];
      if (!added.length && candidates.length && dedupeMembers(out.members).length >= MAX_MEMBERS) {
        res.status(409).json({ error: `Couldn't add them. A workspace holds up to ${MAX_MEMBERS} people.` });
        return;
      }
    }
    if (added.length) {
      const now = Date.now();
      await Promise.all(added.map(m => db.send(new PutCommand({ TableName: WS_MEMBERS_TABLE, Item: { userId: m.userId, workspaceId: ws.workspaceId, joinedAt: now } }))));
      await addMessage({ workspaceId: ws.workspaceId, role: "event", authorId: userId, authorName: me.username, text: `${me.username} added ${added.map(a => a.username).join(", ")}` });
    }
    res.json({ workspace: publicWorkspace(out), added });
  } catch (err) {
    console.error("[workspaces] add members", err);
    res.status(500).json({ error: "Couldn't add people" });
  }
});

router.delete("/:id/members/:memberId", async (req, res) => {
  try {
    const { userId } = (req as any).user as JWTPayload;
    const ws = await loadForMember(req.params.id, userId);
    if (!ws) { res.status(404).json({ error: "Workspace not found" }); return; }
    const target = req.params.memberId;
    if (target !== userId && ws.ownerId !== userId) { res.status(403).json({ error: "Only the person who made it can remove people" }); return; }
    if (target === ws.ownerId) { res.status(400).json({ error: "The owner can delete the workspace instead" }); return; }
    const gone = ws.members.find(m => m.userId === target);
    if (!gone) { res.json({ workspace: publicWorkspace(ws) }); return; }
    // Removes every copy (an old duplicate too).
    const r = await writeMembers(ws.workspaceId, (cur, w) =>
      (w.members || []).some(m => m.userId === target) ? cur.filter(m => m.userId !== target) : null);
    if (!r) { res.status(404).json({ error: "Workspace not found" }); return; }
    await db.send(new DeleteCommand({ TableName: WS_MEMBERS_TABLE, Key: { userId: target, workspaceId: ws.workspaceId } }));
    if (!r.changed) { res.json(target === userId ? { ok: true } : { workspace: publicWorkspace(r.ws) }); return; }
    await addMessage({ workspaceId: ws.workspaceId, role: "event", authorId: userId, authorName: gone.username, text: target === userId ? `${gone.username} left` : `${gone.username} was removed` });
    // The person who left can't see the workspace any more, so don't send it back to them.
    res.json(target === userId ? { ok: true } : { workspace: publicWorkspace(r.ws) });
  } catch (err) {
    console.error("[workspaces] remove member", err);
    res.status(500).json({ error: "Couldn't remove them" });
  }
});

// ─── Files ──────────────────────────────────────────────────────────────────

router.post("/:id/files", rateLimitPerUser({ capacity: 30, refillPerSec: 0.2, bucket: "ws-files" }), async (req, res) => {
  try {
    const { userId } = (req as any).user as JWTPayload;
    const ws = await loadForMember(String(req.params.id), userId);
    if (!ws) { res.status(404).json({ error: "Workspace not found" }); return; }
    const me = ws.members.find(m => m.userId === userId)!;
    const name = safeFileName(String(req.body?.name || ""), 200, "");
    const rawSize = Number(req.body?.size);
    // NaN can't be stored in DynamoDB, and a negative size is nonsense.
    const size = Number.isFinite(rawSize) && rawSize > 0 ? Math.floor(rawSize) : 0;
    if (!name) { res.status(400).json({ error: "File name missing" }); return; }
    if (ws.files.length >= MAX_FILES) { res.status(400).json({ error: `This workspace is full (${MAX_FILES} files)` }); return; }

    const file: WsFile = {
      // mime is capped so one member can't push the workspace item past
      // DynamoDB's 400 KB limit and break it for everyone.
      fileId: uuid(), name, size, mime: String(req.body?.mime || "").slice(0, 100),
      fromId: userId, fromName: me.username, at: Date.now(),
    };
    const kind = aiKindFor(name);
    let data = typeof req.body?.data === "string" ? (req.body.data as string) : "";
    // Drop the body's reference so only one copy of the bytes is alive.
    if (req.body) req.body.data = undefined;
    if (kind && aiKey()) {
      const limit = Math.min(MAX_AI_FILE_BYTES, aiLimitFor(kind.mime));
      // Decoded size from the base64 length, before decoding anything.
      const approx = Math.floor((data.length * 3) / 4);
      if (!data) {
        if (size > limit) file.aiNote = `over ${fmtMb(limit)}`;
      } else if (approx > limit + 2) {
        file.aiNote = `over ${fmtMb(limit)}`;
      } else {
        // Buffer is already a Uint8Array: no second copy.
        const bytes: Uint8Array = Buffer.from(data, "base64");
        data = "";
        const problem = aiProblem(kind.mime, bytes);
        if (problem) file.aiNote = problem;
        else {
          const user = await getUserById(userId);
          if (!user || !(await reserveAiStorage(user, bytes.byteLength))) {
            file.aiNote = "your AI file space is full";
          } else {
            try {
              const up = await uploadForAi(ws.workspaceId, file.fileId, bytes, kind.mime);
              // Counted at what we keep (a PDF's text is usually much smaller).
              const counted = Math.min(up.bytes, bytes.byteLength);
              await releaseAiStorage(userId, bytes.byteLength - counted);
              file.aiFileId = up.key;
              file.aiKind = kind.kind;
              file.aiOwnerId = userId;
              file.aiBytes = counted;
            } catch (e) {
              if (e instanceof NotReadableError) file.aiNote = e.message;
              else console.warn("[workspaces] AI upload failed", e);
              await releaseAiStorage(userId, bytes.byteLength);
            }
          }
        }
      }
    }
    const out = await updateWs(ws.workspaceId,
      "SET #f = list_append(#f, :add), fileCount = if_not_exists(fileCount, :base) + :one, updatedAt = :now",
      { ":add": [file], ":max": MAX_FILES, ":base": ws.files.length, ":one": 1 }, "size(#f) < :max", { "#f": "files" });
    if (!out) {
      if (file.aiFileId) await deleteAiCopies([file]);
      res.status(409).json({ error: `Couldn't add the file. The workspace may be full (${MAX_FILES} files) or deleted.` });
      return;
    }
    await addMessage({ workspaceId: ws.workspaceId, role: "event", authorId: userId, authorName: me.username, text: `${me.username} added ${name}` });
    res.status(201).json({ workspace: publicWorkspace(out), fileId: file.fileId, aiReadable: !!file.aiFileId, ...(file.aiNote ? { aiNote: file.aiNote } : {}) });
  } catch (err) {
    console.error("[workspaces] add file", err);
    res.status(500).json({ error: "Couldn't add the file" });
  }
});

router.delete("/:id/files/:fileId", async (req, res) => {
  try {
    const { userId } = (req as any).user as JWTPayload;
    const ws = await loadForMember(req.params.id, userId);
    if (!ws) { res.status(404).json({ error: "Workspace not found" }); return; }
    const f = ws.files.find(x => x.fileId === req.params.fileId);
    if (!f) { res.json({ workspace: publicWorkspace(ws) }); return; }
    if (f.fromId !== userId && ws.ownerId !== userId) { res.status(403).json({ error: "Only whoever added it can remove it" }); return; }
    const out = await removeFile(ws.workspaceId, f.fileId);
    if (!out) { res.status(404).json({ error: "Workspace not found" }); return; }
    if (out === "missing") { res.json({ workspace: publicWorkspace(ws) }); return; }
    await deleteAiCopies([f]);
    res.json({ workspace: publicWorkspace(out) });
  } catch (err) {
    console.error("[workspaces] remove file", err);
    res.status(500).json({ error: "Couldn't remove the file" });
  }
});

/** The AI copy is gone or unusable: stop sending it to the AI (clear
 *  aiFileId), delete the copy and give the space back, so later questions
 *  work. */
async function markUnreadable(wsId: string, file: WsFile, why = "VORP AI couldn't open it") {
  for (let attempt = 0; attempt < 3; attempt++) {
    const ws = await getWorkspace(wsId);
    if (!ws) return;
    const idx = ws.files.findIndex(x => x.fileId === file.fileId);
    if (idx < 0 || ws.files[idx].aiFileId !== file.aiFileId) return;
    const out = await updateWs(wsId,
      `REMOVE #f[${idx}].aiFileId, #f[${idx}].aiKind SET #f[${idx}].aiNote = :why, updatedAt = :now`,
      { ":fid": file.fileId, ":aid": file.aiFileId, ":why": why },
      `#f[${idx}].fileId = :fid AND #f[${idx}].aiFileId = :aid`, { "#f": "files" });
    if (out) { await deleteAiCopies([file]); return; }
  }
}

// ─── Ask the AI ─────────────────────────────────────────────────────────────

const CREATE_FILE_TOOL = {
  type: "function" as const,
  function: {
    name: "create_file",
    description: "Create a text file (for example .md, .csv, .txt, .json or code) and send it to everyone in the workspace. Use this when someone asks for a file, a document, a table to download, or a rewritten version of a file. Give a short, clear file name with an extension. Scripts and programs can't be created: other types are saved as .txt.",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string", description: "File name with extension, e.g. summary.md" },
        content: { type: "string", description: "The full file contents" },
      },
      required: ["name", "content"],
      additionalProperties: false,
    },
  },
};

function systemPrompt(ws: Workspace): string {
  return [
    `You are VORP AI, the shared assistant in a VORP workspace called "${ws.name}".`,
    `VORP is an app for sending files between friends. A workspace is a few people working together on a set of files. Everyone in it sees this same conversation.`,
    `People in the workspace: ${dedupeMembers(ws.members).map(m => m.username).join(", ")}.`,
    `Each user message starts with the name of the person who wrote it. Several people may be talking, so keep track of who asked what, and when it helps, address people by name.`,
    `The workspace files you can read are attached at the start, each inside <file> tags. Refer to files by name. If a question needs a file you can't read, say so plainly.`,
    `When someone wants a file (a summary, a table, a rewrite, a draft), use the create_file tool. The file is sent to everyone in the workspace.`,
    `Be direct and useful. Use short paragraphs, and lists or tables when they make things clearer. Don't pad answers.`,
  ].join("\n");
}

const nameList = (names: string[], max = 60) =>
  names.length > max ? `${names.slice(0, max).join(", ")} and ${names.length - max} more` : names.join(", ");

const attr = (s: string) => s.replace(/["<>&]/g, "_");

/** The first user turn: the attached files plus a note on the rest. */
function buildIntro(ws: Workspace, copies: AiCopy[], skipped: WsFile[]): ChatMsg {
  const ids = new Set(copies.map(c => c.file.fileId));
  const skippedIds = new Set(skipped.map(f => f.fileId));
  const unreadable = ws.files.filter(f => !ids.has(f.fileId) && !skippedIds.has(f.fileId) && !f.aiFileId);
  const content: ChatPart[] = [];
  for (const c of copies) {
    if (c.dataUrl) {
      content.push({ type: "image_url", image_url: { url: c.dataUrl } });
      content.push({ type: "text", text: `(The image above is ${c.file.name}, added by ${c.file.fromName}.)` });
    } else {
      content.push({ type: "text", text: `<file name="${attr(c.file.name)}" added_by="${attr(c.file.fromName)}">\n${c.text}\n</file>` });
    }
  }
  const listing = [
    copies.length ? `Files attached above: ${nameList(copies.map(c => c.file.name))}.` : "No readable files are attached.",
    skipped.length ? `Also in the workspace, but left out of this question because there was too much to read at once: ${nameList(skipped.map(f => f.name))}. If the question needs one of them, say so and suggest removing some files.` : "",
    unreadable.length ? `Also in the workspace, but not readable by you (too big or an unsupported type): ${nameList(unreadable.map(f => f.name))}.` : "",
  ].filter(Boolean).join("\n");
  content.push({ type: "text", text: listing });
  return { role: "user", content };
}

function buildThread(history: WsMessage[], askerName: string, question: string): ChatMsg[] {
  const msgs: ChatMsg[] = [];
  for (const m of history) {
    if (m.role === "event") continue;
    if (m.role === "user") msgs.push({ role: "user", content: `${m.authorName}: ${m.text}` });
    else {
      // Keep turns alternating (the intro turn before this is a user turn).
      if (msgs.length && msgs[msgs.length - 1].role === "assistant") continue;
      msgs.push({ role: "assistant", content: m.text || "(no reply)" });
    }
  }
  msgs.push({ role: "user", content: `${askerName}: ${question}` });
  return msgs;
}

const threadTokens = (msgs: ChatMsg[]) =>
  msgs.reduce((s, m) => s + 8 + (typeof m.content === "string" ? estTokens(m.content) : 0), 0);

class TooBigError extends Error {}

/** Loads the AI copies and shrinks the request under INPUT_TOKEN_CAP,
 *  dropping the biggest (then oldest) files first. A copy that's gone is
 *  marked unreadable and left out. Token counts are estimates. */
async function fitContext(
  ws: Workspace, history: WsMessage[], asker: string, question: string,
): Promise<{ copies: AiCopy[]; skipped: WsFile[]; history: WsMessage[]; tokens: number }> {
  const candidates = ws.files.filter(f => f.aiFileId).slice(-MAX_FILES_IN_CONTEXT);
  // undefined = couldn't read it this time; null = it's gone.
  const loaded = await Promise.all(candidates.map(f => loadAiCopy(f).catch(e => {
    console.warn("[workspaces] load AI copy", e);
    return undefined;
  })));
  let copies: AiCopy[] = [];
  const skipped: WsFile[] = [];
  let images = 0;
  // Newest first, so the image cap keeps the latest images.
  for (let i = candidates.length - 1; i >= 0; i--) {
    const f = candidates[i], c = loaded[i];
    if (c === null) {
      const legacy = !f.aiFileId!.startsWith(AI_PREFIX);
      await markUnreadable(ws.workspaceId, f, legacy ? "added before an update, so add it again" : "VORP AI couldn't open it");
    } else if (!c || (c.dataUrl && ++images > MAX_IMAGES_IN_CONTEXT)) skipped.push(f);
    else copies.unshift(c);
  }

  let hist = history;
  const fixed = estTokens(systemPrompt(ws) + JSON.stringify(CREATE_FILE_TOOL)) + 200;
  const total = () => fixed + threadTokens(buildThread(hist, asker, question)) + copies.reduce((s, c) => s + c.tokens + 30, 0);
  let tokens = total();
  while (tokens > INPUT_TOKEN_CAP) {
    if (copies.length) {
      const biggest = copies.reduce((a, b) => (b.tokens > a.tokens || (b.tokens === a.tokens && b.file.at < a.file.at) ? b : a));
      skipped.push(biggest.file);
      copies = copies.filter(c => c !== biggest);
    } else if (hist.length > 4) {
      hist = hist.slice(-4);
    } else {
      throw new TooBigError();
    }
    tokens = total();
  }
  return { copies, skipped, history: hist, tokens };
}

/** Some models write their reasoning into the answer between <think> tags. */
const stripThinking = (s: string) => s.replace(/<think>[\s\S]*?<\/think>/g, "").trim();

router.post("/:id/ask", rateLimitPerUser({ capacity: 30, refillPerSec: 0.2, bucket: "ws-ask" }), async (req, res) => {
  const { userId } = (req as any).user as JWTPayload;
  let ws: Workspace | null = null;
  let lock = 0;
  let answeringSince = 0;
  try {
    ws = await loadForMember(String(req.params.id), userId);
    if (!ws) { res.status(404).json({ error: "Workspace not found" }); return; }
    if (!aiKey()) { res.status(503).json({ error: "VORP AI isn't switched on yet. Try again later." }); return; }
    const question = String(req.body?.text || "").trim().slice(0, 8000);
    if (!question) { res.status(400).json({ error: "Type a question" }); return; }

    lock = await claimAsk(userId);
    if (!lock) { res.status(429).json({ error: "VORP AI is still answering your last question. Ask again when it's done." }); return; }
    // Read after taking the lock so the previous answer's cost is counted.
    const user = await getUserById(userId);
    if (!user) { res.status(401).json({ error: "User not found" }); return; }
    const usage = aiUsage(user);
    const when = new Date(usage.resets).toLocaleDateString("en-US", { month: "long", day: "numeric" });
    const outOfAllowance = () => res.status(402).json({
      error: `You've used this month's AI allowance. It resets on ${when}.`,
      usage,
    });
    if (usage.left <= 0) { outOfAllowance(); return; }
    const budgetLeft = Math.max(0, usage.budgetUsd - usage.spentUsd);

    const me = ws.members.find(m => m.userId === userId)!;
    const history = await listMessages(ws.workspaceId, 0, HISTORY_MESSAGES, true);

    let fit;
    try { fit = await fitContext(ws, history, me.username, question); } catch (e) {
      if (e instanceof TooBigError) { res.status(413).json({ error: "This conversation is too long for VORP AI to read in one go. Try a shorter question." }); return; }
      throw e;
    }
    let copies = fit.copies;
    const skipped = fit.skipped;

    const outPerToken = (PRICE.output * SAFETY) / 1e6;
    const inPerToken = (PRICE.input * SAFETY) / 1e6;
    let inputTokens = fit.tokens;
    const roomFor = (spentSoFar: number) => Math.min(MAX_OUTPUT_TOKENS, Math.floor((budgetLeft - spentSoFar - inputTokens * inPerToken) / outPerToken));
    if (roomFor(0) < MIN_OUTPUT_TOKENS) {
      if (usage.spentUsd > 0 && budgetLeft < 0.05) { outOfAllowance(); return; }
      res.status(402).json({
        error: `There isn't enough of this month's AI allowance left for a question over this many files. Remove some files, or wait until ${when}.`,
        usage,
      });
      return;
    }

    answeringSince = Date.now();
    const marked = await updateWs(ws.workspaceId, "SET answering = :a, updatedAt = :now", { ":a": { byName: me.username, since: answeringSince, at: answeringSince } });
    if (!marked) { answeringSince = 0; res.status(404).json({ error: "Workspace not found" }); return; }
    ws = marked;
    const userMsg = await addMessage({ workspaceId: ws.workspaceId, role: "user", authorId: userId, authorName: me.username, text: question });

    const messages: ChatMsg[] = [
      { role: "system", content: systemPrompt(ws) },
      buildIntro(ws, copies, skipped),
      ...buildThread(fit.history, me.username, question),
    ];
    const created: { name: string; content: string }[] = [];
    const texts: string[] = [];
    let refused = false;
    let spent = 0;
    let counted = false;
    let retried400 = false;

    for (let round = 0; round < MAX_ROUNDS; round++) {
      const maxTokens = roomFor(spent);
      if (maxTokens < MIN_OUTPUT_TOKENS) break; // allowance used up mid-answer
      lock = await refreshAsk(userId, lock);
      if (!lock) break; // lock lost (shouldn't happen); stop spending
      if (round > 0) await heartbeatAnswering(ws.workspaceId, answeringSince);

      // Charge the most this round can cost BEFORE calling, then settle to
      // the real cost. If the request dies mid-call, it stays charged.
      const reserve = inputTokens * inPerToken + maxTokens * outPerToken;
      const countNow = counted ? 0 : 1;
      await chargeAi(userId, reserve, countNow);
      counted = true;
      let resp: ChatResp;
      try {
        resp = await chat({ messages, tools: [CREATE_FILE_TOOL], tool_choice: "auto", max_tokens: maxTokens }, CALL_TIMEOUT_MS);
      } catch (e) {
        // An error answer from the API isn't billed: give the reservation
        // back. A timeout or dropped connection may have been, so keep it.
        if (e instanceof AiError) {
          await chargeAi(userId, -reserve, -countNow);
          if (countNow) counted = false;
        }
        if (e instanceof AiError && e.status === 400 && !retried400 && copies.length) {
          // One bad file shouldn't break the question. Images are the likeliest
          // thing to be refused, so try once more without them (or, with none,
          // without any files).
          retried400 = true;
          console.warn("[workspaces] 400, retrying with fewer files", e.message);
          const imgs = copies.filter(c => c.dataUrl);
          const drop = imgs.length ? imgs : copies;
          skipped.push(...drop.map(c => c.file));
          copies = copies.filter(c => !drop.includes(c));
          messages[1] = buildIntro(ws, copies, skipped);
          round--;
          continue;
        }
        throw e;
      }
      // No usage reported: keep the reservation as the cost.
      const actual = resp.usage ? costOf(resp.usage) : reserve;
      await chargeAi(userId, actual - reserve, 0);
      spent += actual;
      inputTokens = (resp.usage?.prompt_tokens || inputTokens) + (resp.usage?.completion_tokens || 0) + 500;

      const choice = resp.choices?.[0];
      if (!choice) throw new AiError(502, "NVIDIA API: no answer in the response");
      if (choice.finish_reason === "content_filter") { refused = true; break; }
      const text = stripThinking(choice.message.content || "");
      if (text) texts.push(text);
      const calls = choice.message.tool_calls || [];
      if (!calls.length) break;

      messages.push({ role: "assistant", content: choice.message.content ?? null, tool_calls: calls });
      for (const call of calls) {
        let input: { name?: unknown; content?: unknown } | null = null;
        try { input = JSON.parse(call.function?.arguments || "null"); } catch {}
        if (call.function?.name !== "create_file" || typeof input?.name !== "string" || typeof input?.content !== "string") {
          messages.push({ role: "tool", tool_call_id: call.id, content: "That didn't work: give a name and the content." });
          continue;
        }
        const name = safeCreatedName(input.name);
        created.push({ name, content: input.content });
        messages.push({ role: "tool", tool_call_id: call.id, content: `Created ${name}. It's being sent to everyone in the workspace.` });
      }
    }

    let answer = texts.join("\n\n");
    if (refused) answer = "I can't help with that one.";
    if (!answer && created.length) answer = `Made ${created.map(c => c.name).join(", ")}.`;
    if (!answer) answer = "I couldn't finish that answer within your AI allowance. Try a shorter question or fewer files.";

    // Files the AI made become workspace files too, so follow-ups can use them.
    const newFiles: WsFile[] = [];
    for (const c of created) {
      const bytes = new TextEncoder().encode(c.content);
      const file: WsFile = {
        fileId: uuid(), name: c.name, size: bytes.byteLength, mime: "text/plain",
        fromId: "vorp-ai", fromName: "VORP AI", at: Date.now(),
      };
      if (aiKindFor(c.name)?.kind === "document" && bytes.byteLength <= AI_LIMITS.text) {
        if (await reserveAiStorage(user, bytes.byteLength)) {
          try {
            file.aiFileId = (await uploadForAi(ws.workspaceId, file.fileId, bytes, "text/plain")).key;
            file.aiKind = "document"; file.aiOwnerId = userId; file.aiBytes = bytes.byteLength;
          } catch { await releaseAiStorage(userId, bytes.byteLength); }
        } else file.aiNote = "AI file space is full";
      }
      newFiles.push(file);
    }
    // Append only what we made (never write back our stale copy, which would
    // undo files, people or removals that happened while the AI was thinking).
    if (newFiles.length) {
      const fresh = await getWorkspace(ws.workspaceId);
      const room = Math.max(0, MAX_FILES - (fresh?.files.length ?? MAX_FILES));
      const keep = newFiles.slice(0, room);
      const out = keep.length
        ? await updateWs(ws.workspaceId, "SET #f = list_append(#f, :add), fileCount = if_not_exists(fileCount, :base) + :n, updatedAt = :now",
            { ":add": keep, ":base": fresh?.files.length ?? 0, ":n": keep.length }, undefined, { "#f": "files" })
        : null;
      const dropped = out ? newFiles.slice(keep.length) : newFiles;
      await deleteAiCopies(dropped);
      if (out) ws = out;
    }

    const allFiles = [...ws.files, ...newFiles.filter(f => !ws!.files.some(x => x.fileId === f.fileId))];
    const sources = [...new Set(allFiles.filter(f => answer.includes(f.name)).map(f => f.name))].slice(0, 8);
    const aiMsg = await addMessage({
      workspaceId: ws.workspaceId, role: "ai", authorId: "vorp-ai", authorName: "VORP AI", text: answer,
      ...(sources.length ? { sources } : {}), ...(created.length ? { created: created.map(c => c.name) } : {}),
    });
    const cleared = await clearAnswering(ws.workspaceId, answeringSince);
    answeringSince = 0;
    if (cleared) ws = cleared;

    res.json({ messages: [userMsg, aiMsg], created, workspace: publicWorkspace(ws), usage: aiUsage(user, { count: counted ? 1 : 0, usd: spent }) });
  } catch (err) {
    console.error("[workspaces] ask", err);
    // Usage was already charged round by round, so nothing to settle here.
    let msg = "VORP AI couldn't answer right now. Try again in a minute.";
    if (err instanceof AiError && err.status === 429) msg = "VORP AI is busy right now. Try again in a minute.";
    else if (err instanceof AiError && err.status === 400) msg = "VORP AI couldn't read one of the files. Try removing it and asking again.";
    if (!res.headersSent) res.status(502).json({ error: msg });
  } finally {
    if (ws && answeringSince) { try { await clearAnswering(ws.workspaceId, answeringSince); } catch {} }
    if (lock) await releaseAsk(userId, lock);
  }
});

export default router;
