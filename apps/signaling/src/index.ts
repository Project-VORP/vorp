export interface Env {
  SIGNALING: DurableObjectNamespace;
  /** Shared with the API worker's admin console. Gates /debug and
   *  /broadcast. Must be sent in the `x-admin-secret` header. */
  ADMIN_SECRET?: string;
  /** Same HS256 secret the API signs session JWTs with. When set, tokens
   *  are verified locally first (cheap, and still works if the API is
   *  briefly unreachable). Without it, tokens are verified by asking the
   *  API (GET /api/friends/ids) who they belong to. */
  JWT_SECRET?: string;
  /** "1" = reject any `register` without a verifiable token. */
  SIGNAL_REQUIRE_AUTH?: string;
  /** Optional override for the per-IP connection cap (default 32, per shard). */
  SIGNAL_MAX_CONN_PER_IP?: string;
  /** Number of Durable Object shards users are spread over (default 1).
   *  1 = the single "global" object, exactly as before sharding existed.
   *  Changing it re-homes every user (all sockets reconnect anyway, since
   *  a deploy restarts the objects). */
  SIGNAL_SHARDS?: string;
  /** Service binding to the vorp-api Worker (wrangler.toml [[services]]).
   *  Used to verify tokens and fetch a user's real friend + block lists. */
  API?: { fetch: (req: Request | string, init?: RequestInit) => Promise<Response> };
  /** Fallback base URL when the binding isn't there. */
  API_BASE?: string;
}

// ─── Sharding ─────────────────────────────────────────────────────────────
//
// Every user has one home shard: fnv1a(userId) % K. Their socket, relations,
// tokenVersion cache, offline queue, rate limits and the rooms they create
// live there. Anything addressed to another user goes to that user's home
// shard over an internal stub fetch (`/__internal/rpc`), which runs the
// recipient-side checks. With K = 1 every call is a direct method call on
// the one object, named "global" so existing state carries over.

const MAX_SHARDS = 256;
const SHARD_HEADER = "x-vorp-shard";
const RPC_PATH = "/__internal/rpc";

function shardCount(env: Pick<Env, "SIGNAL_SHARDS">): number {
  const n = Math.floor(Number(env.SIGNAL_SHARDS));
  return Number.isFinite(n) && n >= 1 ? Math.min(n, MAX_SHARDS) : 1;
}

/** 32-bit FNV-1a over the id's UTF-8 bytes. */
export function fnv1a(s: string): number {
  let h = 0x811c9dc5;
  for (const b of new TextEncoder().encode(s)) {
    h ^= b;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

export function shardOf(userId: string, k: number): number {
  return k <= 1 ? 0 : fnv1a(userId) % k;
}

function shardName(i: number, k: number): string {
  return k <= 1 ? "global" : `u:${i}`;
}

function shardStub(env: Env, i: number, k: number): DurableObjectStub {
  return env.SIGNALING.get(env.SIGNALING.idFromName(shardName(i, k)));
}

// ─── Session JWT check (HS256, WebCrypto) ─────────────────────────────────
function b64urlToBytes(s: string): Uint8Array {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4);
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

interface SessionClaims { userId: string; username?: string; purpose?: string; exp?: number; tokenVersion?: number }

/** Decode a JWT payload WITHOUT checking the signature. Only used after the
 *  API has already accepted the same token (so its claims are authentic),
 *  or to pick a shard (the shard then verifies the token properly). */
function decodeJwtPayload(token: string): Record<string, unknown> | null {
  try {
    const parts = token.split(".");
    if (parts.length !== 3) return null;
    const p = JSON.parse(new TextDecoder().decode(b64urlToBytes(parts[1])));
    return p && typeof p === "object" ? p : null;
  } catch {
    return null;
  }
}

async function verifySessionJwt(token: string, secret: string): Promise<SessionClaims | null> {
  try {
    const parts = token.split(".");
    if (parts.length !== 3) return null;
    const header = JSON.parse(new TextDecoder().decode(b64urlToBytes(parts[0])));
    if (header?.alg !== "HS256") return null;
    const key = await crypto.subtle.importKey(
      "raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"],
    );
    const ok = await crypto.subtle.verify(
      "HMAC", key, b64urlToBytes(parts[2]), new TextEncoder().encode(`${parts[0]}.${parts[1]}`),
    );
    if (!ok) return null;
    const payload = JSON.parse(new TextDecoder().decode(b64urlToBytes(parts[1])));
    // The API always signs sessions with an expiry (7d); one without is not ours.
    if (typeof payload?.exp !== "number" || payload.exp * 1000 < Date.now()) return null;
    if (typeof payload?.nbf === "number" && payload.nbf * 1000 > Date.now() + 60_000) return null;
    // Purpose-scoped tokens (2fa-pending, register, contact…) aren't sessions.
    if (payload?.purpose) return null;
    if (typeof payload?.userId !== "string" || !payload.userId) return null;
    return payload as SessionClaims;
  } catch {
    return null;
  }
}

/** tokenVersion claim of a session token (absent = 0, like the API). */
function tokenVersionOf(p: Record<string, unknown> | SessionClaims | null | undefined): number {
  const v = Number((p as any)?.tokenVersion);
  return Number.isFinite(v) && v > 0 ? Math.floor(v) : 0;
}

/** Constant-time string compare (hash both sides, then XOR every byte). */
async function safeEqual(a: string, b: string): Promise<boolean> {
  const enc = new TextEncoder();
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(a)),
    crypto.subtle.digest("SHA-256", enc.encode(b)),
  ]);
  const x = new Uint8Array(ha), y = new Uint8Array(hb);
  let diff = a.length === b.length ? 0 : 1;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

async function isAdmin(request: Request, secret: string | undefined): Promise<boolean> {
  if (!secret) return false;
  const given = request.headers.get("x-admin-secret") || "";
  if (!given) return false;
  return safeEqual(given, secret);
}

// ─── Types ────────────────────────────────────────────────────────────────

/** Per-socket state. Persisted with serializeAttachment so it survives
 *  hibernation; mirrored in `this.state` so the hot path never
 *  deserializes. Must stay well under the 16 KiB attachment cap — friend
 *  lists live in `rel`, not here. */
interface WsAttachment {
  userId: string | null;
  username: string;
  /** true = identity came from a verified session token. */
  verified: boolean;
  /** Session token of a verified socket, kept so relations can be
   *  re-fetched when a friendship changes mid-session. */
  token: string | null;
  discovery: "everyone" | "connections" | "hidden";
  lat: number | null;
  lng: number | null;
  currentRoom: string | null;
  roomRole: "sender" | "receiver" | null;
  /** For a room creator: who the room was offered to (null = unknown). */
  roomInvitee: string | null;
  /** For a receiver: shard hosting the room when it isn't this one. */
  roomHost: number | null;
  /** For a room creator: the joiner, when they live on another shard. */
  roomPeer: string | null;
  ip: string;
}

function defaultAttachment(ip = ""): WsAttachment {
  return {
    userId: null, username: "Unknown", verified: false, token: null,
    discovery: "everyone", lat: null, lng: null,
    currentRoom: null, roomRole: null, roomInvitee: null, roomHost: null, roomPeer: null, ip,
  };
}

interface Rel {
  friends: Set<string>;
  blocks: Set<string>;
  /** true = lists came from the API for a verified user. false = lists the
   *  client claimed (compat mode only), which only ever restrict that
   *  user's OWN inbound/presence, never grant them access to anyone. */
  verified: boolean;
  /** Highest tokenVersion the API has confirmed for this user. Tokens
   *  below it are refused when we have to fall back to local checks. */
  tv: number;
}

interface StoredRel { friendIds: string[]; blockList: string[]; verified?: boolean; at?: number; tv?: number }

interface Room {
  sender: WebSocket | null;
  receiver: WebSocket | null;
  /** Joiner living on another shard (userId). Exclusive with `receiver`. */
  remoteReceiver: string | null;
  creatorId: string | null;
  invitedUserId: string | null;
}

/**
 * Signaling messages queued for delivery when the recipient is offline or
 * mid-reconnect. Stored per recipient under `pending:<userId>` on the
 * recipient's home shard.
 */
interface PendingMessage {
  msgId: string;
  payload: Record<string, unknown>;
  enqueuedAt: number;
  fromUserId: string | null;
  roomId: string | null;
  kind: "flow-request" | "flow-accepted" | "flow-declined" | "flow-cancelled";
}

type Reach = "ok" | "blocked" | "not-friends";
type DeliverStatus = "delivered" | "queued" | "dup" | "full" | "offline" | "dropped" | "error" | Exclude<Reach, "ok">;

/** A message from one user to another, handled on the recipient's shard. */
interface DeliverReq {
  op: "deliver";
  from: string;
  fromVerified: boolean;
  to: string;
  payload: Record<string, unknown>;
  /** Hold it if the recipient is offline (otherwise it is dropped). */
  queue?: { msgId: string; kind: PendingMessage["kind"]; roomId: string | null };
  /** flow-accept/decline: only the room's addressee may answer it. */
  invite?: { roomId: string; decline: boolean };
  /** flow-cancel: withdraw a queued request first (needs no friendship). */
  dropQueued?: string;
  /** false = the sender side refused; only `dropQueued` runs. */
  senderOk?: boolean;
}

type RpcReq =
  | DeliverReq
  | { op: "push"; to: string; payload: Record<string, unknown> }
  | { op: "presence"; userId: string; candidates: string[]; event: "online" | "offline" }
  | { op: "nearby"; me: string; lat: number; lng: number }
  | { op: "blocks"; from: string; to: string }
  | { op: "room-exists"; roomId: string }
  | { op: "room-join"; roomId: string; from: string; joinerOk: boolean }
  | { op: "room-signal"; roomId: string; from: string; out: Record<string, unknown> }
  | { op: "room-leave"; roomId: string; from: string; notify: boolean }
  | { op: "joiner-signal"; roomId: string; to: string; host: number; out: Record<string, unknown> }
  | { op: "joiner-left"; roomId: string; to: string; host: number };

interface NearbyCandidate { userId: string; username: string; discovery: WsAttachment["discovery"]; listsMe: boolean; blocksMe: boolean }

const NEARBY_METERS = 15;

function distanceMeters(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6_371_000;
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

const PENDING_TTL_MS        = 5 * 60 * 1000;   // drop queued messages after 5 min
const MAX_QUEUE_PER_USER    = 50;              // hard cap per recipient
const MAX_QUEUE_PER_SENDER  = 10;              // one sender can't fill a recipient's queue
const MAX_QUEUE_BYTES       = 1_500_000;       // per recipient; DO value limit is 2 MB
const STORAGE_KEY_PREFIX    = "pending:";      // pending:<userId> → PendingMessage[]
const PENDING_INDEX_KEY     = "pending-index"; // { userId: oldest enqueuedAt }
const REL_PREFIX            = "rel:";          // rel:<userId> → StoredRel
const SHARD_KEY             = "meta:shard";    // this object's shard index
const MAX_REL_IDS           = 5000;
const MAX_ID_LEN            = 128;
const MAX_BUFFERED_PER_SOCKET = 256;           // messages queued behind a slow handler
const REL_REFRESH_MIN_MS    = 30_000;          // per-user API refresh floor
const INVITE_TTL_MS         = 10 * 60 * 1000;
const MAX_INVITES           = 20_000;
const REL_CACHE_MAX         = 2_000;           // offline users' relations kept in memory
const DEFAULT_MAX_CONN_PER_IP = 32;
const API_TIMEOUT_MS        = 5_000;
const MAX_HASH_LEN          = 256;
/** Pending invites one sender may hold on a shard. Past it their own oldest
 *  goes, so a flood can only push out the flooder's invites. */
const MAX_INVITES_PER_SENDER = 64;

// Frame + field limits. Checked before (frame) or right after (fields)
// JSON.parse. The small-file fast path is the biggest legit frame: the app
// caps it at 700 KiB raw → ~956k chars of base64 plus a few hundred bytes
// of fields; Cloudflare itself refuses frames over 1 MiB.
const MAX_FRAME_BYTES       = 1_040_000;
const MAX_SMALL_FILE_B64    = 1_000_000;
const MAX_BUFFERED_BYTES_PER_SOCKET = 8 * 1024 * 1024;
/** Frames at or under this size are charged after parsing (so pings stay
 *  free); bigger ones are charged by size before parsing. */
const TINY_FRAME            = 64;
/** One rate-limit token per this many bytes (plus one), so a 1 MB frame
 *  costs ~32 small messages. */
const FRAME_TOKEN_BYTES     = 32 * 1024;
const MAX_NAME_LEN          = 1024;            // fileName / folderName
const MAX_MIME_LEN          = 256;
const MAX_SDP_JSON          = 64 * 1024;
const MAX_CANDIDATE_JSON    = 4 * 1024;
const MAX_HASH_LIST         = 20_000;          // more than fit in one 1 MiB frame anyway
const MAX_REASON_LEN        = 500;

function isId(x: unknown): x is string {
  return typeof x === "string" && x.length > 0 && x.length <= MAX_ID_LEN;
}

/** Optional string field: absent, or a string no longer than `max`. */
function optStr(x: unknown, max: number): boolean {
  return x === undefined || x === null || (typeof x === "string" && x.length <= max);
}

/** Optional size/count field: absent, or a finite non-negative number. */
function optNum(x: unknown): boolean {
  return x === undefined || x === null || (typeof x === "number" && Number.isFinite(x) && x >= 0);
}

function hashList(x: unknown): x is string[] {
  return Array.isArray(x) && x.length <= MAX_HASH_LIST &&
    x.every(h => typeof h === "string" && h.length <= MAX_HASH_LEN);
}

function boolList(x: unknown): x is boolean[] {
  return Array.isArray(x) && x.length <= MAX_HASH_LIST && x.every(b => typeof b === "boolean");
}

/** JSON size of a client-supplied value, or Infinity if it can't be encoded. */
function jsonLen(x: unknown): number {
  try { return JSON.stringify(x)?.length ?? 0; } catch { return Infinity; }
}

function frameLen(m: string | ArrayBuffer): number {
  return typeof m === "string" ? m.length : m.byteLength;
}

let warnedNoSecret = false;

function strIds(x: unknown): string[] {
  return Array.isArray(x) ? x.filter(isId).slice(0, MAX_REL_IDS) : [];
}

/** Token bucket. */
class Buckets {
  private m = new Map<string, { t: number; at: number }>();
  constructor(private cap: number, private perSec: number) {}
  take(key: string, n = 1): boolean {
    const now = Date.now();
    let b = this.m.get(key);
    if (!b) { b = { t: this.cap, at: now }; this.m.set(key, b); }
    b.t = Math.min(this.cap, b.t + ((now - b.at) / 1000) * this.perSec);
    b.at = now;
    if (b.t < n) return false;
    b.t -= n;
    return true;
  }
  prune() {
    const now = Date.now();
    for (const [k, b] of this.m) if (b.t + ((now - b.at) / 1000) * this.perSec >= this.cap) this.m.delete(k);
  }
}

export class SignalingServer {
  private ctx: DurableObjectState;
  private env: Env;
  private adminSecret: string | undefined;
  private jwtSecret: string | undefined;
  private requireAuth: boolean;
  private maxConnPerIp: number;
  /** Shard count and this object's index in it. */
  private k: number;
  private shard = 0;
  private stubs = new Map<number, DurableObjectStub>();

  // ── In-memory indexes. Rebuilt once from socket attachments after a wake,
  //    then maintained incrementally. Nothing on the hot path calls
  //    getWebSockets() or deserializeAttachment(). ──
  private state = new Map<WebSocket, WsAttachment>();
  private users = new Map<string, WebSocket>();
  private rooms = new Map<string, Room>();
  /** Relations of ONLINE users. */
  private rel = new Map<string, Rel>();
  /** Relations of offline users looked up lazily (bounded). */
  private relCache = new Map<string, Rel | null>();
  private relRefreshedAt = new Map<string, number>();
  /** roomId → who offered it to whom (from flow-request / warm-up). Lives
   *  on the offering user's shard, like the room. */
  private invites = new Map<string, { from: string; to: string; at: number }>();
  /** sender → how many of `invites` are theirs (MAX_INVITES_PER_SENDER). */
  private inviteCount = new Map<string, number>();
  /** roomId → who offered it to one of OUR users, so a join can be sent to
   *  the creator's shard. Lost on hibernation (then shards are asked). */
  private roomHints = new Map<string, { creator: string; at: number }>();
  private ipCount = new Map<string, number>();
  /** Recipients with queued messages → oldest enqueuedAt. Persisted. */
  private pendingIndex = new Map<string, number>();
  /** Per-user presence fan-outs run in order, so a quick
   *  offline→online can't arrive at a friend's shard reversed. */
  private presenceChain = new Map<string, Promise<void>>();

  private flowRateLimit = new Map<string, { count: number; resetAt: number }>();
  private msgBuckets = new Buckets(600, 50);      // per verified user / per IP; big frames cost more
  private regBuckets = new Buckets(20, 0.5);      // register attempts per IP
  private chains = new Map<WebSocket, { p: Promise<void>; depth: number; bytes: number }>();

  constructor(ctx: DurableObjectState, env: Env) {
    this.ctx = ctx;
    this.env = env;
    this.adminSecret = env.ADMIN_SECRET;
    this.jwtSecret = env.JWT_SECRET;
    this.requireAuth = env.SIGNAL_REQUIRE_AUTH === "1";
    this.k = shardCount(env);
    const cap = Number(env.SIGNAL_MAX_CONN_PER_IP);
    this.maxConnPerIp = Number.isFinite(cap) && cap > 0 ? cap : DEFAULT_MAX_CONN_PER_IP;
    this.ctx.blockConcurrencyWhile(async () => { await this.rebuild(); });
  }

  // ─── Wake / index maintenance ────────────────────────────────────────────

  private async rebuild(): Promise<void> {
    if (this.k > 1) {
      const s = await this.ctx.storage.get<number>(SHARD_KEY);
      if (typeof s === "number" && s >= 0 && s < this.k) this.shard = s;
    }
    const online: string[] = [];
    for (const ws of this.ctx.getWebSockets()) {
      const raw = ws.deserializeAttachment() as Partial<WsAttachment> | null;
      const att: WsAttachment = { ...defaultAttachment(), ...(raw || {}) };
      this.state.set(ws, att);
      if (att.ip) this.ipCount.set(att.ip, (this.ipCount.get(att.ip) || 0) + 1);
      if (att.userId) {
        this.users.set(att.userId, ws);
        online.push(att.userId);
      }
      if (att.currentRoom && !(att.roomRole === "receiver" && att.roomHost !== null)) {
        let room = this.rooms.get(att.currentRoom);
        if (!room) { room = { sender: null, receiver: null, remoteReceiver: null, creatorId: null, invitedUserId: null }; this.rooms.set(att.currentRoom, room); }
        if (att.roomRole === "sender") {
          room.sender = ws; room.creatorId = att.userId; room.invitedUserId = att.roomInvitee;
          room.remoteReceiver = att.roomPeer;
        } else if (att.roomRole === "receiver") room.receiver = ws;
      }
    }
    // Relations only for users that are actually connected.
    for (let i = 0; i < online.length; i += 128) {
      const keys = online.slice(i, i + 128).map(u => REL_PREFIX + u);
      const got = await this.ctx.storage.get<StoredRel>(keys);
      for (const uid of online.slice(i, i + 128)) {
        const r = this.toRel(got.get(REL_PREFIX + uid));
        const att = this.state.get(this.users.get(uid)!)!;
        // A verified socket whose stored lists are gone/legacy gets empty
        // lists rather than unverified ones.
        const rel = r && (r.verified || !att.verified)
          ? r
          : { friends: new Set<string>(), blocks: r?.blocks ?? new Set<string>(), verified: att.verified, tv: r?.tv ?? 0 };
        this.rel.set(uid, rel);
      }
    }
    // Pending queue index (small). One-time migration from the old layout,
    // which had no index and was hydrated by listing every pending key.
    const idx = await this.ctx.storage.get<Record<string, number>>(PENDING_INDEX_KEY);
    if (idx) {
      for (const [u, t] of Object.entries(idx)) if (typeof t === "number") this.pendingIndex.set(u, t);
    } else {
      const stored = await this.ctx.storage.list<PendingMessage[]>({ prefix: STORAGE_KEY_PREFIX });
      for (const [key, list] of stored) {
        if (Array.isArray(list) && list.length) {
          this.pendingIndex.set(key.slice(STORAGE_KEY_PREFIX.length), Math.min(...list.map(m => m.enqueuedAt || 0)));
        }
      }
      await this.savePendingIndex();
      // The old code also kept a permanent 60 s alarm; replace it with an
      // on-demand one.
      await this.ctx.storage.deleteAlarm();
    }
    await this.scheduleAlarm();
  }

  private toRel(s: StoredRel | undefined | null): Rel | null {
    if (!s || !Array.isArray(s.friendIds)) return null;
    return {
      friends: new Set(strIds(s.friendIds)),
      blocks: new Set(strIds(s.blockList)),
      // Records written before this version carry no flag. They were
      // built from client-claimed lists (JWT_SECRET was never set), so
      // they are NOT trusted as verified.
      verified: s.verified === true,
      tv: typeof s.tv === "number" && s.tv > 0 ? s.tv : 0,
    };
  }

  /** Replace a user's relations (never merges lists — a lifted block or a
   *  removed friend must actually go away). The tokenVersion only rises. */
  private async applyRel(uid: string, rel: Rel, persist: boolean): Promise<void> {
    const prevTv = (this.rel.get(uid) ?? (await this.getRel(uid)))?.tv ?? 0;
    const next: Rel = { ...rel, tv: Math.max(prevTv, rel.tv || 0) };
    this.rel.set(uid, next);
    this.relCache.delete(uid);
    if (persist || next.tv !== prevTv) {
      const stored: StoredRel = { friendIds: [...next.friends], blockList: [...next.blocks], verified: next.verified, at: Date.now(), tv: next.tv };
      await this.ctx.storage.put(REL_PREFIX + uid, stored);
    }
  }

  /** Relations for any user homed here: in-memory for online users, lazily
   *  from storage (cached, bounded) for offline ones. */
  private async getRel(uid: string): Promise<Rel | null> {
    const live = this.rel.get(uid);
    if (live) return live;
    if (this.relCache.has(uid)) return this.relCache.get(uid)!;
    const r = this.toRel(await this.ctx.storage.get<StoredRel>(REL_PREFIX + uid));
    if (this.relCache.size >= REL_CACHE_MAX) {
      const first = this.relCache.keys().next().value;
      if (first !== undefined) this.relCache.delete(first);
    }
    this.relCache.set(uid, r);
    return r;
  }

  private setAtt(ws: WebSocket, att: WsAttachment) {
    if (!this.state.has(ws)) return; // closed meanwhile
    this.state.set(ws, att);
    try { ws.serializeAttachment(att); } catch {}
  }

  // ─── Shard plumbing ──────────────────────────────────────────────────────

  private homeOf(uid: string): number { return shardOf(uid, this.k); }

  /** Run an internal call on shard `i` (a direct call when it's us). Null
   *  if the other shard couldn't be reached. */
  private async call<T = any>(i: number, req: RpcReq): Promise<T | null> {
    if (i === this.shard || this.k <= 1) return (await this.handleRpc(req)) as T;
    try {
      let stub = this.stubs.get(i);
      if (!stub) { stub = shardStub(this.env, i, this.k); this.stubs.set(i, stub); }
      const res = await stub.fetch(`https://shard${RPC_PATH}`, {
        method: "POST",
        headers: { "content-type": "application/json", [SHARD_HEADER]: String(i) },
        body: JSON.stringify(req),
      });
      if (!res.ok) return null;
      return await res.json() as T;
    } catch (err) {
      console.error("signaling shard call failed", i, req.op, err);
      return null;
    }
  }

  private async handleRpc(req: RpcReq): Promise<unknown> {
    switch (req.op) {
      case "deliver": return { status: await this.deliverLocal(req) };
      case "push": {
        const ws = isId(req.to) ? this.users.get(req.to) : undefined;
        if (ws) this.send(ws, req.payload);
        return { ok: !!ws };
      }
      case "presence": return { online: this.presenceLocal(req.userId, req.candidates, req.event) };
      case "nearby": return { users: this.nearbyLocal(req.me, req.lat, req.lng) };
      case "blocks": {
        const r = this.users.has(req.from) ? this.rel.get(req.from) ?? null : await this.getRel(req.from);
        return { blocked: !!r?.blocks.has(req.to) };
      }
      case "room-exists": {
        const room = this.rooms.get(req.roomId);
        return { creator: room?.creatorId ?? null };
      }
      case "room-join": return this.hostJoin(req.roomId, req.from, req.joinerOk);
      case "room-signal": {
        const room = this.rooms.get(req.roomId);
        if (room && room.remoteReceiver === req.from && room.sender) this.send(room.sender, { ...req.out, fromUserId: req.from, roomId: req.roomId });
        return { ok: true };
      }
      case "room-leave": {
        const room = this.rooms.get(req.roomId);
        if (room && room.remoteReceiver === req.from) {
          room.remoteReceiver = null;
          if (room.sender) {
            const sa = this.state.get(room.sender);
            if (sa) this.setAtt(room.sender, { ...sa, roomPeer: null });
            if (req.notify) this.send(room.sender, { type: "peer-disconnected" });
          }
          if (!room.sender && !room.receiver) this.rooms.delete(req.roomId);
        }
        return { ok: true };
      }
      case "joiner-signal":
      case "joiner-left": {
        const ws = this.users.get(req.to);
        const att = ws && this.state.get(ws);
        if (ws && att && att.currentRoom === req.roomId && att.roomRole === "receiver" && att.roomHost === req.host) {
          this.send(ws, req.op === "joiner-signal" ? req.out : { type: "peer-disconnected" });
        }
        return { ok: true };
      }
    }
    return { error: "unknown op" };
  }

  /** Deliver a message to a user, wherever they live. */
  private async deliverTo(req: DeliverReq): Promise<DeliverStatus> {
    const r = await this.call<{ status: DeliverStatus }>(this.homeOf(req.to), req);
    return r?.status ?? "error";
  }

  /** Online push to a user on any shard, no checks (server notices). */
  private async pushTo(uid: string, payload: Record<string, unknown>): Promise<void> {
    await this.call(this.homeOf(uid), { op: "push", to: uid, payload });
  }

  /** Sender-side check, then hand the message to the recipient's shard. */
  private async relay(me: string, to: string, payload: Record<string, unknown>, opts: Partial<DeliverReq> = {}): Promise<DeliverStatus> {
    const s = await this.senderReach(me, to);
    if (s !== "ok") return s;
    return this.deliverTo({ ...opts, op: "deliver", from: me, fromVerified: this.rel.get(me)?.verified ?? false, to, payload });
  }

  // ─── Relations from the API ──────────────────────────────────────────────

  /** Ask the API who this token belongs to and who their friends/blocks
   *  are. Null on transport failure; "revoked" when the API refuses the
   *  session (expired, password changed, signed out everywhere, purpose
   *  token). */
  private async fetchRelations(token: string): Promise<{ userId: string; friendIds: string[]; blockedIds: string[]; tokenVersion: number } | "revoked" | null> {
    try {
      const init: RequestInit = { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(API_TIMEOUT_MS) };
      const base = (this.env.API_BASE || "https://projectvorp.com/api").replace(/\/$/, "");
      const res = this.env.API
        ? await this.env.API.fetch("https://vorp-api/api/friends/ids", init)
        : await fetch(`${base}/friends/ids`, init);
      if (res.status === 401 || res.status === 403) return "revoked";
      if (!res.ok) return null;
      const d = await res.json() as { userId?: unknown; friendIds?: unknown; blockedIds?: unknown; tokenVersion?: unknown };
      if (!isId(d.userId) || !Array.isArray(d.friendIds)) return null;
      // The API refuses tokens below the account's current tokenVersion, so
      // an accepted token's own claim is a confirmed lower bound. A
      // tokenVersion in the response (if the API ever sends one) is exact.
      const tokenVersion = Math.max(tokenVersionOf(decodeJwtPayload(token)), tokenVersionOf(d as Record<string, unknown>));
      return { userId: d.userId, friendIds: strIds(d.friendIds), blockedIds: strIds(d.blockedIds), tokenVersion };
    } catch {
      return null;
    }
  }

  /** Re-fetch a verified online user's relations (friendship accepted or
   *  removed since they registered). Rate-limited per user. True if the
   *  lists were refreshed. */
  private async refreshRel(uid: string): Promise<boolean> {
    const ws = this.users.get(uid);
    const att = ws && this.state.get(ws);
    if (!ws || !att || !att.verified || !att.token) return false;
    const last = this.relRefreshedAt.get(uid) || 0;
    if (Date.now() - last < REL_REFRESH_MIN_MS) return false;
    this.relRefreshedAt.set(uid, Date.now());
    const r = await this.fetchRelations(att.token);
    if (r === "revoked") {
      this.send(ws, { type: "error", message: "Sign-in expired. Please sign in again." });
      try { ws.close(4001, "session revoked"); } catch {}
      return false;
    }
    if (!r || r.userId !== uid || this.users.get(uid) !== ws) return false;
    await this.applyRel(uid, { friends: new Set(r.friendIds), blocks: new Set(r.blockedIds), verified: true, tv: r.tokenVersion }, true);
    return true;
  }

  /**
   * Sender half of "may `from` send to `to`?" (runs on `from`'s shard):
   *  - `from`'s own block list stops it;
   *  - a verified sender must have `to` in their server-loaded friend list
   *    (a miss triggers one rate-limited refresh, so a friendship accepted
   *    mid-session works without reconnecting);
   *  - an unverified (compat-mode) sender's own claimed list is never
   *    consulted.
   */
  private async senderReach(from: string, to: string): Promise<Reach> {
    if (!isId(to) || from === to) return "not-friends";
    let rf = this.rel.get(from);
    if (!rf) return "not-friends";
    // Strict mode never has unverified senders; if one slipped through
    // (e.g. a record from compat mode), it reaches nobody.
    if (this.requireAuth && !rf.verified) return "not-friends";
    if (rf.blocks.has(to)) return "blocked";
    if (rf.verified && !rf.friends.has(to)) {
      if (await this.refreshRel(from)) rf = this.rel.get(from)!;
      if (!rf.friends.has(to)) return "not-friends";
      if (rf.blocks.has(to)) return "blocked";
    }
    return "ok";
  }

  /**
   * Recipient half (runs on `to`'s shard):
   *  - `to`'s block list stops it;
   *  - an online recipient must have `from` in their own list;
   *  - for an unverified sender, an offline recipient's stored list must
   *    name them.
   */
  private async recipientReach(from: string, fromVerified: boolean, to: string): Promise<Reach> {
    if (!isId(from) || !isId(to) || from === to) return "not-friends";
    if (this.requireAuth && !fromVerified) return "not-friends";
    const toOnline = this.users.has(to);
    let rt = toOnline ? (this.rel.get(to) ?? null) : await this.getRel(to);
    if (rt?.blocks.has(from)) return "blocked";
    if (toOnline) {
      if (!rt) return "not-friends";
      if (!rt.friends.has(from)) {
        if (rt.verified && await this.refreshRel(to)) rt = this.rel.get(to) ?? null;
        if (!rt || !rt.friends.has(from)) return "not-friends";
        if (rt.blocks.has(from)) return "blocked";
      }
    } else if (!fromVerified) {
      if (!rt || !rt.friends.has(from)) return "not-friends";
    }
    return "ok";
  }

  /** Recipient-side delivery: checks, then send / queue / drop. */
  private async deliverLocal(r: DeliverReq): Promise<DeliverStatus> {
    if (!isId(r.from) || !isId(r.to) || !r.payload || typeof r.payload !== "object") return "dropped";
    if (r.dropQueued) await this.dropQueuedRequest(r.to, r.dropQueued, r.from);
    if (r.senderOk === false) return "dropped";
    if (r.invite) {
      // If we know who offered this room, only its addressee may answer it.
      const inv = this.invites.get(r.invite.roomId);
      if (inv && (inv.from !== r.to || inv.to !== r.from)) return "dropped";
    }
    if (!this.users.has(r.to) && !r.queue) return "offline";
    const reach = await this.recipientReach(r.from, r.fromVerified === true, r.to);
    if (reach !== "ok") return reach;
    if (r.invite?.decline) this.dropInvite(r.invite.roomId);
    const ws = this.users.get(r.to);
    if (ws) {
      this.noteRoomHint(r.payload, r.from);
      this.send(ws, r.payload);
      return "delivered";
    }
    if (!r.queue) return "offline";
    return this.enqueuePending(r.to, {
      msgId: r.queue.msgId, payload: r.payload, enqueuedAt: Date.now(),
      fromUserId: r.from, roomId: r.queue.roomId, kind: r.queue.kind,
    });
  }

  /** Remember who offered a room to one of our users (for join routing). */
  private noteRoomHint(payload: Record<string, unknown>, from: string | null) {
    if (!from || (payload.type !== "flow-request" && payload.type !== "peer-warmup-incoming")) return;
    const roomId = payload.roomId;
    if (!isId(roomId)) return;
    if (this.roomHints.size >= MAX_INVITES && !this.roomHints.has(roomId)) {
      const first = this.roomHints.keys().next().value;
      if (first !== undefined) this.roomHints.delete(first);
    }
    this.roomHints.set(roomId, { creator: from, at: Date.now() });
  }

  // ─── Presence ────────────────────────────────────────────────────────────

  /** On our shard: which of `candidates` are online and list `uid` (and
   *  don't block them)? Tells each of them about the change. */
  private presenceLocal(uid: string, candidates: string[], event: "online" | "offline"): string[] {
    const out: string[] = [];
    if (!isId(uid) || !Array.isArray(candidates)) return out;
    for (const f of candidates) {
      if (f === uid) continue;
      const ws = this.users.get(f);
      const rf = ws && this.rel.get(f);
      if (!ws || !rf || rf.blocks.has(uid) || !rf.friends.has(uid)) continue;
      this.send(ws, { type: event === "online" ? "friend-online" : "friend-offline", userId: uid });
      out.push(f);
    }
    return out;
  }

  /** Presence is mutual: both online, each lists the other, no blocks.
   *  `rel` is `uid`'s side; friends' shards check their side. Returns the
   *  friends that are online (and told). */
  private presenceFanout(uid: string, rel: Rel, event: "online" | "offline"): Promise<string[]> {
    const prev = this.presenceChain.get(uid) ?? Promise.resolve();
    const run = prev.then(() => this.presenceFanoutNow(uid, rel, event));
    const tail = run.then(() => {}, () => {});
    this.presenceChain.set(uid, tail);
    tail.then(() => { if (this.presenceChain.get(uid) === tail) this.presenceChain.delete(uid); });
    return run;
  }

  private async presenceFanoutNow(uid: string, rel: Rel, event: "online" | "offline"): Promise<string[]> {
    const byShard = new Map<number, string[]>();
    for (const f of rel.friends) {
      if (f === uid || rel.blocks.has(f)) continue;
      const s = this.homeOf(f);
      let l = byShard.get(s);
      if (!l) { l = []; byShard.set(s, l); }
      l.push(f);
    }
    const results = await Promise.all([...byShard].map(([s, candidates]) =>
      this.call<{ online: string[] }>(s, { op: "presence", userId: uid, candidates, event })));
    return results.flatMap(r => (r && Array.isArray(r.online) ? r.online : []));
  }

  private nearbyLocal(me: string, lat: number, lng: number): NearbyCandidate[] {
    const out: NearbyCandidate[] = [];
    if (typeof lat !== "number" || typeof lng !== "number") return out;
    for (const [uid, ows] of this.users) {
      if (uid === me) continue;
      const o = this.state.get(ows);
      if (!o || o.discovery === "hidden" || o.lat === null || o.lng === null) continue;
      if (distanceMeters(lat, lng, o.lat, o.lng) > NEARBY_METERS) continue;
      const r = this.rel.get(uid);
      out.push({ userId: uid, username: o.username, discovery: o.discovery, listsMe: !!r?.friends.has(me), blocksMe: !!r?.blocks.has(me) });
    }
    return out;
  }

  // ─── Pending queue (lazy, per recipient, on the recipient's shard) ───────

  private async savePendingIndex() {
    if (this.pendingIndex.size === 0) await this.ctx.storage.delete(PENDING_INDEX_KEY);
    else await this.ctx.storage.put(PENDING_INDEX_KEY, Object.fromEntries(this.pendingIndex));
  }

  private async scheduleAlarm() {
    let next = Infinity;
    for (const t of this.pendingIndex.values()) next = Math.min(next, t + PENDING_TTL_MS + 1000);
    if (next === Infinity) return;
    const cur = await this.ctx.storage.getAlarm();
    if (!cur || cur > next) await this.ctx.storage.setAlarm(Math.max(next, Date.now() + 1000));
  }

  private async loadPendingList(uid: string): Promise<PendingMessage[]> {
    if (!this.pendingIndex.has(uid)) return [];
    const list = await this.ctx.storage.get<PendingMessage[]>(STORAGE_KEY_PREFIX + uid);
    return Array.isArray(list) ? list : [];
  }

  private async savePendingList(uid: string, list: PendingMessage[]) {
    if (list.length === 0) {
      await this.ctx.storage.delete(STORAGE_KEY_PREFIX + uid);
      this.pendingIndex.delete(uid);
    } else {
      await this.ctx.storage.put(STORAGE_KEY_PREFIX + uid, list);
      this.pendingIndex.set(uid, Math.min(...list.map(m => m.enqueuedAt)));
    }
    await this.savePendingIndex();
    await this.scheduleAlarm();
  }

  /** Split a list into live and expired; notify senders of expired requests. */
  private async expire(list: PendingMessage[]): Promise<PendingMessage[]> {
    const now = Date.now();
    const kept: PendingMessage[] = [];
    const notices: Promise<void>[] = [];
    for (const m of list) {
      if (now - m.enqueuedAt <= PENDING_TTL_MS) { kept.push(m); continue; }
      if (m.fromUserId && m.kind === "flow-request" && m.roomId) {
        notices.push(this.pushTo(m.fromUserId, { type: "flow-error", reason: "offline-timeout", roomId: m.roomId, message: "Recipient didn't come online in time" }));
      }
    }
    await Promise.all(notices);
    return kept;
  }

  /** Queue for an offline recipient. Caller must already have checked the
   *  friendship. "dup" counts as success for the sender's purposes. */
  private async enqueuePending(toUserId: string, entry: PendingMessage): Promise<"queued" | "dup" | "full"> {
    const loaded = await this.loadPendingList(toUserId);
    const list = await this.expire(loaded);
    if (list.some(m => m.msgId === entry.msgId)) {
      if (list.length !== loaded.length) await this.savePendingList(toUserId, list);
      return "dup";
    }
    const fromSame = list.filter(m => m.fromUserId === entry.fromUserId).length;
    const bytes = JSON.stringify(list).length + JSON.stringify(entry).length;
    if (list.length >= MAX_QUEUE_PER_USER || fromSame >= MAX_QUEUE_PER_SENDER || bytes > MAX_QUEUE_BYTES) {
      if (list.length !== loaded.length) await this.savePendingList(toUserId, list);
      return "full";
    }
    list.push(entry);
    await this.savePendingList(toUserId, list);
    return "queued";
  }

  private async flushPending(userId: string, ws: WebSocket): Promise<void> {
    if (!this.pendingIndex.has(userId)) return;
    const list = await this.expire(await this.loadPendingList(userId));
    const senderBlocks = new Map<string, boolean>();
    for (const m of list) {
      // A sender that has since been blocked/unfriended doesn't get through.
      if (m.fromUserId && (await this.canReachStored(m.fromUserId, userId, senderBlocks)) !== "ok") continue;
      this.noteRoomHint(m.payload, m.fromUserId);
      this.send(ws, m.payload);
    }
    await this.savePendingList(userId, []);
  }

  /** Delivery-time check for queued items: the recipient (now online) is
   *  the authority; the sender may be offline or on another shard. */
  private async canReachStored(from: string, to: string, cache: Map<string, boolean>): Promise<Reach> {
    const rt = this.rel.get(to);
    if (rt?.blocks.has(from)) return "blocked";
    let fromBlocks = cache.get(from);
    if (fromBlocks === undefined) {
      const r = await this.call<{ blocked: boolean }>(this.homeOf(from), { op: "blocks", from, to });
      fromBlocks = !!r?.blocked;
      cache.set(from, fromBlocks);
    }
    if (fromBlocks) return "blocked";
    if (rt && !rt.friends.has(from)) return "not-friends";
    return "ok";
  }

  private async dropQueuedRequest(toUserId: string, roomId: string, fromUserId: string): Promise<void> {
    if (!this.pendingIndex.has(toUserId)) return;
    const list = await this.loadPendingList(toUserId);
    const filtered = list.filter(m => !(m.kind === "flow-request" && m.roomId === roomId && m.fromUserId === fromUserId));
    if (filtered.length !== list.length) await this.savePendingList(toUserId, filtered);
  }

  async alarm(): Promise<void> {
    const now = Date.now();
    for (const [uid, oldest] of [...this.pendingIndex]) {
      if (now - oldest <= PENDING_TTL_MS) continue;
      const list = await this.loadPendingList(uid);
      const kept = await this.expire(list);
      if (kept.length !== list.length || list.length === 0) await this.savePendingList(uid, kept);
    }
    this.housekeep();
    await this.scheduleAlarm();
  }

  private lastHousekeep = 0;
  /** Prune in-memory rate/invite maps. Runs from the alarm and, at most
   *  once a minute, from the message path (the alarm only exists while
   *  something is queued). */
  private housekeep() {
    const now = Date.now();
    this.lastHousekeep = now;
    for (const [k, v] of this.flowRateLimit) if (now > v.resetAt) this.flowRateLimit.delete(k);
    for (const [k, v] of this.invites) if (now - v.at > INVITE_TTL_MS) this.dropInvite(k);
    for (const [k, v] of this.roomHints) if (now - v.at > INVITE_TTL_MS) this.roomHints.delete(k);
    for (const [k, t] of this.relRefreshedAt) if (now - t > REL_REFRESH_MIN_MS) this.relRefreshedAt.delete(k);
    this.msgBuckets.prune();
    this.regBuckets.prune();
  }

  // ─── HTTP entry ──────────────────────────────────────────────────────────

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    // Only our own Worker can reach a Durable Object, and it always sets
    // this header (overwriting anything a client sent).
    if (this.k > 1) {
      const h = Number(request.headers.get(SHARD_HEADER));
      if (Number.isInteger(h) && h >= 0 && h < this.k && h !== this.shard) {
        this.shard = h;
        await this.ctx.storage.put(SHARD_KEY, h);
      }
    }

    if (url.pathname === RPC_PATH && request.method === "POST") {
      try {
        return Response.json(await this.handleRpc(await request.json() as RpcReq));
      } catch (err) {
        console.error("signaling rpc error", err);
        return new Response("bad rpc", { status: 400 });
      }
    }

    if (url.pathname === "/health") {
      // Counts only — this endpoint is public.
      return Response.json({ status: "ok", users: this.users.size, rooms: this.rooms.size });
    }

    if (url.pathname === "/debug") {
      if (!(await isAdmin(request, this.adminSecret))) return new Response("Not found", { status: 404 });
      const info = [...this.state].map(([ws, att]) => ({ userId: att.userId, username: att.username, verified: att.verified, readyState: ws.readyState }));
      return Response.json({ shard: this.shard, shards: this.k, sockets: this.state.size, users: this.users.size, rooms: this.rooms.size, pendingRecipients: this.pendingIndex.size, info });
    }

    if (url.pathname === "/broadcast" && request.method === "POST") {
      // Admin-only push to every signed-in socket on this shard.
      //   POST /broadcast   x-admin-secret: <ADMIN_SECRET>
      //   { message: { type: "force-update-check", ... } }
      if (!(await isAdmin(request, this.adminSecret))) return new Response("forbidden", { status: 403 });
      try {
        const body = await request.json() as { message?: Record<string, unknown> };
        if (!body.message || typeof body.message !== "object") return new Response("bad message", { status: 400 });
        const payload = JSON.stringify(body.message);
        let sent = 0, skipped = 0;
        for (const [ws, att] of this.state) {
          if (!att.userId) { skipped++; continue; }
          try { ws.send(payload); sent++; } catch { skipped++; }
        }
        return Response.json({ ok: true, sent, skipped });
      } catch {
        return new Response("bad request", { status: 400 });
      }
    }

    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("Expected WebSocket upgrade", { status: 426 });
    }

    const ip = request.headers.get("CF-Connecting-IP") || "unknown";
    if ((this.ipCount.get(ip) || 0) >= this.maxConnPerIp) {
      return new Response("Too many connections", { status: 429 });
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server);
    const att = defaultAttachment(ip);
    server.serializeAttachment(att);
    this.state.set(server, att);
    this.ipCount.set(ip, (this.ipCount.get(ip) || 0) + 1);

    return new Response(null, { status: 101, webSocket: client });
  }

  private send(ws: WebSocket, msg: object) {
    try { ws.send(JSON.stringify(msg)); } catch {}
  }

  private checkRateLimit(userId: string): boolean {
    const now = Date.now();
    const entry = this.flowRateLimit.get(userId);
    if (!entry || now > entry.resetAt) {
      this.flowRateLimit.set(userId, { count: 1, resetAt: now + 60_000 });
      return true;
    }
    if (entry.count >= 10) return false;
    entry.count++;
    return true;
  }

  // ─── WebSocket events ────────────────────────────────────────────────────

  /**
   * Messages from one socket are handled strictly in order. While a
   * `register` is waiting on the API, anything the client sent right after
   * it (queued flow requests, pings…) waits behind it instead of being
   * dropped as "Not registered".
   */
  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer) {
    const att = this.state.get(ws);
    if (!att) return;
    // Size checks and flood control happen here, before the frame is
    // queued or parsed, so big frames can't pile up behind a slow handler.
    const size = frameLen(message);
    if (size > MAX_FRAME_BYTES) {
      this.send(ws, { type: "error", message: "Message too large" });
      return;
    }
    let entry = this.chains.get(ws);
    if (entry && (entry.depth >= MAX_BUFFERED_PER_SOCKET || entry.bytes + size > MAX_BUFFERED_BYTES_PER_SOCKET)) {
      this.send(ws, { type: "error", message: "Too many messages" });
      return;
    }
    // Tiny frames (pings) are charged after parsing; everything else by size now.
    if (size > TINY_FRAME && !this.msgBuckets.take(this.bucketKey(att), 1 + Math.floor(size / FRAME_TOKEN_BYTES))) {
      this.send(ws, { type: "error", message: "rate-limited" });
      return;
    }
    if (!entry) { entry = { p: Promise.resolve(), depth: 0, bytes: 0 }; this.chains.set(ws, entry); }
    const e = entry;
    e.depth++;
    e.bytes += size;
    const run = e.p
      .then(() => this.handleMessage(ws, message, size))
      .catch(err => { console.error("signaling handler error", err); })
      .finally(() => {
        e.depth--;
        e.bytes -= size;
        if (e.depth === 0 && this.chains.get(ws) === e) this.chains.delete(ws);
      });
    e.p = run;
    return run;
  }

  /** Flood-control key: per verified user, or per IP before / without auth. */
  private bucketKey(att: WsAttachment): string {
    return att.userId && att.verified ? `u:${att.userId}` : `ip:${att.ip}`;
  }

  private async handleMessage(ws: WebSocket, message: string | ArrayBuffer, size: number) {
    const att0 = this.state.get(ws);
    if (!att0) return; // socket closed while this message waited
    if (Date.now() - this.lastHousekeep > 60_000) this.housekeep();
    let msg: any;
    try {
      msg = JSON.parse(typeof message === "string" ? message : new TextDecoder().decode(message));
    } catch {
      this.send(ws, { type: "error", message: "Invalid JSON" });
      return;
    }
    if (!msg || typeof msg !== "object" || typeof msg.type !== "string") {
      this.send(ws, { type: "error", message: "Invalid message" });
      return;
    }

    // Flood control for tiny frames (bigger ones were charged on arrival).
    if (size <= TINY_FRAME && msg.type !== "ping" && !this.msgBuckets.take(this.bucketKey(att0))) {
      this.send(ws, { type: "error", message: "rate-limited" });
      return;
    }

    if (msg.type === "register") return this.handleRegister(ws, msg);
    // Answer pings so the app can tell a dead connection from a quiet one.
    if (msg.type === "ping") { this.send(ws, { type: "pong" }); return; }

    const att = att0;
    const me = att.userId;
    if (!me || (this.requireAuth && !att.verified)) { this.send(ws, { type: "error", message: "Not registered" }); return; }
    const name = att.username;

    switch (msg.type) {
      case "get-nearby": {
        if (att.lat === null || att.lng === null) { this.send(ws, { type: "nearby-users", users: [], noLocation: true }); break; }
        const myRel = this.rel.get(me);
        const shards = Array.from({ length: this.k }, (_, i) => i);
        const results = await Promise.all(shards.map(i =>
          this.call<{ users: NearbyCandidate[] }>(i, { op: "nearby", me, lat: att.lat!, lng: att.lng! })));
        const nearby: { userId: string; username: string }[] = [];
        for (const c of results.flatMap(r => (r && Array.isArray(r.users) ? r.users : []))) {
          if (myRel?.blocks.has(c.userId) || c.blocksMe) continue;
          if (c.discovery === "connections" && !(myRel?.friends.has(c.userId) && c.listsMe)) continue;
          nearby.push({ userId: c.userId, username: c.username });
        }
        this.send(ws, { type: "nearby-users", users: nearby });
        break;
      }

      case "flow-request": {
        const { toUserId, roomId, fileName, fileSize, mimeType, queueId,
                folderId, folderName, folderCount, folderBytes, folderIndex } = msg;
        if (!isId(toUserId) || !isId(roomId)) { this.send(ws, { type: "error", message: "toUserId and roomId required" }); return; }
        if (!optStr(fileName, MAX_NAME_LEN) || !optStr(mimeType, MAX_MIME_LEN) || !optStr(queueId, MAX_NAME_LEN) ||
            !optStr(folderId, MAX_NAME_LEN) || !optStr(folderName, MAX_NAME_LEN) ||
            !optNum(fileSize) || !optNum(folderCount) || !optNum(folderBytes) || !optNum(folderIndex)) {
          this.send(ws, { type: "flow-error", reason: "invalid", roomId, message: "Invalid request." });
          return;
        }
        if (!this.checkRateLimit(me)) { this.send(ws, { type: "flow-error", reason: "rate-limited", roomId, message: "Too many requests." }); return; }
        const reach = await this.senderReach(me, toUserId);
        if (reach !== "ok") { this.send(ws, { type: "flow-error", reason: reach, roomId, message: "User unavailable" }); return; }
        const undo = this.recordInvite(roomId, me, toUserId);
        if (!undo) {
          this.send(ws, { type: "flow-error", reason: "room-conflict", roomId, message: "Room already exists" });
          return;
        }
        // Sender identity is always the verified one, never the client's.
        const payload = { type: "flow-request", roomId, senderId: me, senderName: name,
                          fileName, fileSize, mimeType, queueId,
                          folderId, folderName, folderCount, folderBytes, folderIndex };
        const st = await this.deliverTo({
          op: "deliver", from: me, fromVerified: this.rel.get(me)?.verified ?? false, to: toUserId, payload,
          queue: { msgId: `req:${me}:${roomId}`, kind: "flow-request", roomId },
        });
        if (st === "delivered") this.send(ws, { type: "flow-delivered", roomId });
        else if (st === "queued" || st === "dup") this.send(ws, { type: "flow-queued", roomId, message: "Recipient is offline — holding for up to 5 min" });
        else if (st === "full") this.send(ws, { type: "flow-error", reason: "queue-full", roomId, message: "Recipient has too many pending requests" });
        else {
          undo();
          this.send(ws, { type: "flow-error", reason: st === "blocked" || st === "not-friends" ? st : "unavailable", roomId, message: "User unavailable" });
        }
        break;
      }

      case "queue-notify": {
        if (!isId(msg.toUserId)) return;
        await this.relay(me, msg.toUserId, { type: "queue-notify", fromUserId: me, fromUsername: name });
        break;
      }

      case "peer-warmup-request": {
        const { toUserId, roomId } = msg;
        if (!isId(toUserId) || !isId(roomId)) return;
        if (!this.checkRateLimit(me)) return;
        if ((await this.senderReach(me, toUserId)) !== "ok") return;
        const undo = this.recordInvite(roomId, me, toUserId);
        if (!undo) return;
        // Offline/not a friend → drop; sender retries on presence.
        const st = await this.deliverTo({
          op: "deliver", from: me, fromVerified: this.rel.get(me)?.verified ?? false, to: toUserId,
          payload: { type: "peer-warmup-incoming", roomId, fromUserId: me, fromUsername: name },
        });
        if (st !== "delivered") undo();
        break;
      }

      case "friend-notify": {
        if (!isId(msg.toUserId)) return;
        await this.relay(me, msg.toUserId, { type: "friend-notify", fromUserId: me, fromUsername: name });
        break;
      }

      case "queue-incoming-notify": {
        const { toUserId, fileName, fileSize } = msg;
        if (!isId(toUserId) || !fileName || !optStr(fileName, MAX_NAME_LEN) || !optNum(fileSize)) return;
        if (!this.checkRateLimit(me)) return;
        await this.relay(me, toUserId, { type: "queue-incoming-notify", fromUserId: me, fromUsername: name, fileName, fileSize: fileSize ?? 0 });
        break;
      }

      case "small-file-send": {
        const { toUserId, msgId, fileName, fileSize, mimeType, dataB64 } = msg;
        if (!isId(toUserId) || !isId(msgId) || !fileName || !dataB64) {
          this.send(ws, { type: "error", message: "small-file-send: missing fields" });
          return;
        }
        if (!this.checkRateLimit(me)) { this.send(ws, { type: "small-file-failed", msgId, reason: "rate-limited" }); return; }
        if (typeof dataB64 !== "string" || dataB64.length > MAX_SMALL_FILE_B64) {
          this.send(ws, { type: "small-file-failed", msgId, reason: "too-large" });
          return;
        }
        if (!optStr(fileName, MAX_NAME_LEN) || !optStr(mimeType, MAX_MIME_LEN) || !optNum(fileSize)) {
          this.send(ws, { type: "small-file-failed", msgId, reason: "invalid" });
          return;
        }
        const payload = { type: "small-file-incoming", msgId, fromUserId: me, fromUsername: name, fileName, fileSize, mimeType, dataB64 };
        const st = await this.relay(me, toUserId, payload, { queue: { msgId: `small:${me}:${msgId}`, kind: "flow-request", roomId: null } });
        if (st === "delivered") this.send(ws, { type: "small-file-delivered", msgId });
        else if (st === "queued" || st === "dup") this.send(ws, { type: "small-file-queued", msgId });
        else if (st === "full") this.send(ws, { type: "small-file-failed", msgId, reason: "queue-full" });
        else this.send(ws, { type: "small-file-failed", msgId, reason: st === "blocked" || st === "not-friends" ? st : "unavailable" });
        break;
      }

      // ─── P2P-direct prestage protocol (pure relay between friends) ───
      case "prestage-chunk-query": {
        const { toUserId, queryId, fileName, fileSize, chunkHashes, releaseHash } = msg;
        if (!isId(toUserId) || !isId(queryId) || !hashList(chunkHashes) || !optStr(fileName, MAX_NAME_LEN) || !optNum(fileSize) || !optStr(releaseHash, MAX_HASH_LEN)) return;
        if (!this.checkRateLimit(me)) return;
        const payload: Record<string, unknown> = { type: "prestage-chunk-query", queryId, fromUserId: me, fromUsername: name, fileName, fileSize, chunkHashes };
        if (typeof releaseHash === "string" && releaseHash) payload.releaseHash = releaseHash;
        await this.relay(me, toUserId, payload);
        break;
      }

      case "prestage-chunks-needed": {
        const { toUserId, queryId, missing, assembled } = msg;
        if (!isId(toUserId) || !isId(queryId) || !hashList(missing)) return;
        const payload: Record<string, unknown> = { type: "prestage-chunks-needed", queryId, fromUserId: me, missing };
        if (typeof assembled === "boolean") payload.assembled = assembled;
        await this.relay(me, toUserId, payload);
        break;
      }

      case "prestage-p2p-release": {
        const { toUserId, releaseId, manifest, fileName, fileSize, mimeType, hash, enc } = msg;
        if (!isId(toUserId) || !isId(releaseId) || !manifest || !fileName) {
          this.send(ws, { type: "error", message: "prestage-p2p-release: missing fields" });
          return;
        }
        const validEnc = enc === undefined || enc === null || (
          typeof enc === "object" && !Array.isArray(enc) &&
          typeof enc.key === "string" && enc.key.length > 0 && enc.key.length <= 128 &&
          typeof enc.noncePrefix === "string" && enc.noncePrefix.length > 0 && enc.noncePrefix.length <= 64 &&
          enc.sealedManifest && typeof enc.sealedManifest === "object" && !Array.isArray(enc.sealedManifest) &&
          Array.isArray(enc.sealedManifest.chunks) && enc.sealedManifest.chunks.length <= MAX_HASH_LIST &&
          optStr(enc.sealedManifest.fileName, MAX_NAME_LEN)
        );
        if (typeof manifest !== "object" || Array.isArray(manifest) ||
            (manifest.chunks !== undefined && (!Array.isArray(manifest.chunks) || manifest.chunks.length > MAX_HASH_LIST)) ||
            !optStr(manifest.fileName, MAX_NAME_LEN) ||
            !optStr(fileName, MAX_NAME_LEN) || !optStr(mimeType, MAX_MIME_LEN) || !optNum(fileSize) ||
            !optStr(hash, MAX_HASH_LEN) || !validEnc) {
          this.send(ws, { type: "prestage-p2p-release-failed", releaseId, reason: "invalid" });
          return;
        }
        if (!this.checkRateLimit(me)) { this.send(ws, { type: "prestage-p2p-release-failed", releaseId, reason: "rate-limited" }); return; }
        const payload: Record<string, unknown> = { type: "prestage-p2p-release", releaseId, fromUserId: me, fromUsername: name, manifest, fileName, fileSize, mimeType };
        if (typeof hash === "string" && hash) payload.hash = hash;
        if (enc) payload.enc = enc;
        const st = await this.relay(me, toUserId, payload, { queue: { msgId: `pstg:${me}:${releaseId}`, kind: "flow-request", roomId: null } });
        if (st === "delivered") this.send(ws, { type: "prestage-p2p-release-delivered", releaseId });
        else if (st === "queued" || st === "dup") this.send(ws, { type: "prestage-p2p-release-queued", releaseId });
        else if (st === "full") this.send(ws, { type: "prestage-p2p-release-failed", releaseId, reason: "queue-full" });
        else this.send(ws, { type: "prestage-p2p-release-failed", releaseId, reason: st === "blocked" || st === "not-friends" ? st : "unavailable" });
        break;
      }

      // Receiver → sender: "I assembled the prestaged file `hash`" (or
      // failed to). Live delivery only; never queued.
      case "prestage-ack": {
        const { toUserId, hash, ok, error } = msg;
        if (!isId(toUserId) || typeof hash !== "string" || !hash || hash.length > MAX_HASH_LEN) return;
        const payload: Record<string, unknown> = { type: "prestage-ack", fromUserId: me, fromUsername: name, hash, ok: ok === true };
        if (typeof error === "string" && error) payload.error = error.slice(0, MAX_REASON_LEN);
        await this.relay(me, toUserId, payload);
        break;
      }

      // ─── Peer mesh discovery (pure relay between friends) ───
      case "mesh-chunk-query": {
        const { toUserId, queryId, hashes } = msg;
        if (!isId(toUserId) || !isId(queryId) || !hashList(hashes)) return;
        if (!this.checkRateLimit(me)) return;
        await this.relay(me, toUserId, { type: "mesh-chunk-query", queryId, fromUserId: me, fromUsername: name, hashes });
        break;
      }

      case "mesh-chunk-have": {
        const { toUserId, queryId, present } = msg;
        if (!isId(toUserId) || !isId(queryId) || !boolList(present)) return;
        await this.relay(me, toUserId, { type: "mesh-chunk-have", queryId, fromUserId: me, present });
        break;
      }

      case "mesh-chunk-request": {
        const { toUserId, hashes } = msg;
        if (!isId(toUserId) || !hashList(hashes)) return;
        if (!this.checkRateLimit(me)) return;
        await this.relay(me, toUserId, { type: "mesh-chunk-request", fromUserId: me, fromUsername: name, hashes });
        break;
      }

      case "flow-accept":
      case "flow-decline": {
        const { toUserId, roomId } = msg;
        if (!isId(toUserId) || !isId(roomId)) return;
        if (!this.checkRateLimit(me)) return;
        const accepted = msg.type === "flow-accept";
        // The room's shard (the requester's) checks the invite; if the
        // requester bounced between request and answer, it's held.
        await this.relay(me, toUserId, { type: accepted ? "flow-accepted" : "flow-declined", roomId, fromUserId: me }, {
          invite: { roomId, decline: !accepted },
          queue: { msgId: `${accepted ? "acc" : "dec"}:${me}:${roomId}`, kind: accepted ? "flow-accepted" : "flow-declined", roomId },
        });
        break;
      }

      case "flow-cancel": {
        const { toUserId, roomId } = msg;
        if (!isId(toUserId) || !isId(roomId)) return;
        const inv = this.invites.get(roomId);
        if (inv && inv.from === me) this.dropInvite(roomId);
        // Withdrawing your own queued request needs no friendship; telling
        // them about it does.
        const senderOk = (await this.senderReach(me, toUserId)) === "ok";
        await this.deliverTo({
          op: "deliver", from: me, fromVerified: this.rel.get(me)?.verified ?? false, to: toUserId,
          payload: { type: "flow-cancelled", roomId, fromUserId: me },
          dropQueued: roomId, senderOk,
        });
        break;
      }

      case "flow-block": {
        if (!isId(msg.targetUserId)) return;
        const r = this.rel.get(me);
        if (r) await this.applyRel(me, { ...r, blocks: new Set([...r.blocks, msg.targetUserId]) }, true);
        this.send(ws, { type: "flow-blocked", targetUserId: msg.targetUserId });
        break;
      }

      case "flow-unblock": {
        if (!isId(msg.targetUserId)) return;
        const r = this.rel.get(me);
        if (r) {
          const blocks = new Set(r.blocks); blocks.delete(msg.targetUserId);
          await this.applyRel(me, { ...r, blocks }, true);
        }
        break;
      }

      case "create-room": {
        const { roomId } = msg;
        if (!isId(roomId)) { this.send(ws, { type: "error", message: "roomId required" }); return; }
        const inv = this.invites.get(roomId);
        if (this.rooms.has(roomId) || (inv && inv.from !== me)) { this.send(ws, { type: "error", roomId, message: "Room already exists" }); return; }
        await this.leaveRoom(ws, this.state.get(ws) ?? att);
        if (!this.state.has(ws) || this.rooms.has(roomId)) return;
        const invitee = inv ? inv.to : null;
        this.rooms.set(roomId, { sender: ws, receiver: null, remoteReceiver: null, creatorId: me, invitedUserId: invitee });
        this.setAtt(ws, { ...this.state.get(ws)!, currentRoom: roomId, roomRole: "sender", roomInvitee: invitee, roomHost: null, roomPeer: null });
        this.send(ws, { type: "room-created", roomId });
        break;
      }

      case "join-room": {
        const { roomId } = msg;
        if (!isId(roomId)) { this.send(ws, { type: "error", roomId, message: "Room not found" }); return; }
        // A room offered to us by someone homed on another shard lives
        // there, even if a room of the same id was made here (ids are only
        // unique per shard once sharded).
        const hint = this.roomHints.get(roomId);
        const hintedElsewhere = !!hint && this.homeOf(hint.creator) !== this.shard;
        const room = hintedElsewhere ? undefined : this.rooms.get(roomId);
        if (room) {
          // Unauthorised joins look exactly like a missing room.
          if (!(await this.mayJoin(me, room))) { this.send(ws, { type: "error", roomId, message: "Room not found" }); return; }
          if ((room.receiver && room.receiver !== ws) || room.remoteReceiver) { this.send(ws, { type: "error", roomId, message: "Room is full" }); return; }
          if (room.sender === ws) { this.send(ws, { type: "error", roomId, message: "Room is full" }); return; }
          const cur = this.state.get(ws);
          if (!cur) return;
          if (cur.currentRoom !== roomId || cur.roomHost !== null) await this.leaveRoom(ws, cur);
          if (!this.state.has(ws) || this.rooms.get(roomId) !== room) return;
          room.receiver = ws;
          this.setAtt(ws, { ...this.state.get(ws)!, currentRoom: roomId, roomRole: "receiver", roomInvitee: null, roomHost: null, roomPeer: null });
          if (room.sender) this.send(room.sender, { type: "peer-joined" });
          this.send(ws, { type: "room-joined", roomId });
          break;
        }
        // Not ours: the room lives on its creator's shard.
        const host = await this.findRoomHost(roomId);
        if (!host) { this.send(ws, { type: "error", roomId, message: "Room not found" }); return; }
        const joinerOk = (await this.senderReach(me, host.creator)) === "ok";
        const r = await this.call<{ ok?: boolean; error?: string }>(host.shard, { op: "room-join", roomId, from: me, joinerOk });
        if (!r?.ok) { this.send(ws, { type: "error", roomId, message: r?.error === "Room is full" ? "Room is full" : "Room not found" }); return; }
        const cur = this.state.get(ws);
        if (!cur) { await this.call(host.shard, { op: "room-leave", roomId, from: me, notify: true }); return; }
        if (cur.currentRoom !== roomId || cur.roomHost !== host.shard) await this.leaveRoom(ws, cur);
        if (!this.state.has(ws)) { await this.call(host.shard, { op: "room-leave", roomId, from: me, notify: true }); return; }
        this.setAtt(ws, { ...this.state.get(ws)!, currentRoom: roomId, roomRole: "receiver", roomInvitee: null, roomHost: host.shard, roomPeer: null });
        this.send(ws, { type: "room-joined", roomId });
        break;
      }

      case "offer":
      case "answer":
      case "ice-candidate": {
        if (!att.currentRoom) { this.send(ws, { type: "error", message: "Not in a room" }); return; }
        if (msg.sdp !== undefined && jsonLen(msg.sdp) > MAX_SDP_JSON) return;
        if (msg.candidate !== undefined && jsonLen(msg.candidate) > MAX_CANDIDATE_JSON) return;
        // Forward only the WebRTC fields, stamped with the verified sender
        // and the room (clients drop mismatches; any client-sent values of
        // these two are ignored).
        const out: Record<string, unknown> = { type: msg.type };
        if (msg.sdp !== undefined) out.sdp = msg.sdp;
        if (msg.candidate !== undefined) out.candidate = msg.candidate;
        out.fromUserId = me;
        out.roomId = att.currentRoom;
        if (att.roomRole === "receiver" && att.roomHost !== null) {
          await this.call(att.roomHost, { op: "room-signal", roomId: att.currentRoom, from: me, out });
          return;
        }
        const room = this.rooms.get(att.currentRoom);
        if (!room) return;
        if (att.roomRole === "sender" && !room.receiver && room.remoteReceiver) {
          await this.call(this.homeOf(room.remoteReceiver), { op: "joiner-signal", roomId: att.currentRoom, to: room.remoteReceiver, host: this.shard, out });
          return;
        }
        const target = att.roomRole === "sender" ? room.receiver : room.sender;
        if (!target || target === ws) return;
        this.send(target, out);
        break;
      }

      default:
        this.send(ws, { type: "error", message: `Unknown message type: ${String(msg.type).slice(0, 64)}` });
    }
  }

  /** All invite writes go through these two, so per-sender counts stay right. */
  private putInvite(roomId: string, rec: { from: string; to: string; at: number }) {
    const old = this.invites.get(roomId);
    if (old) this.dropInvite(roomId);
    this.invites.set(roomId, rec);
    this.inviteCount.set(rec.from, (this.inviteCount.get(rec.from) || 0) + 1);
  }

  private dropInvite(roomId: string) {
    const old = this.invites.get(roomId);
    if (!old) return;
    this.invites.delete(roomId);
    const n = (this.inviteCount.get(old.from) || 1) - 1;
    if (n <= 0) this.inviteCount.delete(old.from); else this.inviteCount.set(old.from, n);
  }

  /** Map order is insertion order, so the first match is the oldest. */
  private dropOldestInviteOf(sender: string) {
    for (const [k, v] of this.invites) if (v.from === sender) { this.dropInvite(k); return; }
  }

  /** Remember that `from` offered `roomId` to `to`. Returns an undo (for
   *  when the recipient's shard refuses), or null if the room belongs to
   *  someone else. */
  private recordInvite(roomId: string, from: string, to: string): (() => void) | null {
    const room = this.rooms.get(roomId);
    if (room && room.creatorId !== from) return null;
    const prev = this.invites.get(roomId);
    if (prev && prev.from !== from) return null;
    if (!prev) {
      // Over the per-sender cap: their own oldest invite makes room, so a
      // flood never pushes out anyone else's. (A lost invite record only
      // falls back to the friend check, like after hibernation.)
      if ((this.inviteCount.get(from) || 0) >= MAX_INVITES_PER_SENDER) this.dropOldestInviteOf(from);
      if (this.invites.size >= MAX_INVITES) {
        const now = Date.now();
        for (const [k, v] of this.invites) if (now - v.at > INVITE_TTL_MS) this.dropInvite(k);
      }
      if (this.invites.size >= MAX_INVITES) {
        // Still full (many senders at their cap): take from the biggest.
        let top: string | null = null, n = 0;
        for (const [s, c] of this.inviteCount) if (c > n) { top = s; n = c; }
        if (top) this.dropOldestInviteOf(top);
      }
    }
    const rec = { from, to, at: Date.now() };
    this.putInvite(roomId, rec);
    const prevInvitee = room ? room.invitedUserId : null;
    const setInvitee = (v: string | null) => {
      if (!room || this.rooms.get(roomId) !== room) return;
      room.invitedUserId = v;
      const sa = room.sender && this.state.get(room.sender);
      if (room.sender && sa) this.setAtt(room.sender, { ...sa, roomInvitee: v });
    };
    if (room && room.sender) setInvitee(to);
    return () => {
      if (this.invites.get(roomId) !== rec) return;
      if (prev) this.putInvite(roomId, prev); else this.dropInvite(roomId);
      if (room && room.invitedUserId === to) setInvitee(prevInvitee);
    };
  }

  /** Only the user the room was offered to may join (or the creator). If
   *  the invite record was lost (hibernation), fall back to "must be the
   *  creator's friend". */
  private async mayJoin(me: string, room: Room): Promise<boolean> {
    if (!room.creatorId) return false;
    if (me === room.creatorId) return true;
    if (room.invitedUserId) return me === room.invitedUserId;
    if ((await this.senderReach(me, room.creatorId)) !== "ok") return false;
    return (await this.recipientReach(me, this.rel.get(me)?.verified ?? false, room.creatorId)) === "ok";
  }

  /** Host side of a join from a user on another shard. `joinerOk` = the
   *  joiner's shard found the creator reachable from their side. */
  private async hostJoin(roomId: string, from: string, joinerOk: boolean): Promise<{ ok?: boolean; error?: string }> {
    const room = this.rooms.get(roomId);
    if (!room || !room.creatorId || !isId(from)) return { error: "Room not found" };
    let allowed: boolean;
    if (from === room.creatorId) allowed = false; // the creator is homed here
    else if (room.invitedUserId) allowed = from === room.invitedUserId;
    else allowed = joinerOk && (await this.recipientReach(from, true, room.creatorId)) === "ok";
    if (!allowed) return { error: "Room not found" };
    if (this.rooms.get(roomId) !== room) return { error: "Room not found" };
    if (room.receiver || (room.remoteReceiver && room.remoteReceiver !== from)) return { error: "Room is full" };
    room.remoteReceiver = from;
    if (room.sender) {
      const sa = this.state.get(room.sender);
      if (sa) this.setAtt(room.sender, { ...sa, roomPeer: from });
      this.send(room.sender, { type: "peer-joined" });
    }
    return { ok: true };
  }

  /** Which shard hosts `roomId` (and who created it)? Uses the hint left
   *  when the invite was delivered here, else asks the other shards. */
  private async findRoomHost(roomId: string): Promise<{ shard: number; creator: string } | null> {
    if (this.k <= 1) return null;
    const hint = this.roomHints.get(roomId);
    if (hint) {
      const s = this.homeOf(hint.creator);
      return s === this.shard ? null : { shard: s, creator: hint.creator };
    }
    const others = Array.from({ length: this.k }, (_, i) => i).filter(i => i !== this.shard);
    const found = await Promise.all(others.map(i => this.call<{ creator: string | null }>(i, { op: "room-exists", roomId })));
    for (let j = 0; j < others.length; j++) {
      const c = found[j]?.creator;
      if (isId(c) && this.homeOf(c) === others[j]) return { shard: others[j], creator: c };
    }
    return null;
  }

  private async leaveRoom(ws: WebSocket, att: WsAttachment, notify = false): Promise<void> {
    if (!att.currentRoom) return;
    const roomId = att.currentRoom;
    if (this.state.has(ws)) this.setAtt(ws, { ...this.state.get(ws)!, currentRoom: null, roomRole: null, roomInvitee: null, roomHost: null, roomPeer: null });
    if (att.roomRole === "receiver" && att.roomHost !== null) {
      if (att.userId) await this.call(att.roomHost, { op: "room-leave", roomId, from: att.userId, notify });
      return;
    }
    const room = this.rooms.get(roomId);
    if (!room) return;
    let other: WebSocket | null = null;
    let remoteOther: string | null = null;
    if (room.sender === ws) { room.sender = null; other = room.receiver; remoteOther = room.remoteReceiver; room.remoteReceiver = null; }
    if (room.receiver === ws) { room.receiver = null; other = room.sender; }
    if (notify && other) this.send(other, { type: "peer-disconnected" });
    if (!room.sender && !room.receiver) this.rooms.delete(roomId);
    if (notify && remoteOther) await this.call(this.homeOf(remoteOther), { op: "joiner-left", roomId, to: remoteOther, host: this.shard });
  }

  // ─── register ────────────────────────────────────────────────────────────

  private async handleRegister(ws: WebSocket, msg: any): Promise<void> {
    const att0 = this.state.get(ws);
    if (!att0) return;
    if (!this.regBuckets.take(`ip:${att0.ip}`)) {
      this.send(ws, { type: "error", message: "rate-limited" });
      return;
    }
    const token: string | null = typeof msg.token === "string" && msg.token.length > 0 && msg.token.length < 8192 ? msg.token : null;
    const claimedId: string | null = isId(msg.userId) ? msg.userId : null;
    const expired = () => this.send(ws, { type: "error", message: "Sign-in expired. Please sign in again." });

    // Strict mode without the signing secret is a deploy mistake: fail
    // closed (and say so once) rather than fall back to weaker checks.
    // "Temporarily unavailable" + 4013 makes clients retry with backoff
    // instead of signing the user out.
    if (this.requireAuth && !this.jwtSecret) {
      if (!warnedNoSecret) {
        warnedNoSecret = true;
        console.error("signaling: SIGNAL_REQUIRE_AUTH=1 but JWT_SECRET is not set; refusing every register until it is");
      }
      this.send(ws, { type: "error", message: "Signaling is temporarily unavailable." });
      try { ws.close(4013, "try again later"); } catch {}
      return;
    }

    let userId: string;
    let username: string;
    let verified = false;
    let rel: Rel | null = null;
    let persistRel = true;

    if (token) {
      let claims: SessionClaims | null = null;
      if (this.jwtSecret) {
        claims = await verifySessionJwt(token, this.jwtSecret);
        if (!claims) { expired(); return; }
      }
      const real = await this.fetchRelations(token);
      if (real === "revoked") { expired(); return; }
      if (real) {
        if (claims && claims.userId !== real.userId) { expired(); return; }
        const payload = claims ?? decodeJwtPayload(token);
        // A token that isn't a session (2FA-pending, register…) — the API
        // refuses these too, this is belt and braces.
        if (payload && (payload as any).purpose) { expired(); return; }
        userId = real.userId;
        username = typeof payload?.username === "string" && payload.username ? payload.username : "Unknown";
        verified = true;
        rel = { friends: new Set(real.friendIds), blocks: new Set(real.blockedIds), verified: true, tv: real.tokenVersion };
      } else if (claims) {
        // API unreachable, token verified locally: last verified lists.
        userId = claims.userId;
        if (this.k > 1 && this.homeOf(userId) !== this.shard) { this.wrongShard(ws); return; }
        username = typeof claims.username === "string" && claims.username ? claims.username : "Unknown";
        verified = true;
        const stored = await this.getRel(userId);
        // A password change (or sign-out-everywhere) bumps tokenVersion.
        // We can't ask the API, so refuse anything older than the newest
        // version it has confirmed to us.
        if (tokenVersionOf(claims) < (stored?.tv ?? 0)) { expired(); return; }
        rel = stored?.verified
          ? stored
          : { friends: new Set(), blocks: stored?.blocks ?? new Set(), verified: true, tv: stored?.tv ?? 0 };
        persistRel = !stored?.verified;
      } else {
        // Can't verify right now (no JWT_SECRET and the API is down).
        // Close with "try again later" so the client reconnects with
        // backoff, rather than falling back to an unverified identity.
        if (this.requireAuth || !claimedId || (this.k > 1 && this.homeOf(claimedId) !== this.shard) || (await this.getRel(claimedId))?.verified) {
          this.send(ws, { type: "error", message: "Signaling is temporarily unavailable." });
          try { ws.close(4013, "try again later"); } catch {}
          return;
        }
        userId = claimedId;
        username = String(msg.username || "Unknown").slice(0, 64);
      }
      if (verified && claimedId && claimedId !== userId!) { expired(); return; }
    } else {
      if (this.requireAuth) { expired(); return; }
      if (!claimedId) { this.send(ws, { type: "error", message: "userId required" }); return; }
      userId = claimedId;
      username = String(msg.username || "Unknown").slice(0, 64);
    }

    // Each user lives on exactly one shard; the Worker routes by the
    // connection's ?uid= hint (or the first frame), and a socket whose
    // verified identity belongs elsewhere is turned away.
    if (this.k > 1 && this.homeOf(userId) !== this.shard) { this.wrongShard(ws); return; }

    // Belt and braces: in strict mode nothing below may run unverified.
    if (this.requireAuth && !verified) { expired(); return; }

    if (!verified) {
      // Compat mode (SIGNAL_REQUIRE_AUTH unset): an account that has ever
      // signed in with a verified token can't be claimed without one.
      const stored = await this.getRel(userId);
      if (stored?.verified) { expired(); return; }
      // The claimed list only restricts who may reach / watch THIS socket.
      rel = { friends: new Set(strIds(msg.friendIds)), blocks: stored?.blocks ?? new Set(), verified: false, tv: stored?.tv ?? 0 };
    }

    // The socket may have closed while we awaited the API.
    const cur = this.state.get(ws);
    if (!cur) return;

    // Re-register on the same socket as a different user: drop the old identity.
    if (cur.userId && cur.userId !== userId) await this.unregister(ws, cur, true);

    // Evict an older socket for this user only now, after verification, so
    // a stale or revoked token can't kick the real session off.
    const existing = this.users.get(userId);
    if (existing && existing !== ws) {
      const ea = this.state.get(existing);
      this.send(existing, { type: "evicted" });
      // Detach it first so its close doesn't announce us as offline.
      if (ea) await this.unregister(existing, ea, false);
      try { existing.close(4000, "evicted"); } catch {}
    }
    if (!this.state.has(ws)) return;

    const discovery = msg.discovery === "connections" || msg.discovery === "hidden" ? msg.discovery : "everyone";
    this.users.set(userId, ws);
    this.setAtt(ws, {
      ...this.state.get(ws)!,
      userId, username: String(username).slice(0, 64), verified,
      token: verified ? token : null,
      discovery,
      lat: typeof msg.lat === "number" && Number.isFinite(msg.lat) ? msg.lat : null,
      lng: typeof msg.lng === "number" && Number.isFinite(msg.lng) ? msg.lng : null,
    });
    await this.applyRel(userId, rel!, persistRel);
    if (this.users.get(userId) !== ws) return; // superseded meanwhile
    this.send(ws, { type: "registered", userId });

    // Presence: tell online friends (on whichever shard) and collect the
    // snapshot in the same round trip.
    const onlineFriends = await this.presenceFanout(userId, this.rel.get(userId)!, "online");
    if (this.users.get(userId) !== ws) return;
    this.send(ws, { type: "presence-snapshot", friendIds: onlineFriends });

    await this.flushPending(userId, ws);
  }

  private wrongShard(ws: WebSocket) {
    this.send(ws, { type: "error", message: "Signaling is temporarily unavailable." });
    try { ws.close(4012, "wrong shard"); } catch {}
  }

  /** Remove a socket's user from the indexes. `announce` = tell friends
   *  they went offline. */
  private async unregister(ws: WebSocket, att: WsAttachment, announce: boolean): Promise<void> {
    const uid = att.userId;
    if (!uid) return;
    if (this.state.has(ws)) this.setAtt(ws, { ...this.state.get(ws)!, userId: null, verified: false, token: null });
    if (this.users.get(uid) !== ws) return;
    this.users.delete(uid);
    const r = this.rel.get(uid);
    if (!r) return;
    this.rel.delete(uid);
    if (this.relCache.size < REL_CACHE_MAX) this.relCache.set(uid, r);
    if (announce) await this.presenceFanout(uid, r, "offline");
  }

  async webSocketClose(ws: WebSocket) {
    const att = this.state.get(ws);
    if (!att) return;
    this.state.delete(ws);
    this.chains.delete(ws);
    if (att.ip) {
      const n = (this.ipCount.get(att.ip) || 1) - 1;
      if (n <= 0) this.ipCount.delete(att.ip); else this.ipCount.set(att.ip, n);
    }
    try { ws.close(1000, "bye"); } catch {}
    await this.leaveRoom(ws, att, true);
    await this.unregister(ws, att, true);
  }

  async webSocketError(ws: WebSocket) {
    await this.webSocketClose(ws);
  }
}

// ─── Worker entry ─────────────────────────────────────────────────────────

const CORS_HEADERS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET, OPTIONS", "Access-Control-Allow-Headers": "*" };

/** Forward a request to shard `i`, stamping the shard header. */
function toShard(env: Env, k: number, i: number, request: Request, body?: string): Promise<Response> {
  const headers = new Headers(request.headers);
  headers.set(SHARD_HEADER, String(i));
  // Without an explicit body the original request (body, upgrade and all)
  // is passed on; a fan-out supplies the body it already read.
  const req = body === undefined
    ? new Request(request, { headers })
    : new Request(request.url, { method: request.method, headers, body });
  return shardStub(env, i, k).fetch(req);
}

function withCors(resp: Response): Response {
  const headers = new Headers(resp.headers);
  headers.set("Access-Control-Allow-Origin", "*");
  headers.set("Access-Control-Expose-Headers", "*");
  return new Response(resp.body, { status: resp.status, statusText: resp.statusText, headers });
}

/** userId a connection's first `register` frame is for (unverified — only
 *  used to pick the shard, which verifies it). */
function routingUserId(data: unknown): string | null {
  try {
    // A register frame is small (its friend list is at most ~MAX_REL_IDS ids).
    if (frameLen(data as string | ArrayBuffer) > MAX_REL_IDS * (MAX_ID_LEN + 3) + 16_384) return null;
    const text = typeof data === "string" ? data : new TextDecoder().decode(data as ArrayBuffer);
    const msg = JSON.parse(text);
    if (!msg || msg.type !== "register") return null;
    if (typeof msg.token === "string" && msg.token.length < 8192) {
      const p = decodeJwtPayload(msg.token);
      if (p && isId(p.userId)) return p.userId as string;
    }
    return isId(msg.userId) ? msg.userId : null;
  } catch {
    return null;
  }
}

function closeCode(code: number | undefined): number {
  return typeof code === "number" && (code === 1000 || (code >= 3000 && code <= 4999)) ? code : 1000;
}

/**
 * Bridge for clients that don't send `?uid=` (desktop builds from before
 * sharding) while SIGNAL_SHARDS > 1. The Worker holds the client socket,
 * waits for the first `register` frame, picks that user's shard and pipes
 * frames both ways. Costs a live Worker per legacy connection (no
 * hibernation), so it's a transition aid, not the main path.
 */
function bridgeLegacy(request: Request, env: Env, k: number): Response {
  const pair = new WebSocketPair();
  const [client, server] = Object.values(pair);
  server.accept();
  let upstream: WebSocket | null = null;
  let opening = false;
  let closed = false;
  const buf: (string | ArrayBuffer)[] = [];
  let bufBytes = 0;
  const closeBoth = (code?: number, reason = "") => {
    if (closed) return;
    closed = true;
    try { server.close(closeCode(code), reason); } catch {}
    try { upstream?.close(closeCode(code), reason); } catch {}
  };
  server.addEventListener("message", (ev: MessageEvent) => {
    if (closed) return;
    if (upstream) { try { upstream.send(ev.data as string | ArrayBuffer); } catch {} return; }
    const size = frameLen(ev.data as string | ArrayBuffer);
    if (buf.length >= 64 || bufBytes + size > MAX_BUFFERED_BYTES_PER_SOCKET) { closeBoth(1008, "too many messages"); return; }
    bufBytes += size;
    buf.push(ev.data as string | ArrayBuffer);
    if (opening) return;
    const uid = routingUserId(ev.data);
    if (!uid) return; // wait for the register frame
    opening = true;
    void (async () => {
      try {
        const headers = new Headers(request.headers);
        headers.set(SHARD_HEADER, String(shardOf(uid, k)));
        const resp = await shardStub(env, shardOf(uid, k), k).fetch(new Request(request.url, { headers }));
        const ws = resp.webSocket;
        if (!ws) { closeBoth(4013, resp.status === 429 ? "too many connections" : "try again later"); return; }
        ws.accept();
        ws.addEventListener("message", (e: MessageEvent) => { try { server.send(e.data as string | ArrayBuffer); } catch {} });
        ws.addEventListener("close", (e: CloseEvent) => closeBoth(e.code, e.reason));
        ws.addEventListener("error", () => closeBoth(1011, "upstream error"));
        upstream = ws;
        if (closed) { try { ws.close(1000, "bye"); } catch {} return; }
        for (const m of buf.splice(0)) ws.send(m);
      } catch {
        closeBoth(1011, "upstream error");
      }
    })();
  });
  server.addEventListener("close", (e: CloseEvent) => closeBoth(e.code, e.reason));
  server.addEventListener("error", () => closeBoth(1011, "error"));
  return new Response(null, { status: 101, webSocket: client });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.method === "OPTIONS") return new Response(null, { headers: CORS_HEADERS });
    const url = new URL(request.url);
    // Shard-to-shard calls are internal; never let the public reach them.
    if (url.pathname.startsWith("/__internal")) return new Response("Not found", { status: 404 });
    const k = shardCount(env);

    if (request.headers.get("Upgrade")?.toLowerCase() === "websocket") {
      // WebSocket upgrades must pass through untouched.
      if (k <= 1) return toShard(env, k, 0, request);
      const uid = url.searchParams.get("uid");
      if (isId(uid)) return toShard(env, k, shardOf(uid, k), request);
      return bridgeLegacy(request, env, k);
    }

    if (k <= 1) return withCors(await toShard(env, k, 0, request));

    // Sharded admin/health: ask every shard and add it up.
    const all = Array.from({ length: k }, (_, i) => i);
    if (url.pathname === "/health") {
      const rs = await Promise.all(all.map(i => toShard(env, k, i, request).then(r => r.json() as Promise<{ users?: number; rooms?: number }>).catch(() => null)));
      const users = rs.reduce((n, r) => n + (r?.users || 0), 0);
      const rooms = rs.reduce((n, r) => n + (r?.rooms || 0), 0);
      const down = rs.filter(r => !r).length;
      return withCors(Response.json({ status: down ? "degraded" : "ok", users, rooms, shards: k, ...(down ? { shardsDown: down } : {}) }));
    }
    if (url.pathname === "/debug" || (url.pathname === "/broadcast" && request.method === "POST")) {
      if (!(await isAdmin(request, env.ADMIN_SECRET))) {
        return withCors(url.pathname === "/debug" ? new Response("Not found", { status: 404 }) : new Response("forbidden", { status: 403 }));
      }
      const body = request.method === "POST" ? await request.text() : undefined;
      const rs = await Promise.all(all.map(i => toShard(env, k, i, request, body).then(async r => (r.ok ? await r.json() : { error: r.status })).catch(() => ({ error: "unreachable" }))));
      if (url.pathname === "/debug") return withCors(Response.json({ shards: rs }));
      const sent = rs.reduce((n, r: any) => n + (r?.sent || 0), 0);
      const skipped = rs.reduce((n, r: any) => n + (r?.skipped || 0), 0);
      const failed = rs.filter((r: any) => !r?.ok).length;
      return withCors(Response.json({ ok: failed === 0, sent, skipped, ...(failed ? { shardsFailed: failed } : {}) }));
    }
    return withCors(await toShard(env, k, 0, request));
  },
};
