import { useState, useEffect, useLayoutEffect, useRef, useCallback, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { motion, AnimatePresence } from "motion/react";
import { sendFile, receiveFile, receiveFileStreamed, type ChunkSink } from "@vorp/core";
import { startTransferLog, updateTransferLog, transferDelivered, transferFailed, getTransferLog, clearTransferLog, subscribeTransferLog, formatTransferLog } from "./transferLog";
import { topSuggestion, trainClassifier, inferProjectId, featurize, shouldArm, onnxTopSuggestion, parseOnnxSidecar, type OnnxSidecar, type ClassifierModel, type TransferHistoryItem } from "./predictor";
import { candidateKey, logPrediction, logRelease, logPrestage, logEviction, exportSanitizedJson, predictorSummary, subscribePredictorLog, getPredictorLog } from "./predictorLog";
import { anyRealTransferActive, markRealTransferStart, waitForSpeculativeSlot } from "./prestagePriority";
import { recordOutcome as recordTransportOutcome, getAllStats as getTransportStats, thompsonPick as transportThompsonPick } from "./transport-stats";
import { track, identifyUser, resetAnalytics } from "./analytics";
import { ToggleSwitch } from "./components/ToggleSwitch";
import BoringAvatar from "boring-avatars";
import { VORP_PAIRS, paletteForSeed } from "./avatarPalette";
import { WorkspacePanel } from "./WorkspacePanel";
import { TermSessionPanel, openTermStart } from "./TermSessionPanel";
import { TERM_MIME, type TermInvite, endTermSession } from "./terminalSession";

// Viral attribution: a user who landed on a /v/:code drop page and later
// signed up counts as an "invited" signup. We persist the code at drop-page
// mount so the attribution survives the sign-in flow.
function viralSource(): string | null {
  try { return localStorage.getItem("vorp_viral_src"); } catch { return null; }
}
function setViralSource(code: string): void {
  try { localStorage.setItem("vorp_viral_src", code); } catch {}
}
function clearViralSource(): void {
  try { localStorage.removeItem("vorp_viral_src"); } catch {}
}

// Dev talks to the PRODUCTION signaling worker (nobody runs a local one);
// import.meta.env.DEV is compile-time false in any shipped build, so these
// dev branches can never leak into production output.
const SIGNAL_URL = import.meta.env.VITE_SIGNAL_URL || "wss://vorp-signal.adtyapnda.workers.dev";

// (The old "keep Render free tier alive" /health ping every 4 min was
// removed: signaling runs on Cloudflare Workers, which don't sleep.)

const STUN_SERVERS: RTCIceServer[] = [
  { urls: "stun:stun.cloudflare.com:3478" },
];

// TURN credentials — fetched from Cloudflare via API, cached for 1 hour
let _turnServers: RTCIceServer[] | null = null;
let _turnFetchedAt = 0;

function getIceServersSync(): RTCIceServer[] {
  if (_turnServers && Date.now() - _turnFetchedAt < 3600_000) return [...STUN_SERVERS, ..._turnServers];
  return [...STUN_SERVERS];
}

// Credentials live 1 h; refresh after 50 min so a connection made near
// the end of the window never gets creds that expire mid-handshake.
const TURN_FRESH_MS = 50 * 60_000;
let _turnInflight: Promise<void> | null = null;

/** Make sure TURN creds are fresh before a new RTCPeerConnection. Waits at
 *  most `maxWaitMs` so a slow API never blocks a connection (STUN-only and
 *  any still-valid creds are used meanwhile). */
async function ensureFreshTurn(maxWaitMs = 3000): Promise<void> {
  if (_turnServers && Date.now() - _turnFetchedAt < TURN_FRESH_MS) return;
  await Promise.race([
    prefetchTurnServers(API_URL).catch(() => {}),
    new Promise<void>(r => setTimeout(r, maxWaitMs)),
  ]);
}

async function prefetchTurnServers(apiBase: string): Promise<void> {
  if (_turnServers && Date.now() - _turnFetchedAt < TURN_FRESH_MS) return;
  if (_turnInflight) return _turnInflight;
  _turnInflight = fetchTurnServers(apiBase).finally(() => { _turnInflight = null; });
  return _turnInflight;
}

async function fetchTurnServers(apiBase: string): Promise<void> {
  const token = localStorage.getItem("vorp_token") || "";
  if (!token) {
    console.warn("[turn] NO TOKEN in localStorage — prefetch will likely 401");
  }
  console.log("[turn] fetching from " + apiBase + "/turn/credentials tokenLen=" + token.length);
  try {
    const res = await fetch(`${apiBase}/turn/credentials`, { cache: "no-store", signal: AbortSignal.timeout(10_000), headers: { Authorization: `Bearer ${token}` } });
    console.log("[turn] response status=" + res.status);
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      console.warn("[turn] non-OK body=" + body.slice(0, 200));
      return;
    }
    const data = await res.json();
    const servers = data.iceServers;
    const list = servers ? (Array.isArray(servers) ? servers : [servers]) : [];
    _turnServers = list;
    _turnFetchedAt = Date.now();
    const urlSummary = list.map(s => Array.isArray(s.urls) ? s.urls.join("|") : s.urls).join(" ; ");
    console.log("[turn] OK count=" + list.length + " urls=" + urlSummary.slice(0, 300));
    const hasTurn = list.some((s: RTCIceServer) => {
      const u: string[] = Array.isArray(s.urls) ? s.urls : [s.urls as string];
      return u.some((x: string) => typeof x === "string" && x.startsWith("turn:"));
    });
    if (!hasTurn) console.warn("[turn] WARNING: no entries with turn: scheme — relay candidates will not be gathered");
  } catch (e) {
    console.error("[turn] fetch threw:", e);
  }
}

/** Signaling errors carry no roomId today, so only treat an error as ours
 *  when it names our room, or (no roomId) is one of the messages that the
 *  step we're waiting on can produce. Stops a concurrent send's
 *  "Room not found" from killing an unrelated handshake. */
function isRoomError(msg: any, roomId: string, messages: string[]): boolean {
  if (!msg || msg.type !== "error") return false;
  if (typeof msg.roomId === "string" && msg.roomId) return msg.roomId === roomId;
  return messages.includes(msg.message);
}

function hasTurnRelay(): boolean {
  return getIceServersSync().some(s => (Array.isArray(s.urls) ? s.urls : [s.urls]).some(u => typeof u === "string" && /^turns?:/.test(u)));
}

// Backwards compat — some code still references ICE_SERVERS directly
const ICE_SERVERS = STUN_SERVERS;

/**
 * Inspect the active ICE candidate pair once connection is established and
 * report the transport path to analytics. Lets us measure in PostHog how
 * often direct P2P works vs how often TURN relay is needed vs fail.
 */
function reportIceType(pc: RTCPeerConnection, source: "send" | "receive"): void {
  let reported = false;
  const emit = (path: "host" | "srflx" | "prflx" | "relay" | "unknown", protocol?: string) => {
    if (reported) return;
    reported = true;
    import("./analytics").then(({ track }) => {
      track(path === "relay" ? "webrtc_used_relay" : "webrtc_used_direct", {
        source,
        candidateType: path,
        protocol: protocol || "unknown",
      });
    }).catch(() => {});
  };

  const check = async () => {
    try {
      const stats = await pc.getStats();
      let activePairId: string | undefined;
      stats.forEach(s => {
        // Chromium/WebView2: `transport` holds selectedCandidatePairId
        if (s.type === "transport" && (s as any).selectedCandidatePairId) {
          activePairId = (s as any).selectedCandidatePairId;
        }
      });
      if (!activePairId) {
        stats.forEach(s => {
          if (s.type === "candidate-pair" && (s as any).nominated && (s as any).state === "succeeded") {
            activePairId = (s as any).id;
          }
        });
      }
      if (!activePairId) return;

      let localCandidateId: string | undefined;
      stats.forEach(s => {
        if (s.type === "candidate-pair" && (s as any).id === activePairId) {
          localCandidateId = (s as any).localCandidateId;
        }
      });
      if (!localCandidateId) return;

      stats.forEach(s => {
        if (s.type === "local-candidate" && (s as any).id === localCandidateId) {
          const type = (s as any).candidateType as "host" | "srflx" | "prflx" | "relay";
          const protocol = (s as any).protocol as string;
          emit(type, protocol);
        }
      });
    } catch {
      // Swallow — analytics failure shouldn't break the transfer
    }
  };

  pc.addEventListener("connectionstatechange", () => {
    if (pc.connectionState === "connected") {
      // Wait a tick for stats to stabilize
      setTimeout(check, 1000);
    } else if (pc.connectionState === "failed") {
      if (reported) return;
      reported = true;
      import("./analytics").then(({ track }) => {
        track("webrtc_connect_failed", { source });
      }).catch(() => {});
    }
  });
}

const IS_TAURI_EARLY = !!(window as any).__TAURI_INTERNALS__;
if (IS_TAURI_EARLY) {
  document.documentElement.style.background = 'transparent';
  document.body.style.background = 'transparent';
}
const tauriWindowPromise = IS_TAURI_EARLY ? import("@tauri-apps/api/window") : null;
// Dev (vite server origin) must use the relative /api so the vite proxy
// makes it same-origin: the prod API's CORS allowlist has tauri.localhost
// but not localhost:1420. DEV is compile-time false in shipped builds.
const API_URL = import.meta.env.VITE_API_URL || (import.meta.env.DEV ? "/api" : (IS_TAURI_EARLY ? "https://projectvorp.com/api" : "/api"));

// User-facing error formatting for auth flows. "Failed to fetch" is
// fetch()'s catch-all for "no response" — the user doesn't care if it
// was DNS, WiFi off, VPN dropped, or the API being down; from their
// seat the answer is the same. navigator.onLine catches the OS-level
// "network adapter unplugged" case before the request even leaves the
// machine, but it's spotty under proxies, so we belt-and-suspenders
// with the error-message sniff as well.
function friendlyAuthError(err: any, fallback = "Something went wrong. Try again."): string {
  if (typeof navigator !== "undefined" && navigator.onLine === false) {
    return "You're offline. Check your connection.";
  }
  const m = (err?.message || "").toLowerCase();
  if (m.includes("failed to fetch") || m.includes("networkerror") || m.includes("error sending request")) {
    return "You're offline. Check your connection.";
  }
  return err?.message || fallback;
}

// Streaming sink that pipes received chunks straight to a Rust-managed
// file handle in ~/VORP. The whole point: the assembled file never lives
// in JS memory, so transfers aren't capped by WebView2's heap (~1–4 GB).
// Pairs with the recv_open / recv_write / recv_close commands in lib.rs.
type AbortableSink = ChunkSink & { abort(): Promise<void>; readonly savedPath: string };

// A File stand-in that reads from disk on demand. The transfer engine only
// calls .size, .name and .slice(a, b).arrayBuffer(), so this lets it send a
// file of ANY size (up to 99 TB and beyond) without loading it into memory:
// each 256 KB chunk is read from disk by Rust when it's about to go out.
function diskBackedFile(path: string, size: number, name: string): File {
  const read = async (offset: number, len: number): Promise<ArrayBuffer> => {
    if (len <= 0) return new ArrayBuffer(0);
    const { invoke } = await import("@tauri-apps/api/core");
    const resp: any = await invoke("read_file_range", { path, offset, len });
    if (resp instanceof ArrayBuffer) return resp;
    const u = resp instanceof Uint8Array ? resp : new Uint8Array(resp);
    return u.buffer.slice(u.byteOffset, u.byteOffset + u.byteLength) as ArrayBuffer;
  };
  return {
    name, size, type: "", lastModified: Date.now(),
    slice(start = 0, end = size) {
      const a = Math.max(0, start), b = Math.min(size, end);
      return { size: b - a, arrayBuffer: () => read(a, b - a) } as unknown as Blob;
    },
  } as unknown as File;
}

// Keep the computer awake while any transfer runs (huge sends take days and
// sleep would kill the connection). Counted, so overlapping transfers work.
let awakeCount = 0;
async function holdAwake(on: boolean) {
  awakeCount = Math.max(0, awakeCount + (on ? 1 : -1));
  if (on ? awakeCount !== 1 : awakeCount !== 0) return;
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    await invoke("keep_awake", { on });
  } catch { /* not in Tauri, or older build */ }
}

function makeTauriRecvSink(): AbortableSink {
  let handleId = 0;
  let savedPath = "";
  let opened = false;
  let invokePromise: Promise<typeof import("@tauri-apps/api/core").invoke> | null = null;
  const getInvoke = () => {
    if (!invokePromise) invokePromise = import("@tauri-apps/api/core").then(m => m.invoke);
    return invokePromise;
  };
  return {
    async setup(meta) {
      const invoke = await getInvoke();
      const r = await invoke<{ handleId: number; path: string }>("recv_open", {
        fileName: meta.fileName,
        totalSize: meta.fileSize,
      });
      handleId = r.handleId;
      savedPath = r.path;
      opened = true;
    },
    async write(offset, data) {
      const invoke = await getInvoke();
      // Raw-binary IPC: the Uint8Array is the body. Handle id + offset
      // travel in headers because Tauri's binary body carries one payload.
      await invoke("recv_write", new Uint8Array(data), {
        headers: {
          "x-vorp-handle": String(handleId),
          "x-vorp-offset": String(offset),
        },
      } as any);
    },
    async close() {
      const invoke = await getInvoke();
      await invoke("recv_close", { handleId });
      return savedPath;
    },
    // Tear down a receive that stalled or duplicated, deleting the
    // partial file so it doesn't litter ~/VORP looking like a real
    // download. Safe to call even if setup never ran.
    async abort() {
      if (!opened) return;
      opened = false;
      try {
        const invoke = await getInvoke();
        await invoke("recv_abort", { handleId });
      } catch (e) {
        console.warn("[recv] abort failed:", e);
      }
    },
    // Where the file actually landed in ~/VORP (collision suffix included).
    // Read after the transfer to e.g. unpack a received .vorpfolder archive.
    get savedPath() { return savedPath; },
  };
}

// ---- Types ----

interface UserInfo {
  userId: string;
  email: string;
  username: string;
  tag: string;
  usageBytes: number;
  usageLimitBytes: number;
  bio?: string;
  profilePicUrl?: string;
  developer?: boolean;
}

interface FriendEntry {
  friendId: string;
  username: string;
  tag: string;
  email?: string;
  bio?: string;
  status: string;
  pinned: boolean;
  profilePicUrl?: string;
}

interface SearchResult {
  userId: string;
  username: string;
  tag?: string;
  email?: string;
}

interface QueueItem {
  queueId: string;
  senderId?: string;
  senderUsername: string;
  fileName: string;
  fileSize: number;
  createdAt: string;
  // Present only when this queued file is part of a folder send.
  folderId?: string;
  folderName?: string;
  folderCount?: number;
  folderBytes?: number;
  folderIndex?: number;
}

interface StorageFile {
  fileId: string;
  name: string;
  size: number;
  mimeType: string;
  createdAt: string;
  parentFolder?: string;
  isFolder?: boolean;
}

interface TransferRecord {
  transferId: string;
  fileName: string;
  fileSize: number;
  createdAt: string;
  direction?: "sent" | "received";
  senderId?: string | null;
  receiverId?: string | null;
  senderUsername?: string | null;
  receiverUsername?: string | null;
}

// Resolve a transfer row into the viewing user's perspective. The
// activity list merges two kinds of rows:
//   1. Rows I recorded (senderId === me) — `direction` is authoritative,
//      and receiverUsername is the other party.
//   2. The other party's "sent to me" row (senderId === them,
//      receiverId === me), surfaced via the receiverId-index. For those
//      I'm always the receiver, no matter what `direction` says (it's
//      from THEIR point of view, where they "sent").
// Computing the label off the raw `direction` is what produced
// "Sent to <me>" on files I actually received.
function transferParty(t: TransferRecord, myId: string | null | undefined): { isSent: boolean; other: string } {
  if (t.senderId && myId && t.senderId === myId) {
    const isSent = t.direction !== "received";
    return { isSent, other: t.receiverUsername || "someone" };
  }
  if (t.receiverId && myId && t.receiverId === myId) {
    return { isSent: false, other: t.senderUsername || "someone" };
  }
  // Legacy rows with no ids: fall back to the stored direction.
  const isSent = t.direction === "sent" || !t.direction;
  return { isSent, other: (isSent ? t.receiverUsername : t.senderUsername) || "someone" };
}

type View = "home" | "send" | "receive" | "friends" | "connections" | "vault" | "history" | "settings" | "inbox" | "profile" | "activity";


type AuthMode = "signin" | "register" | null;

// ---- Helpers ----

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

// A folder travels as one "name.vorpfolder" archive. Show the user the
// folder name (with a "(folder)" hint), never the internal marker.
function prettyTransferName(name: string): string {
  if (name.toLowerCase().endsWith(".vorpfolder")) {
    return `${name.slice(0, -".vorpfolder".length)} (folder)`;
  }
  return name;
}

function getGreeting(): string {
  const h = new Date().getHours();
  if (h < 12) return "Good morning";
  if (h < 17) return "Good afternoon";
  return "Good evening";
}

function timeAgo(dateStr: string): string {
  if (!dateStr) return "";
  const diff = Date.now() - new Date(dateStr).getTime();
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  return `${days}d ago`;
}

// Minimal markdown renderer for release notes. Used by both the
// post-update popup and the "What's new" modal so the body text from
// GitHub releases renders with proper section headers, sub-bullets,
// and bold instead of one wall of pre-wrap plain text.
//
// Supported syntax (we control all release-note authoring so we don't
// need a defensive parser):
//   # Heading          → big title (rarely needed; tag is already shown)
//   ## Section header  → section title
//   - top-level bullet
//     - sub-bullet     (two-space indent)
//   **bold text**      inline emphasis
//   <blank line>       → small vertical gap
//
// XSS note: GitHub release bodies are author-controlled (us), so even
// though renderInline accepts arbitrary text, there's no untrusted
// input path here.
function renderInlineRN(text: string): React.ReactNode {
  const parts = text.split(/(\*\*[^*]+\*\*)/g);
  return parts.map((part, i) => {
    if (/^\*\*[^*]+\*\*$/.test(part)) {
      return <strong key={i} style={{ color: "#fff" }}>{part.slice(2, -2)}</strong>;
    }
    return <span key={i}>{part}</span>;
  });
}

function renderReleaseNotes(body: string): React.ReactNode {
  const lines = body.split(/\r?\n/);
  return lines.map((line, i) => {
    if (/^#{2,3}\s+/.test(line)) {
      return (
        <div key={i} style={{ fontSize: 15, fontWeight: 700, color: "#fff", marginTop: 16, marginBottom: 6, letterSpacing: 0.1 }}>
          {renderInlineRN(line.replace(/^#{2,3}\s+/, ""))}
        </div>
      );
    }
    if (/^#\s+/.test(line)) {
      return (
        <div key={i} style={{ fontSize: 19, fontWeight: 700, color: "#fff", marginTop: 4, marginBottom: 6 }}>
          {renderInlineRN(line.replace(/^#\s+/, ""))}
        </div>
      );
    }
    if (/^\s{2,}[-*]\s+/.test(line)) {
      return (
        <div key={i} style={{ display: "flex", gap: 8, marginLeft: 22, fontSize: 12.5, lineHeight: 1.55, color: "rgba(255,255,255,0.7)", marginBottom: 2 }}>
          <span style={{ flexShrink: 0, color: "rgba(255,255,255,0.35)" }}>◦</span>
          <div>{renderInlineRN(line.replace(/^\s+[-*]\s+/, ""))}</div>
        </div>
      );
    }
    if (/^[-*]\s+/.test(line)) {
      return (
        <div key={i} style={{ display: "flex", gap: 10, fontSize: 13, lineHeight: 1.55, color: "rgba(255,255,255,0.85)", marginBottom: 4 }}>
          <span style={{ flexShrink: 0, color: "rgba(255,255,255,0.5)" }}>•</span>
          <div>{renderInlineRN(line.replace(/^[-*]\s+/, ""))}</div>
        </div>
      );
    }
    if (line.trim().length === 0) {
      return <div key={i} style={{ height: 4 }} />;
    }
    return (
      <div key={i} style={{ fontSize: 12.5, lineHeight: 1.6, color: "rgba(255,255,255,0.72)", marginBottom: 3 }}>
        {renderInlineRN(line)}
      </div>
    );
  });
}

// VORP avatar palette — moved to avatarPalette.ts so the landing site's
// invite page (/add/:username) renders the same deterministic avatar
// the friend will see in the app.

/**
 * Wraps BoringAvatar's beam variant and replaces its eye <rect>s with
 * perfect circles to match the VORP logo's eyes. Boring-avatars uses
 * 1.5x2 rectangles for eyes; we mutate them post-render to width=height=2
 * with rx=ry=1, which renders as a true circle. Pure DOM tweak — no fork.
 */
const BoringAvatarPerfectEyes = ({ size, seed }: { size: number; seed: string }) => {
  const wrapperRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const root = wrapperRef.current;
    if (!root) return;
    const svg = root.querySelector("svg");
    if (!svg) return;
    // Beam variant places eyes at y=14, with widths 1.5. Match those
    // and make them perfect circles. Don't touch the mouth (also a
    // rect, but with different dims).
    // Overlay each 1.5x2 eye <rect> with a sibling <circle>. Boring-avatars
    // uses rectangles natively; the avatar wrapper's tracking + squint
    // animation finds those rects by dimension to read positions and
    // hide them. Replacing the rects broke that — so we KEEP the rects
    // (made invisible) and add visible circles on top.
    // Tagged with data-vorp-eye-overlay so we don't double-add on
    // re-renders, and so the animation code can hide them in lockstep
    // with the rects when the face transitions to squint/celebrate.
    svg.querySelectorAll<SVGCircleElement>("circle[data-vorp-eye-overlay]").forEach(c => c.remove());
    svg.querySelectorAll<SVGRectElement>('rect[width="1.5"][height="2"]').forEach((r) => {
      const x = parseFloat(r.getAttribute("x") || "0");
      const y = parseFloat(r.getAttribute("y") || "0");
      const w = parseFloat(r.getAttribute("width") || "0");
      const h = parseFloat(r.getAttribute("height") || "0");
      const fill = r.getAttribute("fill") || "currentColor";
      // Make the underlying rect invisible without removing it — the
      // animation code still needs `rect[width="1.5"][height="2"]` to
      // resolve positions for tracking + facial expressions.
      r.setAttribute("opacity", "0");
      const c = document.createElementNS("http://www.w3.org/2000/svg", "circle");
      c.setAttribute("cx", String(x + w / 2));
      c.setAttribute("cy", String(y + h / 2));
      c.setAttribute("r", "1.05");
      c.setAttribute("fill", fill);
      c.setAttribute("data-vorp-eye-overlay", "");
      r.parentNode?.insertBefore(c, r.nextSibling);
    });
  }, [seed, size]);
  return (
    <div ref={wrapperRef} style={{ display: "inline-flex", width: size, height: size, lineHeight: 0 }}>
      <BoringAvatar size={size} name={seed} variant="beam" colors={paletteForSeed(seed)} />
    </div>
  );
};

// Legacy export name preserved for the few call sites that still
// expect a flat list (e.g. CSS accents). Resolves to all colours.
const VORP_AVATAR_PALETTE = VORP_PAIRS.flatMap(p => [p.bg, p.blob]);

const AVATAR_PIXELS: Record<"sm" | "md" | "lg" | "xl", number> = {
  sm: 26, md: 36, lg: 48, xl: 64,
};

// Smiley swap table — leave empty for each user to render their own
// natural beam seed. Add { username: otherUsername } pairs here to
// "swap" two accounts' default smileys without DB changes.
const SEED_SWAPS: Record<string, string> = {
  // Aditya's avatar mimics calmhawk474's beam silhouette so the user
  // appears as a recognisable face rather than the random hash. Color
  // is overridden separately via AVATAR_COLOR_OVERRIDES.
  aditya: "calmhawk474",
};

function effectiveSeed(name: string): string {
  const n = (name || "?").trim().toLowerCase();
  return SEED_SWAPS[n] || n;
}

// Deterministic mirror flip — half the seeds get scaleX(-1) so the
// crowd of beam faces doesn't all look the same direction.
function beamFlip(name: string): boolean {
  let h = 0;
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) | 0;
  return (h & 1) === 1;
}

// Single global cursor tracker so freshly-mounted BeamFaces can use
// the current cursor position without waiting for the next mousemove.
let _cursorX = -9999, _cursorY = -9999;
let _cursorListenerInstalled = false;
function ensureCursorTracking() {
  if (_cursorListenerInstalled || typeof window === "undefined") return;
  _cursorListenerInstalled = true;
  window.addEventListener("mousemove", (e) => {
    _cursorX = e.clientX;
    _cursorY = e.clientY;
    wakeBeams();
  }, { passive: true });
  window.addEventListener("resize", wakeBeams, { passive: true });
  document.addEventListener("visibilitychange", () => { if (!document.hidden) wakeBeams(); });
}

// Perf: each tracking avatar's rAF loop parks itself once the face has
// settled (and while the window is hidden); input that could move the
// target wakes it again. Before this, every face ran 60 fps forever with
// a forced layout read per frame, even with the app idle in the tray.
const _beamWakers = new Set<() => void>();
function wakeBeams() { for (const w of _beamWakers) { try { w(); } catch {} } }
const _reducedMotion = typeof window !== "undefined" && typeof window.matchMedia === "function"
  ? window.matchMedia("(prefers-reduced-motion: reduce)")
  : null;

// External target override — when set, the tracking BeamFace looks
// at this screen-space point instead of the cursor. Used during file
// transfers to make the contact's eyes follow the moving ring dot.
let _externalTarget: { x: number; y: number } | null = null;
function setBeamExternalTarget(t: { x: number; y: number } | null) {
  _externalTarget = t;
  wakeBeams();
}

// Module-level avatar-reactions flag, kept in sync with the user's
// settings toggle. Components subscribe to PREFS_EVENT to re-render
// when it flips so tracking starts/stops live without app reload.
const PREFS_EVENT = "vorp:prefs-changed";
let _prefAvatarReactions = typeof localStorage !== "undefined" && localStorage.getItem("vorp_pref_avatar_reactions") !== "false";
function notifyPrefsChanged(avatarReactions: boolean) {
  _prefAvatarReactions = avatarReactions;
  if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent(PREFS_EVENT));
}

// Beam avatar wrapper. With `tracking`, the eyes + mouth + head all
// follow the cursor smoothly via rAF lerp and the mouth becomes a
// small filled "o" so the face reads as curiously watching.
function BeamFace({ size, name, tracking = false, celebrating = false }: { size: number; name: string; tracking?: boolean; celebrating?: boolean }) {
  const outerRef = useRef<HTMLDivElement>(null);
  const innerRef = useRef<HTMLDivElement>(null);
  const seed = effectiveSeed(name);
  const flip = beamFlip(seed);
  const [reactionsOn, setReactionsOn] = useState(_prefAvatarReactions);
  const [squinting, setSquinting] = useState(false);
  const [celebrationActive, setCelebrationActive] = useState(false);
  useEffect(() => {
    const handler = () => setReactionsOn(_prefAvatarReactions);
    window.addEventListener(PREFS_EVENT, handler);
    return () => window.removeEventListener(PREFS_EVENT, handler);
  }, []);
  // Easter egg: clicking the avatar triggers a brief >_< squint.
  const handleSquint = useCallback(() => setSquinting(true), []);
  useEffect(() => {
    if (!squinting) return;
    const t = setTimeout(() => setSquinting(false), 380);
    return () => clearTimeout(t);
  }, [squinting]);
  // Celebration: when prop flips true (transfer just completed), run
  // the happy ^_^ pop for ~750ms. Re-trigger on each prop transition.
  const celebrationStartRef = useRef(0);
  useEffect(() => {
    if (!celebrating) return;
    setCelebrationActive(true);
    celebrationStartRef.current = performance.now();
    wakeBeams();
    const t = setTimeout(() => setCelebrationActive(false), 750);
    return () => clearTimeout(t);
  }, [celebrating]);
  // Expression precedence: celebrate > squint > normal.
  const expression: "normal" | "squint" | "celebrate" =
    celebrationActive ? "celebrate" : squinting ? "squint" : "normal";
  useEffect(() => {
    const inner = innerRef.current;
    if (!inner) return;
    const eyes = Array.from(inner.querySelectorAll<SVGRectElement>('svg rect[width="1.5"]'));
    const mouth = inner.querySelector<SVGPathElement>("svg path");

    // Idempotent restore — every run clears any prior expression
    // override so we don't accumulate injected nodes or stale paths.
    eyes.forEach(e => { e.style.display = ""; });
    // Overlay eye circles need the same restore — squint/celebrate hides
    // them; reverting to normal must show them again.
    inner.querySelectorAll<SVGCircleElement>("circle[data-vorp-eye-overlay]")
      .forEach(c => { c.style.display = ""; });
    inner.querySelectorAll('[data-squint]').forEach(n => n.remove());
    if (mouth) {
      const saved = mouth.getAttribute("data-orig-d");
      if (saved) {
        mouth.setAttribute("d", saved);
        mouth.removeAttribute("data-orig-d");
        // Also restore the original mouth styling we may have changed.
        const savedFill = mouth.getAttribute("data-orig-fill");
        const savedStroke = mouth.getAttribute("data-orig-stroke");
        const savedSw = mouth.getAttribute("data-orig-sw");
        if (savedFill !== null) { mouth.setAttribute("fill", savedFill); mouth.removeAttribute("data-orig-fill"); }
        if (savedStroke !== null) { mouth.setAttribute("stroke", savedStroke); mouth.removeAttribute("data-orig-stroke"); }
        if (savedSw !== null) { mouth.setAttribute("stroke-width", savedSw); mouth.removeAttribute("data-orig-sw"); }
      }
    }

    if (expression === "normal" || !reactionsOn || eyes.length < 2) return;

    const eyeColor = eyes[0].getAttribute("fill") || "#000";
    const parent = eyes[0].parentNode as SVGElement | null;
    if (!parent) return;

    const sorted = [...eyes].sort((a, b) =>
      parseFloat(a.getAttribute("x") || "0") - parseFloat(b.getAttribute("x") || "0")
    );
    const center = (rect: SVGRectElement) => ({
      cx: parseFloat(rect.getAttribute("x") || "0") + parseFloat(rect.getAttribute("width") || "0") / 2,
      cy: parseFloat(rect.getAttribute("y") || "0") + parseFloat(rect.getAttribute("height") || "0") / 2,
    });
    const ns = "http://www.w3.org/2000/svg";
    const makePath = (d: string) => {
      const p = document.createElementNS(ns, "path");
      p.setAttribute("d", d);
      p.setAttribute("fill", "none");
      p.setAttribute("stroke", eyeColor);
      p.setAttribute("stroke-width", "0.7");
      p.setAttribute("stroke-linecap", "round");
      p.setAttribute("stroke-linejoin", "round");
      p.setAttribute("data-squint", "");
      return p;
    };

    eyes.forEach(e => { e.style.display = "none"; });
    // Also hide our injected eye overlay circles so the squint/celebrate
    // chevrons + arcs aren't drawn on top of them.
    parent.querySelectorAll<SVGCircleElement>("circle[data-vorp-eye-overlay]").forEach(c => { c.style.display = "none"; });
    const left = center(sorted[0]);
    const right = center(sorted[1]);

    if (expression === "squint") {
      // >_<  — chevrons pointing inward, flat "--" mouth.
      const half = 1.1, inset = 0.9;
      const chev = (cx: number, cy: number, pointingRight: boolean) =>
        pointingRight
          ? `M ${cx - inset} ${cy - half} L ${cx + inset} ${cy} L ${cx - inset} ${cy + half}`
          : `M ${cx + inset} ${cy - half} L ${cx - inset} ${cy} L ${cx + inset} ${cy + half}`;
      parent.appendChild(makePath(chev(left.cx, left.cy, true)));
      parent.appendChild(makePath(chev(right.cx, right.cy, false)));
      if (mouth) {
        mouth.setAttribute("data-orig-d", mouth.getAttribute("d") || "");
        mouth.setAttribute("data-orig-fill", mouth.getAttribute("fill") || "");
        mouth.setAttribute("data-orig-stroke", mouth.getAttribute("stroke") || "");
        mouth.setAttribute("data-orig-sw", mouth.getAttribute("stroke-width") || "");
        mouth.setAttribute("d", "M 16 21 L 21 21");
        mouth.setAttribute("fill", "none");
        mouth.setAttribute("stroke", eyeColor);
        mouth.setAttribute("stroke-width", "0.7");
      }
    } else if (expression === "celebrate") {
      // ^_^ — eyes are happy upward-curving arcs, mouth widens.
      const span = 1.6, dip = 0.55;
      const arc = (cx: number, cy: number) =>
        `M ${cx - span / 2} ${cy - 0.2} Q ${cx} ${cy + dip} ${cx + span / 2} ${cy - 0.2}`;
      parent.appendChild(makePath(arc(left.cx, left.cy)));
      parent.appendChild(makePath(arc(right.cx, right.cy)));
      if (mouth) {
        mouth.setAttribute("data-orig-d", mouth.getAttribute("d") || "");
        mouth.setAttribute("data-orig-fill", mouth.getAttribute("fill") || "");
        mouth.setAttribute("data-orig-stroke", mouth.getAttribute("stroke") || "");
        mouth.setAttribute("data-orig-sw", mouth.getAttribute("stroke-width") || "");
        // Wide cheerful grin centred at the original mouth y (~21).
        mouth.setAttribute("d", "M 13 20 Q 18 23.5 23 20");
        mouth.setAttribute("fill", "none");
        mouth.setAttribute("stroke", eyeColor);
        mouth.setAttribute("stroke-width", "0.85");
      }
    }
  }, [expression, reactionsOn, name, size]);
  const effectiveTracking = tracking && reactionsOn && !_reducedMotion?.matches;
  useEffect(() => {
    if (!effectiveTracking) return;
    ensureCursorTracking();
    const outer = outerRef.current;
    const inner = innerRef.current;
    if (!outer || !inner) return;

    // Eyes — beam hardcodes them as 1.5 × 2 unit rects. Selecting by
    // dimensions instead of fill, because faceColor flips between
    // #000 and #FFF depending on the wrapper darkness — selecting by
    // colour silently missed every dark-wrapper seed.
    const eyes = Array.from(inner.querySelectorAll<SVGRectElement>('svg rect[width="1.5"][height="2"]'));
    if (!eyes.length) return;
    // The eye rects are invisible (opacity 0); the visible eyes are
    // <circle data-vorp-eye-overlay> siblings. Translate both in
    // lockstep so cursor-tracking still moves the visible eyes.
    const eyeOverlays = Array.from(inner.querySelectorAll<SVGCircleElement>("circle[data-vorp-eye-overlay]"));

    let raf = 0;
    let cEyeX = 0, cEyeY = 0;
    let cHeadX = 0, cHeadY = 0;
    let last = performance.now();
    const maxEye = 0.85;
    const maxHead = Math.max(2, size * 0.025);

    const tick = (now: number) => {
      const dt = Math.min(64, now - last);
      last = now;
      const ease = 1 - Math.pow(1 - 0.18, dt / 16);

      // Compute target each frame so external overrides (transfer
      // ring dot) and cursor moves both flow through the same lerp.
      let tEyeX = 0, tEyeY = 0, tHeadX = 0, tHeadY = 0;
      const r = outer.getBoundingClientRect();
      if (r.width) {
        const acx = r.left + r.width / 2;
        const acy = r.top + r.height / 2;
        const ext = _externalTarget;
        const px = ext ? ext.x : _cursorX;
        const py = ext ? ext.y : _cursorY;
        const dx = px - acx;
        const dy = py - acy;
        if (Math.abs(dx) <= 5000 && Math.abs(dy) <= 5000) {
          const dist = Math.hypot(dx, dy) || 1;
          let ox = (dx / dist) * maxEye;
          const oy = (dy / dist) * maxEye;
          if (flip) ox = -ox;
          tEyeX = ox;
          tEyeY = oy;
          tHeadX = (dx / dist) * maxHead;
          tHeadY = (dy / dist) * maxHead;
        }
      }

      cEyeX += (tEyeX - cEyeX) * ease;
      cEyeY += (tEyeY - cEyeY) * ease;
      cHeadX += (tHeadX - cHeadX) * ease;
      cHeadY += (tHeadY - cHeadY) * ease;
      const eyeT = `translate(${cEyeX.toFixed(3)} ${cEyeY.toFixed(3)})`;
      eyes.forEach(eye => eye.setAttribute("transform", eyeT));
      eyeOverlays.forEach(c => c.setAttribute("transform", eyeT));
      // Celebration scale pop layered onto the head translate.
      let scale = 1;
      const start = celebrationStartRef.current;
      if (start) {
        const p = Math.min(1, (now - start) / 750);
        if (p >= 1) {
          celebrationStartRef.current = 0;
        } else {
          // Half-sine bump: 0 → 1.13 (peak at 50%) → 1.
          scale = 1 + 0.13 * Math.sin(p * Math.PI);
        }
      }
      outer.style.transform = `translate(${cHeadX.toFixed(2)}px, ${cHeadY.toFixed(2)}px) scale(${scale.toFixed(3)})`;
      const settled = !celebrationStartRef.current
        && Math.abs(tEyeX - cEyeX) < 0.002 && Math.abs(tEyeY - cEyeY) < 0.002
        && Math.abs(tHeadX - cHeadX) < 0.01 && Math.abs(tHeadY - cHeadY) < 0.01;
      raf = settled || document.hidden ? 0 : requestAnimationFrame(tick);
    };

    const wake = () => {
      if (raf || document.hidden) return;
      last = performance.now();
      raf = requestAnimationFrame(tick);
    };
    _beamWakers.add(wake);
    raf = requestAnimationFrame(tick);
    return () => {
      _beamWakers.delete(wake);
      if (raf) cancelAnimationFrame(raf);
      outer.style.transform = "";
    };
  }, [name, size, effectiveTracking, flip]);
  return (
    <div
      ref={outerRef}
      onClick={handleSquint}
      style={{
        display: "inline-flex",
        width: size,
        height: size,
        lineHeight: 0,
        willChange: tracking ? "transform" : undefined,
        cursor: "pointer",
      }}
    >
      <div
        ref={innerRef}
        style={{
          display: "inline-flex",
          width: size,
          height: size,
          lineHeight: 0,
          transform: flip ? "scaleX(-1)" : undefined,
        }}
      >
        <BoringAvatarPerfectEyes size={size} seed={seed} />
      </div>
    </div>
  );
}

function Avatar({ name, size = "md", className = "", idleWave = false }: {
  url?: string; name: string; size?: "sm" | "md" | "lg" | "xl" | number; className?: string;
  /** Easter egg: after 6s of no user input, do a quick wave. */
  idleWave?: boolean;
}) {
  const sizeClass = typeof size === "string" ? `avatar-${size}` : "";
  const [waving, setWaving] = useState(false);
  useEffect(() => {
    if (!idleWave) return;
    let armTimer: number | undefined;
    let clearTimer: number | undefined;
    const arm = () => {
      if (armTimer) clearTimeout(armTimer);
      if (clearTimer) clearTimeout(clearTimer);
      setWaving(false);
      armTimer = window.setTimeout(() => {
        setWaving(true);
        // Self-clear after the animation duration so it can re-trigger
        // on the next idle window.
        clearTimer = window.setTimeout(() => setWaving(false), 900);
        armTimer = undefined;
      }, 6000);
    };
    const events: (keyof WindowEventMap)[] = ["mousemove", "mousedown", "keydown", "wheel", "touchstart"];
    events.forEach(e => window.addEventListener(e, arm, { passive: true }));
    arm();
    return () => {
      if (armTimer) clearTimeout(armTimer);
      if (clearTimer) clearTimeout(clearTimer);
      events.forEach(e => window.removeEventListener(e, arm));
    };
  }, [idleWave]);
  const cls = ["avatar", sizeClass, "avatar-identicon", waving && "vorp-avatar-wave", className]
    .filter(Boolean).join(" ");
  const px = typeof size === "number" ? size : AVATAR_PIXELS[size];
  const inlineDim = typeof size === "number" ? { width: px, height: px } : undefined;
  const seed = (name || "?").trim().toLowerCase();
  return (
    <div className={cls} style={inlineDim} aria-label={`${name} avatar`}>
      <BeamFace size={px} name={seed} />
    </div>
  );
}

async function downloadBlob(url: string, fileName: string) {
  // On Tauri: invoke Rust to download directly to the user's Downloads folder
  if ((window as any).__TAURI_INTERNALS__) {
    const { invoke } = await import("@tauri-apps/api/core");
    await invoke("download_to_downloads", { url, fileName });
    return;
  }
  // On web: direct anchor click — browser follows Content-Disposition: attachment
  const a = document.createElement("a");
  a.href = url;
  a.rel = "noopener";
  a.style.display = "none";
  document.body.appendChild(a);
  a.click();
  setTimeout(() => a.remove(), 200);
}

function isPreviewable(fileName: string): "image" | "video" | "audio" | "pdf" | null {
  const ext = fileName.split(".").pop()?.toLowerCase() || "";
  if (["jpg", "jpeg", "png", "gif", "webp", "svg", "bmp", "ico"].includes(ext)) return "image";
  if (["mp4", "webm", "mov", "avi", "mkv"].includes(ext)) return "video";
  if (["mp3", "wav", "ogg", "m4a", "flac", "aac"].includes(ext)) return "audio";
  if (ext === "pdf") return "pdf";
  return null;
}

function authHeaders() {
  const token = localStorage.getItem("vorp_token");
  return {
    "Content-Type": "application/json",
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };
}

// Per-call timeout for api(). A hung request (captive portal, dead Wi-Fi)
// must not freeze a button forever. Known-long calls get more room.
function apiTimeoutMs(path: string, opts?: RequestInit): number {
  const p = path.split("?")[0];
  const body = opts?.body;
  if (body && typeof body !== "string" && !(body instanceof URLSearchParams)) return 10 * 60_000; // raw uploads
  if (/^\/workspaces\/[^/]+\/ask$/.test(p)) return 180_000;               // Claude answer
  if (/^\/workspaces\/[^/]+\/files$/.test(p)) return 60_000;
  if (/^\/queue\/send\/[^/]+\/complete$/.test(p)) return 120_000;          // S3 multipart complete
  if (/^\/queue\/send(\/[^/]+\/part-urls)?$/.test(p)) return 60_000;       // many presigned parts
  return 15_000;
}

async function api(path: string, opts?: RequestInit) {
  const res = await fetch(`${API_URL}${path}`, {
    // Caller-supplied signal wins; otherwise abort after apiTimeoutMs.
    signal: opts?.signal ?? AbortSignal.timeout(apiTimeoutMs(path, opts)),
    // `cache: "no-store"` is required because our /queue, /friends,
    // /storage, etc. routes return ETag headers (Express default).
    // Without this, the WebView2 cache returns a 304 with no body, and
    // `res.json()` throws "Unexpected end of JSON input" which
    // silently kills the UI update — symptom: queue items present in
    // DDB but inbox shows empty. (v0.6.11 incident, 2026-05-01.)
    cache: "no-store",
    ...opts,
    headers: { ...authHeaders(), ...(opts?.headers || {}) },
  });
  // When the vault changes, ask the Rust sync provider to refresh its
  // placeholders so Explorer sees the new/removed files.
  const method = (opts?.method || "GET").toUpperCase();
  if (
    res.ok &&
    IS_TAURI_EARLY &&
    method !== "GET" &&
    path.startsWith("/storage")
  ) {
    import("@tauri-apps/api/core")
      .then(({ invoke }) => invoke("refresh_drive"))
      .catch(() => {});
  }
  return res;
}

/** Perf: progress callbacks fire several times a second and each one
 *  re-rendered the whole App. Pass through at most every `ms` (and always
 *  at 100 %), only when the rounded percent actually changed. */
function throttlePct(fn: (pct: number) => void, ms = 250): (pct: number) => void {
  let last = 0; let lastPct = -1;
  return (pct: number) => {
    const r = Math.round(pct);
    const now = Date.now();
    if (r === lastPct) return;
    if (r < 100 && now - last < ms) return;
    last = now; lastPct = r;
    fn(pct);
  };
}

/** Stable no-op subscribe for useSyncExternalStore when a panel is closed. */
const noopSubscribe = () => () => {};

// ---- Offline-queue multipart part URLs ----
// /queue/send with `lazyPartUrls: true` returns only the first part URLs;
// the rest (and refreshed ones, for long uploads) come from
// POST /queue/send/:id/part-urls. Old servers return every URL up front and
// no partUrlExpiresInSec, in which case refresh is simply unavailable.
interface QueuePartRange { partNumber: number; start: number; end: number }
const NOT_FRIEND_MSG = "You can only send files to friends who've accepted your request.";

function queuePartPlan(queueId: string, recipientId: string, fileSize: number, data: any) {
  const given: { partNumber: number; url: string; start: number; end: number }[] = Array.isArray(data.partUrls) ? data.partUrls : [];
  const partSize = Number(data.partSize) || (given[0] ? given[0].end - given[0].start : 0);
  const partCount = Number(data.partCount) || given.length;
  const canRefresh = data.partUrlExpiresInSec != null;
  const ttlMs = (Number(data.partUrlExpiresInSec) || 3600) * 1000;
  const freshForMs = Math.max(ttlMs / 2, ttlMs - 600_000);
  const urls = new Map<number, { url: string; at: number }>();
  const t0 = Date.now();
  for (const p of given) urls.set(p.partNumber, { url: p.url, at: t0 });
  const parts: QueuePartRange[] = [];
  for (let n = 1; n <= partCount; n++) {
    const g = given.find(p => p.partNumber === n);
    if (g) { parts.push({ partNumber: n, start: g.start, end: g.end }); continue; }
    const start = (n - 1) * partSize;
    parts.push({ partNumber: n, start, end: Math.min(start + partSize, fileSize) });
  }
  let inflight: Promise<void> | null = null;
  const fetchRange = async (from: number) => {
    const to = Math.min(from + 199, partCount);
    const r = await api(`/queue/send/${queueId}/part-urls`, { method: "POST", body: JSON.stringify({ recipientId, from, to }) });
    const d = await r.json().catch(() => ({} as any));
    if (r.status === 409) { const e = new Error(d.error || "This upload is no longer in progress."); (e as any).stopUpload = true; throw e; }
    if (!r.ok) throw new Error(d.error || `Couldn't get upload links (HTTP ${r.status})`);
    const at = Date.now();
    for (const p of d.partUrls || []) urls.set(p.partNumber, { url: p.url, at });
  };
  /** URL for part n; fetched/refreshed on demand (force = after an S3 403). */
  const url = async (n: number, force = false): Promise<string> => {
    const have = urls.get(n);
    if (!force && have && Date.now() - have.at < freshForMs) return have.url;
    if (!canRefresh) {
      if (have) return have.url;
      throw new Error(`No upload link for part ${n}`);
    }
    if (inflight) { await inflight.catch(() => {}); const again = urls.get(n); if (!force && again && Date.now() - again.at < freshForMs) return again.url; }
    const p = fetchRange(n);
    inflight = p;
    try { await p; } finally { if (inflight === p) inflight = null; }
    const got = urls.get(n);
    if (!got) throw new Error(`No upload link for part ${n}`);
    return got.url;
  };
  return { parts, partSize, partCount, canRefresh, url };
}

/** Upload one part; on S3 403 (expired/bad signature) retry ONCE with a
 *  freshly signed URL when the server supports refresh. */
async function withPartUrlRetry<T>(plan: ReturnType<typeof queuePartPlan>, n: number, put: (url: string) => Promise<T>): Promise<T> {
  try {
    return await put(await plan.url(n));
  } catch (e: any) {
    if ((e as any)?.stopUpload || !plan.canRefresh || !/\b403\b/.test(String(e?.message || e))) throw e;
    return await put(await plan.url(n, true));
  }
}

// ---- Icons ----

const Icons = {
  send: <svg width="20" height="20" viewBox="0 0 24 24" fill="none"><path d="M12 19V5M12 5L5 12M12 5L19 12" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/></svg>,
  receive: <svg width="20" height="20" viewBox="0 0 24 24" fill="none"><path d="M12 5V19M12 19L5 12M12 19L19 12" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/></svg>,
  friends: <svg width="20" height="20" viewBox="0 0 24 24" fill="none"><path d="M17 21v-2a4 4 0 00-4-4H5a4 4 0 00-4 4v2" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/><circle cx="9" cy="7" r="4" stroke="currentColor" strokeWidth="1.5"/><path d="M23 21v-2a4 4 0 00-3-3.87M16 3.13a4 4 0 010 7.75" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/></svg>,
  vault: <svg width="20" height="20" viewBox="0 0 24 24" fill="none"><path d="M12 2L2 7l10 5 10-5-10-5z" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/><path d="M2 17l10 5 10-5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/><path d="M2 12l10 5 10-5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/></svg>,
  history: <svg width="20" height="20" viewBox="0 0 24 24" fill="none"><circle cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="1.5"/><path d="M12 6v6l4 2" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/></svg>,
  settings: <svg width="20" height="20" viewBox="0 0 24 24" fill="none"><circle cx="12" cy="12" r="3" stroke="currentColor" strokeWidth="1.5"/><path d="M19.4 15a1.65 1.65 0 00.33 1.82l.06.06a2 2 0 010 2.83 2 2 0 01-2.83 0l-.06-.06a1.65 1.65 0 00-1.82-.33 1.65 1.65 0 00-1 1.51V21a2 2 0 01-4 0v-.09A1.65 1.65 0 009 19.4a1.65 1.65 0 00-1.82.33l-.06.06a2 2 0 01-2.83-2.83l.06-.06A1.65 1.65 0 004.68 15a1.65 1.65 0 00-1.51-1H3a2 2 0 010-4h.09A1.65 1.65 0 004.6 9a1.65 1.65 0 00-.33-1.82l-.06-.06a2 2 0 012.83-2.83l.06.06A1.65 1.65 0 009 4.68a1.65 1.65 0 001-1.51V3a2 2 0 014 0v.09a1.65 1.65 0 001 1.51 1.65 1.65 0 001.82-.33l.06-.06a2 2 0 012.83 2.83l-.06.06A1.65 1.65 0 0019.4 9a1.65 1.65 0 001.51 1H21a2 2 0 010 4h-.09a1.65 1.65 0 00-1.51 1z" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/></svg>,
  inbox: <svg width="20" height="20" viewBox="0 0 24 24" fill="none"><path d="M22 12h-6l-2 3H10l-2-3H2" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/><path d="M5.45 5.11L2 12v6a2 2 0 002 2h16a2 2 0 002-2v-6l-3.45-6.89A2 2 0 0016.76 4H7.24a2 2 0 00-1.79 1.11z" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/></svg>,
  file: <svg width="18" height="18" viewBox="0 0 24 24" fill="none"><path d="M13 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V9z" stroke="currentColor" strokeWidth="1.5"/><path d="M13 2v7h7" stroke="currentColor" strokeWidth="1.5"/></svg>,
  check: <svg width="20" height="20" viewBox="0 0 24 24" fill="none"><path d="M20 6L9 17l-5-5" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/></svg>,
  x: <svg width="16" height="16" viewBox="0 0 24 24" fill="none"><path d="M18 6L6 18M6 6l12 12" stroke="currentColor" strokeWidth="2" strokeLinecap="round"/></svg>,
  search: <svg width="16" height="16" viewBox="0 0 24 24" fill="none"><circle cx="11" cy="11" r="8" stroke="currentColor" strokeWidth="1.5"/><path d="M21 21l-4.35-4.35" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/></svg>,
  phone: <svg width="18" height="18" viewBox="0 0 24 24" fill="none"><rect x="6" y="2" width="12" height="20" rx="2.5" stroke="currentColor" strokeWidth="1.5"/><path d="M11 18h2" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/></svg>,
  pin: <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M12 17v5"/><path d="M9 2h6l-1 7h4l-5 8h-2l-5-8h4z"/></svg>,
  trash: <svg width="16" height="16" viewBox="0 0 24 24" fill="none"><path d="M3 6h18M8 6V4a2 2 0 012-2h4a2 2 0 012 2v2m3 0v14a2 2 0 01-2 2H7a2 2 0 01-2-2V6h14z" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/></svg>,
  download: <svg width="16" height="16" viewBox="0 0 24 24" fill="none"><path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4M7 10l5 5 5-5M12 15V3" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/></svg>,
  back: <svg width="16" height="16" viewBox="0 0 16 16" fill="none"><path d="M10 12L6 8L10 4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/></svg>,
  rename: <svg width="16" height="16" viewBox="0 0 24 24" fill="none"><path d="M11 4H4a2 2 0 00-2 2v14a2 2 0 002 2h14a2 2 0 002-2v-7" stroke="currentColor" strokeWidth="1.5"/><path d="M18.5 2.5a2.121 2.121 0 013 3L12 15l-4 1 1-4 9.5-9.5z" stroke="currentColor" strokeWidth="1.5"/></svg>,
};

// =============================================
// =============================================
// INVITE A FRIEND — shown when Connections is empty
// =============================================

function InviteFriendCard({ username }: { username: string }) {
  const [copied, setCopied] = useState(false);
  const inviteMessage = `I want to send you files with VORP. It's free, no size limits. Grab it here and add me: https://projectvorp.com/add/${username}`;

  const doCopy = () => {
    if (IS_TAURI_EARLY) {
      (window as any).__TAURI_INTERNALS__?.invoke("write_clipboard", { text: inviteMessage });
    } else {
      navigator.clipboard?.writeText(inviteMessage);
    }
    setCopied(true);
    track("invite_copied");
    setTimeout(() => setCopied(false), 2000);
  };

  if (!username) return <div className="flat-empty">No connections yet. Search and add someone above!</div>;

  return (
    <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 12, padding: "26px 18px", textAlign: "center" }}>
      <div style={{ fontSize: 13, fontWeight: 600 }}>VORP works between friends. Invite yours.</div>
      <div style={{ fontSize: 12, color: "var(--text-dim)", maxWidth: 380, lineHeight: 1.5 }}>
        Send this to someone you swap files with. Once they sign up, add each other and you're set.
      </div>
      <div style={{ fontSize: 12, color: "var(--text-muted)", background: "var(--surface-2, rgba(255,255,255,0.05))", border: "1px solid var(--border, rgba(255,255,255,0.1))", borderRadius: 8, padding: "10px 14px", maxWidth: 400, lineHeight: 1.55, textAlign: "left" }}>
        {inviteMessage}
      </div>
      <button className="btn btn-primary" onClick={doCopy} style={{ padding: "8px 18px", fontSize: 12 }}>
        {copied ? "Copied!" : "Copy invite"}
      </button>
    </div>
  );
}


// =============================================
// APP
// =============================================

const IS_TAURI = IS_TAURI_EARLY;

/** Flash the app's taskbar entry so an unfocused VORP grabs attention.
 *  Tauri's UserAttentionType::Informational on Windows pulses the
 *  taskbar button's highlight until the user clicks it. No-op when the
 *  window already has focus (Tauri swallows it). */
async function flashTaskbar() {
  if (!IS_TAURI_EARLY) return;
  try {
    const { getCurrentWindow, UserAttentionType } = await import("@tauri-apps/api/window");
    await getCurrentWindow().requestUserAttention(UserAttentionType.Informational);
  } catch {}
}

/** Fire a native Windows notification via tauri-plugin-notification (falls
 *  back to browser Notification API on web). Also flashes the taskbar
 *  so a backgrounded VORP draws the eye even if Windows toast is muted.
 *  Logs verbosely so the user can verify in dev tools whether the call
 *  was made and whether permission was granted. */
function notify(title: string, body: string) {
  console.log("[notify]", title, "—", body);
  flashTaskbar();
  if (IS_TAURI_EARLY) {
    (async () => {
      try {
        const { sendNotification, isPermissionGranted, requestPermission } =
          await import("@tauri-apps/plugin-notification");
        let granted = await isPermissionGranted();
        console.log("[notify] tauri permission granted:", granted);
        if (!granted) {
          const result = await requestPermission();
          granted = result === "granted";
          console.log("[notify] tauri permission requested → ", result);
        }
        if (granted) {
          sendNotification({ title, body });
          console.log("[notify] tauri sendNotification fired");
        } else {
          console.warn("[notify] tauri permission NOT granted — toast suppressed by OS");
        }
      } catch (e) {
        console.error("[notify] tauri send threw:", e);
      }
    })();
    return;
  }
  if (typeof Notification === "undefined") {
    console.warn("[notify] Notification API unavailable in this context");
    return;
  }
  const fire = () => new Notification(title, { body, icon: "/favicon.png" });
  if (Notification.permission === "granted") { fire(); }
  else if (Notification.permission !== "denied") { Notification.requestPermission().then(p => { if (p === "granted") fire(); }); }
}

function dismissBoot() {
  const el = document.getElementById("vorp-boot");
  if (!el) return;
  el.style.opacity = "0";
  setTimeout(() => el.remove(), 600);
}

function App() {
  const [animationsDisabled] = useState(() => IS_TAURI || localStorage.getItem("vorp_disable_animations") === "true");
  const [introDone, setIntroDone] = useState(animationsDisabled);
  const [autoSaveToVault, setAutoSaveToVault] = useState(() => localStorage.getItem("vorp_auto_save_vault") !== "false");

  // Manual update check (Settings → Software → Check for updates).
  // Tauri's auto-updater polls on launch, but the app hides-to-tray on
  // close, so "relaunch" doesn't always fire a fresh check. This button
  // lets users manually trigger a check + install + relaunch.
  const [updateStatus, setUpdateStatus] = useState<
    "idle" | "checking" | "up-to-date" | "available" | "downloading" | "ready" | "error"
  >("idle");
  const [updateVersion, setUpdateVersion] = useState<string>("");
  const [updateError, setUpdateError] = useState<string>("");
  const runUpdateCheck = async () => {
    if (!IS_TAURI) return;
    setUpdateStatus("checking");
    setUpdateError("");
    try {
      const { check } = await import("@tauri-apps/plugin-updater");
      // check() has NO built-in timeout. If the release feed
      // (raw.githubusercontent / jsdelivr) stalls — slow network, or a
      // WebView2-cached empty 304 body — the promise never resolves, so
      // updateStatus is pinned on "checking": the button stays disabled
      // ("not clickable") and the pending fetch on a memory-starved webview
      // makes the whole window feel frozen. Bound the wait so a bad feed
      // fails cleanly and the button re-enables instead of wedging.
      const update = await Promise.race([
        check(),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error("Update check timed out — check your connection and try again")), 20000),
        ),
      ]);
      if (!update) {
        setUpdateStatus("up-to-date");
        setTimeout(() => setUpdateStatus("idle"), 2500);
        return;
      }
      setUpdateVersion(update.version);
      setUpdateStatus("downloading");
      await update.downloadAndInstall();
      setUpdateStatus("ready");
      const { relaunch } = await import("@tauri-apps/plugin-process");
      await relaunch();
    } catch (err: any) {
      setUpdateStatus("error");
      setUpdateError(err?.message || String(err));
      // Reset to idle so the button re-enables and the subtext returns to
      // its prompt, instead of leaving the row stuck on the error state.
      setTimeout(() => setUpdateStatus("idle"), 4000);
    }
  };

  // Single-launch silent update. At startup — before the user has begun
  // any work — check for a newer version and, if one exists, download +
  // install + relaunch in one shot (the same proven flow as the manual
  // "Check for updates" button). The old pre-v0.8.15 "yank" happened when a
  // single-act install fired MID-session; this only ever runs on a cold
  // start (the app is tray-resident, so this effect doesn't re-run on a
  // tray restore), so there's nothing to yank out from under the user.
  useEffect(() => {
    if (!IS_TAURI) return;
    let cancelled = false;
    (async () => {
      try {
        const { check } = await import("@tauri-apps/plugin-updater");
        // Bound the launch check the same way the manual one is: a stalled
        // release feed must not leave an unresolved promise (and its pending
        // fetch) hanging around on every cold start — that's part of what
        // makes launch feel slow under memory pressure.
        const update = await Promise.race([
          check(),
          new Promise<never>((_, reject) => setTimeout(() => reject(new Error("launch update check timed out")), 20000)),
        ]);
        if (cancelled || !update) return;
        console.log(`[updater] v${update.version} available — installing on launch…`);
        await update.downloadAndInstall();
        if (cancelled) return;
        // Clear any stale marker left by the previous split-phase flow.
        localStorage.removeItem("vorp_pending_update_version");
        const { relaunch } = await import("@tauri-apps/plugin-process");
        await relaunch();
      } catch (e) {
        console.warn("[updater] launch update failed:", e);
      }
    })();
    return () => { cancelled = true; };
  }, []);

  // Background auto-update.
  //
  // The launch check above covers cold starts. VORP lives in the tray, so a
  // machine can run for days without one. This loop:
  //   - checks every hour, and downloads a new version in the background
  //     as soon as it's found (no install yet);
  //   - installs it when that won't interrupt anyone: the window is hidden,
  //     or nobody has touched the app for 10 minutes — and never while a
  //     transfer or a shared terminal session is running;
  //   - shows a small "Restart to update" pill so people can do it now;
  //   - honours a server-set minimum version (GET /app-version): an older
  //     app installs as soon as no transfer/session is running.
  const [updateReady, setUpdateReady] = useState<string>("");
  const [updateRequired, setUpdateRequired] = useState(false);
  const readyUpdateRef = useRef<any>(null);
  const updateRequiredRef = useRef(false);
  const lastInputAtRef = useRef(Date.now());
  const applyingUpdateRef = useRef(false);

  useEffect(() => {
    const note = () => { lastInputAtRef.current = Date.now(); };
    const evs = ["mousemove", "mousedown", "keydown", "wheel", "touchstart"];
    evs.forEach(e => window.addEventListener(e, note, { passive: true }));
    return () => evs.forEach(e => window.removeEventListener(e, note));
  }, []);

  const applyReadyUpdate = useCallback(async () => {
    const u = readyUpdateRef.current;
    if (!u || applyingUpdateRef.current) return;
    applyingUpdateRef.current = true;
    try {
      console.log(`[updater] installing v${u.version}…`);
      await u.install();
      localStorage.removeItem("vorp_pending_update_version");
      const { relaunch } = await import("@tauri-apps/plugin-process");
      await relaunch();
    } catch (e) {
      console.warn("[updater] install failed:", e);
      // Start over next tick with a fresh download.
      readyUpdateRef.current = null;
      setUpdateReady("");
    } finally {
      applyingUpdateRef.current = false;
    }
  }, []);

  useEffect(() => {
    if (!IS_TAURI) return;
    let cancelled = false;
    let busy = false;
    const IDLE_MS = 10 * 60 * 1000;
    const older = (a: string, b: string) => {
      const pa = a.split(".").map(n => parseInt(n, 10) || 0);
      const pb = b.split(".").map(n => parseInt(n, 10) || 0);
      for (let i = 0; i < 3; i++) { if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) < (pb[i] || 0); }
      return false;
    };
    const busyNow = async () => {
      if (anyRealTransferActive()) return true;
      try { const { getTerm } = await import("./terminalSession"); if (getTerm()) return true; } catch {}
      return false;
    };
    const maybeApply = async () => {
      if (cancelled || !readyUpdateRef.current) return;
      if (await busyNow()) return;
      if (updateRequiredRef.current) { await applyReadyUpdate(); return; }
      let hidden = false;
      try {
        const { getCurrentWindow } = await import("@tauri-apps/api/window");
        hidden = !(await getCurrentWindow().isVisible().catch(() => true));
      } catch {}
      const idle = Date.now() - lastInputAtRef.current > IDLE_MS && !document.hasFocus();
      if (hidden || idle) await applyReadyUpdate();
    };
    const tick = async () => {
      if (cancelled || busy) return;
      busy = true;
      try {
        try {
          const r = await fetch(`${API_URL}/app-version`, { cache: "no-store", signal: AbortSignal.timeout(10000) });
          if (r.ok) {
            const j = await r.json();
            const { getVersion } = await import("@tauri-apps/api/app");
            const cur = await getVersion();
            const req = typeof j?.minVersion === "string" && older(cur, j.minVersion);
            updateRequiredRef.current = req;
            setUpdateRequired(req);
          }
        } catch { /* offline: keep the last answer */ }
        if (!readyUpdateRef.current) {
          const { check } = await import("@tauri-apps/plugin-updater");
          const update = await Promise.race([
            check(),
            new Promise<never>((_, reject) => setTimeout(() => reject(new Error("update check timed out")), 20000)),
          ]);
          if (cancelled || !update) return;
          console.log(`[updater] v${update.version} found — downloading in the background…`);
          await update.download();
          if (cancelled) return;
          readyUpdateRef.current = update;
          setUpdateReady(update.version);
        }
        await maybeApply();
      } catch (e) {
        console.warn("[updater] background check failed:", e);
      } finally {
        busy = false;
      }
    };
    // The launch check handles the first minutes; start the loop after that.
    const first = setTimeout(tick, 3 * 60 * 1000);
    const hourly = setInterval(tick, 60 * 60 * 1000);
    const applyLoop = setInterval(() => { maybeApply().catch(() => {}); }, 60 * 1000);
    (window as any).__vorpUpdateTick = tick; // used by the server's force-update-check nudge
    return () => {
      cancelled = true;
      clearTimeout(first); clearInterval(hourly); clearInterval(applyLoop);
      delete (window as any).__vorpUpdateTick;
    };
  }, [applyReadyUpdate]);

  // Open-on-startup default: VORP enrols itself in the user's Run
  // registry once on first launch so file delivery + tray notifications
  // work without remembering to launch it. We DO NOT re-enable on later
  // launches — if the user disables VORP via Windows Settings → Apps →
  // Startup, that choice persists. The in-app toggle was removed in
  // v0.6.15; off-by-VORP is now a one-way trip via the OS UI.
  useEffect(() => {
    if (!IS_TAURI) return;
    // v0.6.38: bumped flag from "vorp_startup_seeded" → "_v2" so existing
    // installs re-seed once and pick up the --autostart Run-registry
    // command. Without this they'd keep their old plain-exe command and
    // wouldn't get the "start in tray" behavior at system login.
    if (localStorage.getItem("vorp_startup_seeded_v2") === "1") return;
    import("@tauri-apps/api/core").then(({ invoke }) => {
      invoke("set_run_on_startup", { enable: true })
        .then(() => {
          localStorage.setItem("vorp_startup_seeded_v2", "1");
          // Drop the old flag so we don't keep both forever.
          localStorage.removeItem("vorp_startup_seeded");
        })
        .catch(() => {});
    });
  }, []);
  const [quickSendIds, setQuickSendIds] = useState<string[]>(() => {
    try { return JSON.parse(localStorage.getItem("vorp_quick_send") || "[]"); } catch { return []; }
  });

  useEffect(() => {
    document.documentElement.setAttribute("data-theme", "dark");
    try { localStorage.removeItem("vorp_theme"); } catch {}
  }, []);

  // Auth / User
  const [user, setUser] = useState<UserInfo | null>(null);
  const [authChecked, setAuthChecked] = useState(false);

  // First-run onboarding — shown once after signup / first launch, then dismissed
  const [showOnboarding, setShowOnboarding] = useState<boolean>(() => {
    try { return !localStorage.getItem("vorp_onboarded"); } catch { return false; }
  });
  const dismissOnboarding = () => {
    try { localStorage.setItem("vorp_onboarded", "1"); } catch {}
    setShowOnboarding(false);
  };
  const [splashDone, setSplashDone] = useState(!IS_TAURI_EARLY);
  const [splashFading, setSplashFading] = useState(false);
  // True once the initial data preload (friends/queue/storage/history/
  // groups) has completed for the current user. Splash stays up until
  // this flips so the main UI shows fully populated, not skeleton.
  const [dataLoaded, setDataLoaded] = useState(false);
  // Splash holds for a minimum visual duration AND until auth check
  // completes — otherwise a slow /auth/me lets the splash dismiss and
  // briefly exposes the sign-in screen before setUser swaps the tree.
  const [splashMinReached, setSplashMinReached] = useState(!IS_TAURI_EARLY);
  const [view, setView] = useState<View>("home");
  const [workspacesOpen, setWorkspacesOpen] = useState(false);
  const sessionGreetedRef = useRef(false);

  // Landing auth modal
  const [authMode, setAuthMode] = useState<AuthMode>(null);
  const [authEmail, setAuthEmail] = useState("");
  const [authUsername, setAuthUsername] = useState("");
  const [authPassword, setAuthPassword] = useState("");
  const [authError, setAuthError] = useState("");
  const [authLoading, setAuthLoading] = useState(false);
  // OTP flow — null means we're in the regular password sign-in /
  // registration form. "login" sends a code and verifies to issue a
  // JWT; "reset" sends a code and verifies + sets a new password.
  const [authOtpMode, setAuthOtpMode] = useState<null | "login" | "reset">(null);
  const [otpCodeSent, setOtpCodeSent] = useState(false);
  const [authOtp, setAuthOtp] = useState("");
  // Registration is now a 2-step OTP flow: request a code, then submit
  // it alongside the username + password. registerStep tracks which
  // half of the form we're on. registerToken is the server-issued
  // signed envelope that /auth/register checks against the code the
  // user types in.
  const [registerStep, setRegisterStep] = useState<"request" | "verify">("request");
  const [registerToken, setRegisterToken] = useState("");
  // TOTP 2FA login challenge — set when /auth/login returns
  // requires2fa:true. While set, the auth form swaps to an
  // authenticator-code prompt; clearing it returns to the password form.
  const [twoFactorPending, setTwoFactorPending] = useState<{ pendingToken: string } | null>(null);
  const [twoFactorCode, setTwoFactorCode] = useState("");
  const [useBackupCode, setUseBackupCode] = useState(false);
  // Passkey enrollment offer shown after a successful password sign-in
  // (or first registration). User can dismiss; "Not now" sets a
  // localStorage flag so they don't get nagged every login.
  const [passkeyOffer, setPasskeyOffer] = useState(false);
  const [passkeyMsg, setPasskeyMsg] = useState("");

  // Download dropdown
  const [showDownload, setShowDownload] = useState(false);
  const downloadRef = useRef<HTMLDivElement>(null);

  // Waitlist
  // waitlist state removed

  // Send
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  // Disk path of the selected file when we have one (native drag-drop /
  // right-click). Browser-picker File objects have no path, so this stays
  // null for those — the outbox simply isn't used for them (graceful: the
  // existing S3 queue path handles offline recipients instead).
  const [selectedFilePath, setSelectedFilePath] = useState<string | null>(null);
  const [sendFileName, setSendFileName] = useState("");
  const [sendNote, setSendNote] = useState("");
  const [sendFriendSearch, setSendFriendSearch] = useState("");
  const [selectedContact, setSelectedContact] = useState<FriendEntry | null>(null);
  // Mirror for the drag-drop listener, which is registered once and would
  // otherwise capture a stale selectedContact — it needs the live value to
  // decide "drop on this friend = send straight to them".
  const selectedContactRef = useRef<FriendEntry | null>(null);
  useEffect(() => { selectedContactRef.current = selectedContact; }, [selectedContact]);
  // "My Phone" pseudo-destination selected in the sidebar — shows a phone
  // detail panel in the right pane (Send to Phone is coming soon).
  const [phoneSelected, setPhoneSelected] = useState(false);
  const [contactDragOver, setContactDragOver] = useState(false);
  // Drag-to-send picker: when a file is dragged into the VORP window,
  // a bottom-right panel pops up showing recent contacts. Drop the
  // file on any contact and it sends. The captured native path lives
  // in the ref so handlers can read it after the drop event fires.
  const [dragDropPickerOpen, setDragDropPickerOpen] = useState(false);
  const [dragDropPendingPath, setDragDropPendingPath] = useState<string | null>(null);
  const dragDropLeaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Hover-to-open during file drag: when a file is dragged over a
  // sidebar contact for ~500ms, open that contact in the right panel
  // so the user can drop it there. One ref so we can cancel cleanly
  // when the cursor moves to a different row or leaves entirely.
  const contactDragHoverRef = useRef<{ friendId: string; timer: ReturnType<typeof setTimeout> } | null>(null);
  const cancelContactDragHover = useCallback(() => {
    if (contactDragHoverRef.current) {
      clearTimeout(contactDragHoverRef.current.timer);
      contactDragHoverRef.current = null;
    }
  }, []);
  const armContactDragHover = useCallback((f: FriendEntry) => {
    if (contactDragHoverRef.current?.friendId === f.friendId) return;
    cancelContactDragHover();
    // v0.8.1: drag-enter is a high-confidence signal the user is
    // about to drop a file on this friend. Warm the WebRTC channel
    // NOW so the eventual send hits the warm-p2p fast path with no
    // negotiation wait. Idempotent — if already warm this is a
    // no-op. See predictiveMemoryResidency().
    primeFriendChannelRef.current?.(f.friendId);
    const timer = setTimeout(() => {
      setSelectedContact(f);
      setView("home");
      contactDragHoverRef.current = null;
    }, 500);
    contactDragHoverRef.current = { friendId: f.friendId, timer };
  }, [cancelContactDragHover]);

  // ─── Predictive memory residency (v0.8.1) ────────────────────────
  //
  // Warm WebRTC channels to likely-imminent recipients BEFORE the user
  // clicks send. By the time they click, the warm-p2p path is open
  // and bytes start streaming immediately instead of paying the 1-3s
  // cold-p2p negotiation.
  //
  // Three signal sources, in increasing confidence:
  //   - window focus / boot      → top-N recent friends (opportunistic)
  //   - hover dwell on contact   → that contact (medium)
  //   - drag-enter on contact    → that contact (high — about to drop)
  //
  // Channel-warm is idempotent; if already open the call is a no-op.
  // Cost of a wrong prime is one WebRTC negotiation (~1 s of CPU + a
  // few KB of signalling). Cost of a missed prime is the user waiting
  // for cold-p2p at send-time. Asymmetric — bias toward priming.

  const primeFriendChannelRef = useRef<((friendId: string) => void) | null>(null);
  const hoverPrimeTimerRef = useRef<{ friendId: string; timer: ReturnType<typeof setTimeout> } | null>(null);

  const primeFriendChannel = useCallback((friendId: string) => {
    if (!friendId) return;
    if (!user || !flowWsRef.current) return;
    const existing = persistentPeersRef.current.get(friendId);
    if (existing && (existing.state === "open" || existing.state === "establishing")) return;
    // Only prime ACCEPTED friends with known online presence — otherwise
    // we'd burn TURN egress establishing channels to inactive accounts.
    const friend = friendsRef.current.find(f => f.friendId === friendId && f.status === "accepted");
    if (!friend) return;
    if (!onlineFriendIdsRef.current.has(friendId)) return;
    establishPersistentPeer(friendId).catch(e => console.warn("[residency] prime failed:", e));
  }, [user]);

  // Keep the ref pointing at the latest closure so armContactDragHover
  // (defined earlier) can call into it without a circular dep.
  useEffect(() => { primeFriendChannelRef.current = primeFriendChannel; }, [primeFriendChannel]);

  const armHoverPrime = useCallback((friendId: string) => {
    if (hoverPrimeTimerRef.current?.friendId === friendId) return;
    if (hoverPrimeTimerRef.current) clearTimeout(hoverPrimeTimerRef.current.timer);
    const timer = setTimeout(() => {
      hoverPrimeTimerRef.current = null;
      primeFriendChannel(friendId);
    }, 600);
    hoverPrimeTimerRef.current = { friendId, timer };
  }, [primeFriendChannel]);

  const cancelHoverPrime = useCallback(() => {
    if (hoverPrimeTimerRef.current) {
      clearTimeout(hoverPrimeTimerRef.current.timer);
      hoverPrimeTimerRef.current = null;
    }
  }, []);

  // v0.8.6: try to load the ONNX intent predictor at boot. Silent
  // no-op if there's no model file at <config>/vorp/models/. Users
  // who train one via tools/models/training/train_intent.py and drop
  // the .onnx in that folder get learned-model inference; everyone
  // else falls back to the heuristic. Single-shot at boot — call
  // onnx_predictor_unload + this again to hot-reload after retraining.
  //
  // Inference also needs the sidecar (intent_predictor.meta.json): the
  // model takes a LEARNED per-friend recipient embedding as one of its
  // three inputs, and the sidecar is where the trainer exports that
  // table. Model without sidecar (or a sidecar with the wrong schema /
  // embedding kind) → ONNX path stays off, classifier chain unaffected.
  useEffect(() => {
    if (!IS_TAURI) return;
    (async () => {
      try {
        const { invoke } = await import("@tauri-apps/api/core");
        const loaded = await invoke<boolean>("onnx_predictor_load");
        onnxLoadedRef.current = !!loaded;
        if (!loaded) return;
        const rawMeta = await invoke<string | null>("onnx_predictor_meta");
        onnxMetaRef.current = rawMeta ? parseOnnxSidecar(rawMeta) : null;
        if (onnxMetaRef.current) {
          console.log(`[predictor] ONNX model + sidecar loaded — inference path active (${Object.keys(onnxMetaRef.current.recipients).length} recipient embeddings)`);
        } else {
          console.log("[predictor] ONNX model loaded but sidecar missing/invalid — classifier chain stays in charge");
        }
      } catch (e) {
        // Load failed (corrupt file, wrong dims, etc.). Heuristic
        // stays in charge; not user-visible.
        console.log("[predictor] ONNX load failed, using heuristic:", e);
      }
    })();
  }, []);

  // Boot + window-focus opportunistic prime: top-3 friends by recent
  // send frequency. Limits how many TURN channels we open at once.
  useEffect(() => {
    if (!user || !IS_TAURI) return;
    const TOP_N = 3;
    const primeTopN = () => {
      const recentSent: Record<string, number> = {};
      const ONE_WEEK_MS = 7 * 24 * 60 * 60 * 1000;
      const now = Date.now();
      for (const t of transfersRef.current) {
        const ts = new Date(t.createdAt).getTime();
        if (now - ts > ONE_WEEK_MS) continue;
        if ((t as any).direction !== "sent") continue;
        const rid = (t as any).receiverId;
        if (rid) recentSent[rid] = (recentSent[rid] || 0) + 1;
      }
      const ranked = Object.entries(recentSent).sort((a, b) => b[1] - a[1]).slice(0, TOP_N);
      for (const [friendId] of ranked) {
        primeFriendChannel(friendId);
      }
    };
    // Initial prime: after a short delay so presence has settled.
    const t = setTimeout(primeTopN, 4000);
    const onFocus = () => primeTopN();
    window.addEventListener("focus", onFocus);
    return () => {
      clearTimeout(t);
      window.removeEventListener("focus", onFocus);
    };
  }, [user?.userId, primeFriendChannel]);
  // Drop ends the hover regardless of timer state.
  useEffect(() => {
    const handler = () => cancelContactDragHover();
    window.addEventListener("drop", handler);
    window.addEventListener("dragend", handler);
    return () => {
      window.removeEventListener("drop", handler);
      window.removeEventListener("dragend", handler);
    };
  }, [cancelContactDragHover]);

  // Diagnostic listener for the tray catcher's installation so we can
  // see in DevTools where it actually got planted. The drop event
  // itself is now handled by the floating QuickDrop window — main
  // app stays out of the picker so it doesn't double-up.
  useEffect(() => {
    if (!IS_TAURI_EARLY) return;
    let unlisten: (() => void) | undefined;
    (async () => {
      try {
        const { listen } = await import("@tauri-apps/api/event");
        unlisten = await listen<{ left: number; top: number; right: number; bottom: number }>("tray-drop:installed", (event) => {
          console.log("[tray-drop] catcher installed at", event.payload);
        });
      } catch (e) {
        console.error("[tray-drop] install listener failed:", e);
      }
    })();
    return () => { unlisten?.(); };
  }, []);

  const [sendDragOver, setSendDragOver] = useState(false);
  const [sendStatus, setSendStatus] = useState<"idle" | "uploading" | "done" | "error">("idle");
  const [sendError, setSendError] = useState("");
  const [sendProgress, setSendProgress] = useState(0);
  const [ringProgress, setRingProgress] = useState(0);        // target dotted-ring fill 0-100 (from actual bytes)
  const ringContainerRef = useRef<HTMLDivElement>(null);
  const [ringActive, setRingActive] = useState(false);         // show the filling-in animation
  const [litDots, setLitDots] = useState(0);                   // dots currently shown lit (animates toward target)
  const [ringFinishing, setRingFinishing] = useState(false);   // post-completion blink-twice-then-fade
  const ringActivePrevRef = useRef(false);
  // Which friend the currently-active send is FOR. Without this, the
  // global ringActive + friendMsg state bleeds into every contact's
  // detail view — you'd open someone else's profile mid-send and see
  // a stale "100%" + lit ring around their avatar. Set when a send
  // starts, cleared on completion. Rendering gates on this matching
  // selectedContact?.friendId.
  const [activeSendFriendId, setActiveSendFriendId] = useState<string | null>(null);

  // Animation loop — advances litDots toward the target at max 1 dot per 30ms.
  // This makes the cascade visible even when progress updates arrive in chunks.
  useEffect(() => {
    if (!ringActive) {
      // Don't snap to 0 here — `ringFinishing` controls the fade
      // (see effect below). Just hold whatever litDots was.
      return;
    }
    const DOTS = 36;
    const target = Math.round((ringProgress / 100) * DOTS);
    if (litDots >= target) return;
    const t = setTimeout(() => setLitDots(n => Math.min(target, n + 1)), 30);
    return () => clearTimeout(t);
  }, [ringProgress, ringActive, litDots]);

  // Detect ringActive transition true -> false. If we'd been animating
  // (had any lit dots), fire the blink-twice-and-fade. Otherwise clear
  // immediately.
  useEffect(() => {
    const wasActive = ringActivePrevRef.current;
    ringActivePrevRef.current = ringActive;
    if (wasActive && !ringActive) {
      if (litDots > 0) {
        setRingFinishing(true);
        const t = setTimeout(() => {
          setRingFinishing(false);
          setLitDots(0);
        }, 1200);
        return () => clearTimeout(t);
      } else {
        setLitDots(0);
      }
    }
  }, [ringActive]);

  // Make the contact's eyes follow the leading lit dot during a
  // transfer. We compute the dot's screen-space position from the ring
  // container's bounding rect and feed it to BeamFace via the module-
  // level external-target hook. When the transfer ends, we clear the
  // override so eyes go back to following the cursor.
  useEffect(() => {
    if (!ringActive || litDots <= 0) {
      setBeamExternalTarget(null);
      return;
    }
    const ring = ringContainerRef.current;
    if (!ring) return;
    const r = ring.getBoundingClientRect();
    if (!r.width) return;
    const DOT_COUNT = 36;
    const RADIUS_RATIO = 88 / 90; // svg ring radius / svg half-width
    const i = Math.max(0, litDots - 1);
    const angleDeg = 90 + (i * 360 / DOT_COUNT);
    const angleRad = angleDeg * Math.PI / 180;
    const cx = r.left + r.width / 2;
    const cy = r.top + r.height / 2;
    const x = cx + (r.width / 2) * RADIUS_RATIO * Math.cos(angleRad);
    const y = cy + (r.height / 2) * RADIUS_RATIO * Math.sin(angleRad);
    setBeamExternalTarget({ x, y });
    return () => setBeamExternalTarget(null);
  }, [ringActive, litDots]);

  // Receive
  const [receiveCode, setReceiveCode] = useState("");
  const [receiveStatus, setReceiveStatus] = useState<"idle" | "downloading" | "done" | "error">("idle");
  const [receiveError, setReceiveError] = useState("");

  // Friends
  const [friends, setFriends] = useState<FriendEntry[]>([]);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchResults, setSearchResults] = useState<SearchResult[]>([]);
  const [friendMsg, setFriendMsg] = useState("");
  const [p2pToast, setP2pToast] = useState(false);
  const [toastMsg, setToastMsg] = useState<string | null>(null);
  const [toastAction, setToastAction] = useState<(() => void | Promise<void>) | null>(null);
  const toastTimerRef = useRef<number | undefined>(undefined);
  const dismissToast = useCallback(() => {
    setToastMsg(null);
    setToastAction(null);
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
  }, []);
  const showToast = useCallback((msg: string, ms = 3000) => {
    setToastMsg(msg);
    setToastAction(null);
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => {
      setToastMsg(null);
      setToastAction(null);
    }, ms);
  }, []);
  // Interactive toast with tick/cross — stays until user responds or 15s.
  const askToast = useCallback((msg: string, onConfirm: () => void | Promise<void>) => {
    setToastMsg(msg);
    setToastAction(() => onConfirm);
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => {
      setToastMsg(null);
      setToastAction(null);
    }, 15000);
  }, []);
  const [quickSendPulse, setQuickSendPulse] = useState(false);
  const [firstRunStep, setFirstRunStep] = useState<number>(() =>
    localStorage.getItem("vorp_first_run_done") ? -1 : 0
  );

  // Inbox
  const [queueItems, setQueueItems] = useState<QueueItem[]>([]);

  // Vault
  const [storageFiles, setStorageFiles] = useState<StorageFile[]>([]);
  const [storageTotalUsed, setStorageTotalUsed] = useState(0);
  const [storageLimit, setStorageLimit] = useState(0);
  const [vaultSearch, setVaultSearch] = useState("");
  const [vaultFilter, setVaultFilter] = useState<"all" | "image" | "video" | "audio" | "document" | "other">("all");
  const [vaultSort, setVaultSort] = useState<"newest" | "oldest" | "largest" | "smallest" | "name">("newest");
  const [vaultViewMode, setVaultViewMode] = useState<"grid" | "list">("grid");
  const [vaultSelected, setVaultSelected] = useState<Set<string>>(new Set());
  const [vaultMenuOpen, setVaultMenuOpen] = useState<string | null>(null);
  const [vaultMenuPos, setVaultMenuPos] = useState<{ x: number; y: number; flip: boolean }>({ x: 0, y: 0, flip: false });
  const [vaultDragging, setVaultDragging] = useState<string[]>([]);
  const [vaultDropTarget, setVaultDropTarget] = useState<string | null>(null);
  const [vaultSelectMode, setVaultSelectMode] = useState(false);
  const [vaultContextMenu, setVaultContextMenu] = useState<{ x: number; y: number } | null>(null);
  const [marqueeRect, setMarqueeRect] = useState<{ x: number; y: number; w: number; h: number } | null>(null);
  const lastSelectedIdx = useRef<number>(-1);
  const vaultGridRef = useRef<HTMLDivElement>(null);
  const vaultInteraction = useRef<{
    mode: "none" | "marquee" | "drag";
    startX: number; startY: number;
    pointerId: number;
    ghostEl: HTMLDivElement | null;
    dropTarget: string | null;
    autoOpenTimer: number | null;
    dragItems: string[];
    moved: boolean;
    longPressTimer: number | null;
  }>({ mode: "none", startX: 0, startY: 0, pointerId: -1, ghostEl: null, dropTarget: null, autoOpenTimer: null, dragItems: [], moved: false, longPressTimer: null });
  const [renamingFile, setRenamingFile] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [currentFolder, setCurrentFolder] = useState("");
  const [folderPath, setFolderPath] = useState<{ id: string; name: string }[]>([]);
  const [creatingFolder, setCreatingFolder] = useState(false);
  const [newFolderName, setNewFolderName] = useState("");

  // Mobile menu
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  // Network online/offline — show a subtle banner when no connection
  const [isOnline, setIsOnline] = useState(() => (typeof navigator !== "undefined" ? navigator.onLine : true));

  // App version for the sidebar subscript, fetched from tauri.conf.json at runtime.
  const [appVersion, setAppVersion] = useState<string>("");
  useEffect(() => {
    if (!IS_TAURI) return;
    import("@tauri-apps/api/app").then(({ getVersion }) => {
      getVersion().then(v => setAppVersion(v)).catch(() => {});
    }).catch(() => {});
  }, []);

  // Changelog state — populated lazily when the user opens
  // "What's new" in Settings. We hit the GitHub releases API directly
  // since vorp-releases is public; cache for the lifetime of the
  // session so the modal opens instantly on the second view.
  type ReleaseEntry = { tag: string; name: string; body: string; publishedAt: string; url: string };
  const [changelog, setChangelog] = useState<ReleaseEntry[] | null>(null);
  const [changelogLoading, setChangelogLoading] = useState(false);
  const [changelogError, setChangelogError] = useState<string>("");
  const [changelogOpen, setChangelogOpen] = useState(false);
  // Transfer diagnostics log — subscribes to the external transferLog
  // store so it updates live as transfers progress/fail.
  // Perf: only subscribe while the panel is open — otherwise every
  // transfer stage update re-rendered the whole app.
  const [transferLogOpen, setTransferLogOpen] = useState(false);
  const transferLog = useSyncExternalStore(transferLogOpen ? subscribeTransferLog : noopSubscribe, getTransferLog);
  const [transferLogCopied, setTransferLogCopied] = useState(false);
  const [predictorExportCopied, setPredictorExportCopied] = useState(false);
  const [predictorMetricsOpen, setPredictorMetricsOpen] = useState(false);
  // Re-render the metrics panel whenever the predictor log changes so the
  // readout stays live while dogfooding. predictorSummary() reads module
  // state; subscribing forces recompute on every append.
  // Only while the metrics panel is open (see transferLog above).
  const predictorEvents = useSyncExternalStore(predictorMetricsOpen ? subscribePredictorLog : noopSubscribe, getPredictorLog);
  const fetchChangelog = useCallback(async () => {
    if (changelog) return; // already loaded this session
    setChangelogLoading(true);
    setChangelogError("");
    try {
      // Up to 30 releases is plenty for the user-visible changelog —
      // older versions get rolled into a "see GitHub" link instead.
      const res = await fetch("https://api.github.com/repos/Project-VORP/vorp-releases/releases?per_page=30", { cache: "no-store" });
      if (!res.ok) throw new Error(`GitHub API ${res.status}`);
      const data = await res.json();
      const parsed: ReleaseEntry[] = Array.isArray(data) ? data.map((r: any) => ({
        tag: String(r.tag_name || ""),
        name: String(r.name || r.tag_name || ""),
        body: String(r.body || ""),
        publishedAt: String(r.published_at || ""),
        url: String(r.html_url || ""),
      })) : [];
      setChangelog(parsed);
    } catch (e: any) {
      setChangelogError(e?.message || String(e));
    } finally {
      setChangelogLoading(false);
    }
  }, [changelog]);

  // Post-update changelog popup — when the binary version we just
  // booted into is different from the version we saw last launch,
  // surface the new release's notes once so the user knows what
  // changed. localStorage flag means each version's notes are shown
  // exactly once across the upgrade window.
  const [postUpdateNotes, setPostUpdateNotes] = useState<{ version: string; body: string } | null>(null);
  useEffect(() => {
    if (!IS_TAURI || !appVersion) return;
    let cancelled = false;
    const last = (() => { try { return localStorage.getItem("vorp_last_seen_version") || ""; } catch { return ""; } })();
    // Returning user? They've completed onboarding at least once. Used
    // to decide what "no stored version" means below.
    const onboarded = (() => { try { return localStorage.getItem("vorp_onboarded") === "1"; } catch { return false; } })();
    // Persist the new version up front so a fetch failure doesn't make
    // us keep re-trying on every relaunch. Worst case: user misses one
    // notes popup and can still hit "What's new" in Settings.
    try { localStorage.setItem("vorp_last_seen_version", appVersion); } catch {}
    // Already showed this version's notes — done.
    if (last === appVersion) return;
    // No stored version means one of two things:
    //   - fresh install → the onboarding modal covers them, skip notes
    //   - upgraded from a pre-v0.6.37 build that never tracked the
    //     version (e.g. 6.36 → 6.40) → they ARE a returning user and
    //     SHOULD see what changed. The `onboarded` flag distinguishes
    //     the two. This was the bug behind "I updated and got no popup."
    if (!last && !onboarded) return;
    (async () => {
      try {
        const res = await fetch(`https://api.github.com/repos/Project-VORP/vorp-releases/releases/tags/v${appVersion}`, { cache: "no-store" });
        if (!res.ok) return;
        const data = await res.json();
        const body = String(data?.body || "").trim();
        if (!cancelled && body) setPostUpdateNotes({ version: appVersion, body });
      } catch {}
    })();
    return () => { cancelled = true; };
  }, [appVersion]);
  useEffect(() => {
    const on = () => setIsOnline(true);
    const off = () => setIsOnline(false);
    window.addEventListener("online", on);
    window.addEventListener("offline", off);
    return () => { window.removeEventListener("online", on); window.removeEventListener("offline", off); };
  }, []);

  // Hero subtext (static)

  // Preview
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [previewName, setPreviewName] = useState("");
  const [previewType, setPreviewType] = useState<"image" | "video" | "audio" | "pdf" | null>(null);

  // Flow (VORP Flow — P2P instant transfer)
  const flowWsRef = useRef<WebSocket | null>(null);
  const flowRtcHandlersRef = useRef<Set<(msg: any) => void>>(new Set());
  // Per-msgId callbacks for small-file WS-fast-path sends. The WS message
  // handler looks up the callback by msgId on `small-file-delivered`/
  // `-queued`/`-failed`, so multiple concurrent small sends don't race.
  const smallFilePendingRef = useRef<Map<string, (kind: "delivered" | "queued" | "failed", reason?: string) => void>>(new Map());
  // Pending chunk-query promises — sender waits on the recipient's
  // prestage-chunks-needed reply. Keyed by queryId. v0.8.0 foundation.
  const prestageQueryPendingRef = useRef<Map<string, (missing: string[], assembled?: boolean) => void>>(new Map());
  // Sender side: waiting on the recipient's prestage-ack after a direct
  // release. Keyed by `${friendId}|${fileHash}`.
  const prestageAckPendingRef = useRef<Map<string, (ok: boolean, error?: string) => void>>(new Map());
  // Receiver side: releases we've assembled (or are assembling), keyed by
  // `${fromUserId}|${fileHash}`. Resolves true once the file is saved. Lets
  // a sender whose ack got lost ask "did you get it?" before resending.
  const prestageReleaseStateRef = useRef<Map<string, Promise<boolean>>>(new Map());
  // Real-time presence — friends whose WS is currently connected to the
  // signaling DO. Updated by friend-online / friend-offline pushes from
  // the server, hydrated on register via presence-snapshot.
  const [onlineFriendIds, setOnlineFriendIds] = useState<Set<string>>(() => new Set());
  // Ref mirror so sendFileToFriend can read live presence even when
  // called from a stale closure (e.g. the right-click listen handler
  // registered once at mount).
  const onlineFriendIdsRef = useRef<Set<string>>(new Set());
  useEffect(() => { onlineFriendIdsRef.current = onlineFriendIds; }, [onlineFriendIds]);

  // Local outbox (v0.7.0 hybrid) — sends parked on disk for offline
  // friends, delivered P2P when they come online. Mirrors the Rust
  // outbox.json via outbox_list. drainingOutboxRef guards against a
  // presence event firing a second drain while one is in flight.
  const [outboxItems, setOutboxItems] = useState<any[]>([]);
  const drainingOutboxRef = useRef<Set<string>>(new Set());
  // drainOutboxFor is defined above sendFileToFriend, so it reaches the
  // sender through this ref (kept pointing at the latest closure each
  // render) rather than a stale direct reference.
  const sendFileToFriendRef = useRef<(friendId: string, file: File, opts?: { onProgress?: (pct: number) => void; sourcePath?: string; fromOutbox?: boolean; fromBatch?: boolean; escalate?: { reason: string } }) => Promise<void | string>>(async () => {});
  // Folder + dropped-path senders, exposed via refs so the once-registered
  // drag-drop listener can reach the current implementations.
  const sendFolderToFriendRef = useRef<(friendId: string, folderPath: string) => Promise<void>>(async () => {});
  const sendDroppedPathToFriendRef = useRef<(friendId: string, path: string) => Promise<void>>(async () => {});
  // Pending offline timers — when friend-offline arrives we don't
  // immediately mark the user offline. We schedule a 5s timer; if a
  // friend-online lands first, we cancel the timer. Prevents the
  // online/offline flicker on shaky networks.
  const pendingOfflineTimersRef = useRef<Map<string, number>>(new Map());

  // Stagger-load gate — true until after the first render commits.
  // Used to play a one-shot stagger animation on the contact list at
  // boot, then hold steady for re-renders (filter typing, recency
  // re-sort, etc).
  const contactsFirstRenderRef = useRef(true);
  useEffect(() => { contactsFirstRenderRef.current = false; }, []);

  // Right-click context menu on sidebar contacts.
  const [contactMenu, setContactMenu] = useState<{
    x: number; y: number; friendId: string; username: string;
  } | null>(null);

  // Profile-pic dropdown anchor when the user clicks their own avatar.
  const [profilePicMenu, setProfilePicMenu] = useState<{ x: number; y: number } | null>(null);

  // Shared terminal invite (flow-request with the x-vorp-term mimeType).
  const [termInvite, setTermInvite] = useState<TermInvite | null>(null);
  // Settings → Connect your Claude: one-click plugin install status.
  const [pluginMsg, setPluginMsg] = useState("");
  const [incomingFlow, setIncomingFlow] = useState<{
    roomId: string; senderId: string; senderName: string;
    fileName: string; fileSize: number; mimeType: string;
    folder?: { id: string; name: string; count: number; bytes: number; index: number };
  } | null>(null);
  // A folder receive in progress — ONE window for the whole batch, fed by
  // the per-file flow-requests that share a folderId. Aggregates bytes
  // across completed files + the live file's partial progress into a
  // single 0–100%, and replaces the per-file toast/“Got X” spam with one
  // notification when the batch finishes.
  const [folderRecv, setFolderRecv] = useState<{
    folderId: string;
    folderName: string;
    senderId: string;
    senderName: string;
    totalFiles: number;
    totalBytes: number;
    filesDone: number;
    bytesDone: number;       // summed size of fully-received files
    currentFile: string;     // leaf name of the file transferring now
    currentBytes: number;    // size of that file (weights currentPct)
    currentPct: number;      // 0–100 of the current file
    phase: "receiving" | "done";
    roomId: string;          // current file's room — for a mid-folder cancel
  } | null>(null);
  const folderRecvRef = useRef(folderRecv);
  useEffect(() => { folderRecvRef.current = folderRecv; });
  // Watchdog: if a folder send stalls (e.g. the sender's last file failed,
  // so no completion ever arrives), close the window after inactivity
  // rather than leaving it stuck at "file 4 of 5".
  const folderRecvWatchdog = useRef<ReturnType<typeof setTimeout> | null>(null);
  // roomIds whose file already counted toward the folder, so a racing
  // re-entry can't double-count. Reset when a new folder session starts.
  const folderDoneRooms = useRef<Set<string>>(new Set());
  const [flowState, setFlowState] = useState<{
    phase: "idle" | "requesting" | "connecting" | "transferring" | "done" | "declined" | "error";
    friendId?: string; friendName?: string; fileName?: string; progress?: number; roomId?: string;
  }>({ phase: "idle" });
  const [flowPickedFile, setFlowPickedFile] = useState<File | null>(null);
  const [flowAcceptedRoomId, setFlowAcceptedRoomId] = useState<string | null>(null);
  const flowPcRef = useRef<RTCPeerConnection | null>(null);
  // Mirror of flowState for event listeners whose closures would
  // otherwise hold a stale snapshot (the toast-action listener only
  // re-attaches on incomingFlow changes, not flowState changes).
  const flowStateRef = useRef(flowState);
  useEffect(() => { flowStateRef.current = flowState; });
  // roomId the user declined mid-receive via the toast — lets the
  // receive catch distinguish "user cancelled" from a real failure.
  const flowDeclinedRoomRef = useRef<string | null>(null);
  const flowFileInputRef = useRef<HTMLInputElement>(null);
  const [flowWsConnected, setFlowWsConnected] = useState(false);
  const friendsRef = useRef<FriendEntry[]>([]);
  // Security gate for everything a peer pushes at us over signaling
  // (file offers, small-file bytes, terminal invites, prestage releases).
  // Only accepted friends get through, and their display name always
  // comes from OUR friends list, never from the client-supplied name.
  const acceptedFriendById = (id: unknown): FriendEntry | undefined =>
    typeof id === "string" && id
      ? friendsRef.current.find(f => f.friendId === id && f.status === "accepted")
      : undefined;

  // ─── Persistent P2P (v0.6.22 experimental, behind feature flag) ───
  // Pre-warm a WebRTC connection per online friend so file sends start
  // streaming bytes the instant the user clicks Send — no negotiation
  // wait, no TURN egress for the byte transfer. Default OFF; enable
  // with `localStorage.setItem("vorp_p2p_persistent","1")` in DevTools.
  type PeerSessionState = "establishing" | "open" | "failed" | "closed";
  interface PeerSession {
    pc: RTCPeerConnection;
    channels: RTCDataChannel[];
    state: PeerSessionState;
    establishedAt: number;
    roomId: string;
    rtcHandler: (msg: any) => void;
    initiator: boolean;
  }
  const persistentPeersRef = useRef<Map<string, PeerSession>>(new Map());
  const isPersistentP2PEnabled = () => {
    // Disabled in v0.6.27 — receive-side handler was never implemented,
    // so the warmup channels carried bytes into a void on the receiver
    // and the sender saw runaway progress. Cold-path P2P still works
    // for every transfer; revisit this once acceptPeerWarmup attaches
    // a proper receiveFile() pipeline.
    return false;
  };

  // History
  const [transfers, setTransfers] = useState<TransferRecord[]>([]);

  // Settings
  const [currentPw, setCurrentPw] = useState("");
  const [newPw, setNewPw] = useState("");
  const [settingsMsg, setSettingsMsg] = useState("");
  const [settingsSubview, setSettingsSubview] = useState<"" | "quicksend" | "blocklist" | "preferences">("");
  // Receive folder — where incoming P2P / queue downloads land on disk.
  // Defaults to ~/VORP; user can pick any folder via Tauri's dialog
  // plugin. Stored server-side in <config>/vorp/receive-folder.txt by
  // the Rust set_receive_folder command. Loaded on settings mount.
  const [receiveFolderPath, setReceiveFolderPath] = useState<string>("");
  const [receiveFolderMsg, setReceiveFolderMsg] = useState<string>("");
  // User preferences — persisted to localStorage. `avatarReactions`
  // gates the eye/mouth/head tracking on the contact-detail beam;
  // `otherAnimations` flips motion-reduced behaviour app-wide;
  // `sounds` is wired up for future audio cues.
  const [prefAvatarReactions, setPrefAvatarReactions] = useState(() => localStorage.getItem("vorp_pref_avatar_reactions") !== "false");
  const [prefOtherAnimations, setPrefOtherAnimations] = useState(() => localStorage.getItem("vorp_pref_other_animations") !== "false");
  const [prefSounds, setPrefSounds] = useState(() => localStorage.getItem("vorp_pref_sounds") !== "false");
  useEffect(() => {
    localStorage.setItem("vorp_pref_avatar_reactions", String(prefAvatarReactions));
    notifyPrefsChanged(prefAvatarReactions);
  }, [prefAvatarReactions]);
  useEffect(() => { localStorage.setItem("vorp_pref_other_animations", String(prefOtherAnimations)); }, [prefOtherAnimations]);
  useEffect(() => { localStorage.setItem("vorp_pref_sounds", String(prefSounds)); }, [prefSounds]);
  const [blockedUsers, setBlockedUsers] = useState<{ userId: string; username: string; tag: string }[]>([]);
  const [profileModal, setProfileModal] = useState<{ userId: string; username: string; tag: string; bio: string; profilePicUrl: string } | null>(null);

  // Profile
  const [profileDropdown, setProfileDropdown] = useState(false);
  const [profileBio, setProfileBio] = useState("");
  const [profilePicViewUrl, setProfilePicViewUrl] = useState("");
  const [profileMsg, setProfileMsg] = useState("");
  const [editingBio, setEditingBio] = useState(false);
  const [editingUsername, setEditingUsername] = useState(false);
  const [newUsername, setNewUsername] = useState("");
  // TOTP 2FA management — lives on the Profile page. totpStatus is
  // fetched whenever the Profile view opens. totpEnroll holds the
  // multi-step enrollment modal state (QR shown → user types first
  // code → backup codes displayed once → confirm). totpDisableOpen
  // gates the disable modal so a stray click can't kill 2FA.
  const [totpStatus, setTotpStatus] = useState<{ enabled: boolean; backupCodesRemaining: number } | null>(null);
  const [totpEnroll, setTotpEnroll] = useState<null | { step: "qr" | "backup"; secret?: string; otpauthUri?: string; qrDataUrl?: string; backupCodes?: string[] }>(null);
  const [totpEnrollCode, setTotpEnrollCode] = useState("");
  const [totpDisableOpen, setTotpDisableOpen] = useState(false);
  const [totpDisableCode, setTotpDisableCode] = useState("");
  const [totpMsg, setTotpMsg] = useState("");
  const profileDropdownRef = useRef<HTMLDivElement>(null);
  const profilePicInputRef = useRef<HTMLInputElement>(null);

  // Profile pic crop
  const CROP_SIZE = 260; // matches .crop-area width/height in CSS
  const [cropSrc, setCropSrc] = useState<string | null>(null);
  const [cropScale, setCropScale] = useState(1);
  const [cropOffset, setCropOffset] = useState({ x: 0, y: 0 });
  const [cropDragging, setCropDragging] = useState(false);
  const [cropDragStart, setCropDragStart] = useState({ x: 0, y: 0 });
  const [cropImgDisplaySize, setCropImgDisplaySize] = useState({ w: CROP_SIZE, h: CROP_SIZE });
  const cropCanvasRef = useRef<HTMLCanvasElement>(null);
  const cropImgRef = useRef<HTMLImageElement | null>(null);
  const cropFileRef = useRef<File | null>(null);

  // Plans / payments removed; every user has full access.
  const fileInputRef = useRef<HTMLInputElement>(null);
  const vaultInputRef = useRef<HTMLInputElement>(null);

  // ---- Init ----
  useEffect(() => {
    if (animationsDisabled) {
      document.documentElement.classList.add("no-animations");
      return;
    }
    const timer = setTimeout(() => setIntroDone(true), 1500);
    return () => clearTimeout(timer);
  }, []);

  // Restore session
  useEffect(() => {
    const token = localStorage.getItem("vorp_token");
    if (token) {
      // Hand the token off to Rust so the QuickDrop webview (separate
      // localStorage scope) can authenticate API calls.
      if (IS_TAURI_EARLY) (window as any).__TAURI_INTERNALS__?.invoke("set_shared_token", { token }).catch(() => {});
      // Safety net: if /auth/me hangs (dead network, Netlify cold
      // start gone wrong, captive portal silently swallowing the
      // request), don't trap the splash. After 10 s force-dismiss
      // and let the user retry from the auth screen. Pre-v0.6.40
      // this was the most-common cause of "VORP just sits on the
      // splash forever" reports.
      let settled = false;
      const safetyTimer = setTimeout(() => {
        if (settled) return;
        console.warn("[auth] /auth/me timed out after 10s, dismissing splash");
        setAuthChecked(true);
        dismissBoot();
      }, 10000);
      api("/auth/me")
        .then(async (r) => {
          // Only a definite auth rejection invalidates the token. A 5xx,
          // a captive-portal HTML page or being offline at boot must NOT
          // sign the user out permanently — keep the token so the next
          // launch (or retry) restores the session.
          if (r.status === 401 || r.status === 403) { localStorage.removeItem("vorp_token"); return; }
          if (!r.ok) return;
          const data = await r.json().catch(() => null);
          if (data?.userId) setUser(data);
        })
        .catch(() => { /* network error — keep token */ })
        .finally(() => {
          settled = true;
          clearTimeout(safetyTimer);
          setAuthChecked(true);
          dismissBoot();
          prefetchTurnServers(API_URL).catch(() => {});
          // Request notification permission once at boot so incoming
          // flow-requests can fire system notifications without the
          // first one being silently swallowed by an unprompted denial.
          if (IS_TAURI_EARLY) {
            (async () => {
              try {
                const { isPermissionGranted, requestPermission } = await import("@tauri-apps/plugin-notification");
                if (!(await isPermissionGranted())) await requestPermission();
              } catch {}
            })();
          } else if (typeof Notification !== "undefined" && Notification.permission === "default") {
            Notification.requestPermission().catch(() => {});
          }
        });
    } else {
      setAuthChecked(true);
      dismissBoot();
    }
  }, []);

  // VORP Drive — register the Windows cloud sync root after login
  useEffect(() => {
    if (!IS_TAURI || !user) return;
    const token = localStorage.getItem("vorp_token");
    if (!token) return;
    import("@tauri-apps/api/core")
      .then(({ invoke }) => invoke<string>("init_drive", { token }))
      .then((path) => console.log("[VORP Drive] mounted at", path))
      .catch((e) => console.warn("[VORP Drive] init failed:", e));
  }, [user?.userId]);

  // Splash screen — Tauri only. Two-phase dismiss:
  //   1. After 1.4s minimum, mark splashMinReached so the visual
  //      time isn't jarringly brief on fast machines.
  //   2. Once both that flag and authChecked are true, kick off the
  //      fade (600ms) → fully done.
  // This guarantees the auth screen never flashes between splash and
  // main view, even if /auth/me is slow.
  useEffect(() => {
    if (!IS_TAURI) return;
    const t = setTimeout(() => setSplashMinReached(true), 1400);
    return () => clearTimeout(t);
  }, []);
  useEffect(() => {
    if (!IS_TAURI || splashDone) return;
    if (!splashMinReached || !authChecked) return;
    // If there's a session, wait for the initial data preload so the
    // main UI shows up fully populated instead of empty/loading.
    // No session → straight to the auth screen (no data to wait on).
    if (user && !dataLoaded) return;
    setSplashFading(true);
    const done = setTimeout(() => setSplashDone(true), 600);
    return () => { clearTimeout(done); };
  }, [splashMinReached, authChecked, splashDone, user?.userId, dataLoaded]);


  // Ask for Windows toast permission once per install, right after sign-in.
  // The OS persists the user's answer; we just gate the prompt with a
  // localStorage flag so we don't re-prompt on every launch (which would
  // be a no-op once the OS has remembered, but still spams the JS path).
  // Asking eagerly here rather than lazily on first notify() avoids the
  // race where a "Got X from Y" toast fires before the user has granted
  // permission and gets silently dropped.
  useEffect(() => {
    if (!IS_TAURI_EARLY || !user) return;
    if (localStorage.getItem("vorp_notif_asked") === "1") return;
    (async () => {
      try {
        const { isPermissionGranted, requestPermission } = await import("@tauri-apps/plugin-notification");
        const granted = await isPermissionGranted();
        if (!granted) await requestPermission();
      } catch (e) {
        console.warn("[notify] permission probe failed:", e);
      } finally {
        localStorage.setItem("vorp_notif_asked", "1");
      }
    })();
  }, [user]);

  // Listen for context menu events from Tauri
  useEffect(() => {
    if (!IS_TAURI_EARLY || !user) return;
    const unlisteners: (() => void)[] = [];
    // listen() resolves asynchronously. This effect re-runs whenever the
    // user object changes (every window focus refreshes /auth/me), so the
    // cleanup can run BEFORE registrations resolve — those late unlisten
    // fns used to land in a dead array and the handlers leaked, stacking
    // duplicate "send-to-friend" handlers (one right-click → N sends).
    let disposed = false;

    // Helper: read a local file path into a File object via Rust command (no path restrictions)
    const readLocalFile = async (filePath: string): Promise<File> => {
      const { invoke } = await import("@tauri-apps/api/core");
      const name = filePath.split(/[/\\]/).pop() || "file";
      // Big files are never read into memory: hand back an empty stand-in
      // with the real size. The send path sees the source path and streams
      // it from disk (same as the file picker does for big files).
      const size = await invoke<number>("get_file_size", { path: filePath });
      if (size > 100 * 1024 * 1024) {
        const f = new File([], name);
        Object.defineProperty(f, "size", { value: size, configurable: true, writable: false });
        return f;
      }
      const bytes: number[] = await invoke("read_file_bytes", { path: filePath });
      return new File([new Uint8Array(bytes)], name);
    };

    import("@tauri-apps/api/event").then(async ({ listen, emit }) => {
      const registrations: Promise<unknown>[] = [];
      const trackListen = <T,>(event: string, handler: Parameters<typeof listen<T>>[1]) => {
        registrations.push(
          listen<T>(event, handler).then(fn => { if (disposed) fn(); else unlisteners.push(fn); })
        );
      };

      // Send to friend (generic — opens send screen with file)
      trackListen<string>("send-to-friend", async (event) => {
        const filePath = event.payload;
        if (!filePath) return;
        try {
          const file = await readLocalFile(filePath);
          setSelectedFile(file);
          setSelectedFilePath(filePath);
          setSendFileName(file.name);
          setSendNote("");
          setView("send");
        } catch (err: any) { alert("Failed to read file: " + (err.message || err)); }
      });

      // Send to Phone (right-click) — feature not built yet. Surface a
      // friendly "coming soon" toast so the menu entry feels alive instead
      // of doing nothing. The window is shown by action_needs_window().
      trackListen<string>("send-to-phone", async () => {
        showToast("Send to Phone (coming soon)");
      });

      // Send to specific friend by ID (from Quick Send submenu).
      //
      // Streams the file from disk straight to the queue S3 presigned URL
      // via a Rust command, so a 600 MB file no longer requires 1.2 GB of
      // JS heap. Skips the P2P path for shell-launched sends because the
      // receiver is usually offline (that's why they're using a drop).
      trackListen<string>("send-to-friend-id", async (event) => {
        const payload = event.payload;
        if (!payload) return;
        const sepIdx = payload.indexOf("|");
        if (sepIdx === -1) return;
        const friendId = payload.substring(0, sepIdx);
        const filePath = payload.substring(sepIdx + 1);
        const fileName = filePath.split(/[\\/]/).pop() || "file";

        const { invoke } = await import("@tauri-apps/api/core");
        const { emit } = await import("@tauri-apps/api/event");
        const friend = friendsRef.current.find(f => f.friendId === friendId);
        const peerName = friend?.username || "friend";
        const peerEmail = friend?.email || "";
        const peerOnline = onlineFriendIdsRef.current.has(friendId);

        // v0.7.26: spawn a dedicated chat-send window per friend instead
        // of taking over the main window. Each send opens its own focused
        // card; main window stays in whatever state it was. Window label
        // is `chat-send-<friendId>` (Rust sanitizes), so a second
        // right-click for the same friend reuses the open window.
        try {
          await invoke("show_send_chat_window", {
            friendId, name: peerName, email: peerEmail, online: peerOnline,
          });
        } catch (e) {
          console.warn("[shell-send] show_send_chat_window failed:", e);
        }

        // Push live state into the chat window. The chat window listens
        // for `send-chat:state` events and filters by friendId. Matching
        // payload shape: { friendId, phase, pct, msg }.
        const emitSendState = (phase: "sending" | "done" | "error", pct: number, msg: string) =>
          emit("send-chat:state", { friendId, phase, pct, msg }).catch(() => {});

        // Auto-close the chat window after a successful send. Mirrors the
        // "for sending auto close" decision; on failure we leave the
        // window open so the user can read the error.
        const closeChatWindowSoon = () => setTimeout(async () => {
          try {
            const { WebviewWindow } = await import("@tauri-apps/api/webviewWindow");
            const sanitizedId = friendId.replace(/[^A-Za-z0-9_-]/g, "_") || "unknown";
            const w = await WebviewWindow.getByLabel(`chat-send-${sanitizedId}`);
            await w?.close().catch(() => {});
          } catch {}
        }, 1500);
        const hideMainSoon = closeChatWindowSoon; // alias for legacy call sites below

        try {
          const fileSize: number = await invoke("get_file_size", { path: filePath });
          const mimeType = "application/octet-stream";
          emitSendState("sending", 0, `Sending ${fileName}…`);

          // P2P-first when the file fits in JS memory. sendFileToFriend
          // already tries P2P with a 4 s flow-request timeout and falls
          // back to S3 internally. Threshold matches WebView2's heap
          // ceiling for File objects; bigger files go straight to the
          // streaming queue path below.
          const P2P_INLINE_MAX = 100 * 1024 * 1024;
          if (fileSize <= P2P_INLINE_MAX) {
            try {
              const file = await readLocalFile(filePath);
              // Via the ref: this listener is registered once per effect
              // run, so a direct call would use a stale closure (empty
              // `friends` right after login → "friend" as the name).
              const outcome = await sendFileToFriendRef.current(friendId, file, {
                sourcePath: filePath,
                onProgress: (pct) => emitSendState("sending", pct, `${pct}%`),
              });
              if (outcome === "outbox") {
                // Recipient offline — parked locally, will deliver P2P
                // when they're online. Tell the truth, don't claim "Sent".
                emitSendState("done", 100, `${peerName} is offline — will send when they're back`);
                notify("VORP", `${peerName} is offline. ${fileName} will send when they're online`);
                track("send_queued_outbox", { source: "shell_send_to_friend", size: fileSize });
                hideMainSoon();
                return;
              }
              emitSendState("done", 100, "Sent!");
              notify("VORP", `Sent ${fileName}`);
              track("send_completed", { source: "shell_send_to_friend_inline", size: fileSize });
              hideMainSoon();
              return;
            } catch (err: any) {
              // Receiver explicitly declined — terminal. Retrying via the
              // streaming queue below would deliver the file they refused.
              if (err?.declined) {
                invoke("set_tray_tooltip", { text: "VORP" }).catch(() => {});
                emitSendState("error", 0, `${peerName} declined`);
                showToast(`${peerName} declined ${fileName}`);
                return;
              }
              // P2P + S3 inline attempt failed — fall through to the
              // streaming queue path. This shouldn't normally happen
              // because sendFileToFriend has its own S3 fallback, but
              // if both blew up we still try once more with the
              // streaming path before declaring defeat.
              console.warn("[shell-send] inline send failed, retrying via streaming queue:", err);
            }
          }

          // Streaming queue path (large file OR inline attempt failed).
          // Tell the recipient a file is on the way RIGHT NOW, so they
          // see it in real time instead of waiting for the upload to
          // finish + the /queue/list poll cycle.
          flowWsRef.current?.send(JSON.stringify({
            type: "queue-incoming-notify",
            toUserId: friendId,
            fileName,
            fileSize,
          }));

          const res = await api("/queue/send", {
            method: "POST",
            // Parts here are plaintext reads from disk (upload_file_part_put).
            body: JSON.stringify({ friendId, fileName, fileSize, mimeType, lazyPartUrls: true, encryptedParts: false }),
          });
          const data = await res.json().catch(() => ({} as any));
          if (res.status === 403) throw new Error(NOT_FRIEND_MSG);
          if (!res.ok) throw new Error(data.error || `Queue send failed (HTTP ${res.status})`);

          // Light up the avatar progress ring for this queue send too.
          // The v0.7.22 popup removal stripped popupState calls but
          // didn't replace them with ring activation, so right-click
          // queue sends looked silent. Mirrors the in-app queue path
          // at line ~3938.
          setRingActive(true);
          setRingProgress(0);

          try {
            if (data.multipart) {
              // Multipart: stream each part from disk, collect ETags.
              // Parts upload 3-at-a-time (matches sendFileToFriend's
              // in-app queue path). Sequential was the v0.7.22 default
              // and turned a 19-part 150 MB upload into a 3× longer
              // wait than necessary; even small files (2-3 parts) save
              // a few seconds. 3 is the highest concurrency that
              // doesn't OOM Tauri's IPC bridge on slow disks.
              const plan = queuePartPlan(data.queueId, friendId, fileSize, data);
              const parts = plan.parts;
              if (!parts.length) throw new Error("Multipart upload had no parts");
              invoke("set_tray_tooltip", { text: `VORP · Sending ${fileName} (0%)` }).catch(() => {});
              const etags: { partNumber: number; etag: string }[] = [];
              // Speedometer: track bytes shipped across all completed
              // parts so the user can see if they're waiting on their
              // own uplink or on something else (v0.7.29 — was opaque
              // before; you only saw "Sending X%" with no sense of
              // pace).
              const uploadStartedAt = Date.now();
              let bytesShipped = 0;
              let completedParts = 0;
              const uploadOne = async (p: typeof parts[number]) => {
                const length = p.end - p.start;
                const etag: string = await withPartUrlRetry(plan, p.partNumber, (url) => invoke<string>("upload_file_part_put", {
                  path: filePath, offset: p.start, length, url,
                }));
                completedParts++;
                bytesShipped += length;
                const pct = Math.round((completedParts / parts.length) * 100);
                const elapsedSec = Math.max(0.001, (Date.now() - uploadStartedAt) / 1000);
                const mbps = bytesShipped / 1024 / 1024 / elapsedSec;
                const speedLabel = mbps >= 1 ? `${mbps.toFixed(1)} MB/s` : `${(mbps * 1024).toFixed(0)} KB/s`;
                invoke("set_tray_tooltip", { text: `VORP · Sending ${fileName} (${pct}%)` }).catch(() => {});
                setFriendMsg(`Sending ${pct}% · ${speedLabel}`);
                setRingProgress(pct);
                emitSendState("sending", pct, `${pct}% — ${speedLabel}`);
                return { partNumber: p.partNumber, etag };
              };
              const BATCH = 3;
              for (let i = 0; i < parts.length; i += BATCH) {
                const batch = parts.slice(i, i + BATCH);
                const results = await Promise.all(batch.map(uploadOne));
                etags.push(...results);
              }
              const completeRes = await api(`/queue/send/${data.queueId}/complete`, {
                method: "POST",
                body: JSON.stringify({ recipientId: friendId, parts: etags }),
              });
              if (!completeRes.ok) {
                const body = await completeRes.text().catch(() => "");
                throw new Error(`Queue complete failed (HTTP ${completeRes.status}): ${body || completeRes.statusText}`);
              }
            } else {
              // Single PUT — upload_file_put streams from disk and emits
              // upload-progress events with bytes_sent/total_bytes so we
              // can throttle tray-tooltip updates to ~2/sec.
              const { listen } = await import("@tauri-apps/api/event");
              let lastTooltipAt = 0;
              const uploadStartedAt = Date.now();
              const offProgress = await listen<{ bytes_sent: number; total_bytes: number }>("upload-progress", (e) => {
                const now = Date.now();
                if (now - lastTooltipAt < 500) return;
                lastTooltipAt = now;
                const pct = e.payload.total_bytes > 0
                  ? Math.round((e.payload.bytes_sent / e.payload.total_bytes) * 100)
                  : 0;
                const elapsedSec = Math.max(0.001, (now - uploadStartedAt) / 1000);
                const mbps = e.payload.bytes_sent / 1024 / 1024 / elapsedSec;
                const speedLabel = mbps >= 1 ? `${mbps.toFixed(1)} MB/s` : `${(mbps * 1024).toFixed(0)} KB/s`;
                invoke("set_tray_tooltip", { text: `VORP · Sending ${fileName} (${pct}%)` }).catch(() => {});
                setFriendMsg(`Sending ${pct}% · ${speedLabel}`);
                setRingProgress(pct);
                emitSendState("sending", pct, `${pct}% — ${speedLabel}`);
              });
              try {
                await invoke("upload_file_put", { path: filePath, url: data.uploadUrl });
              } finally {
                offProgress();
              }
              const completeRes = await api(`/queue/send/${data.queueId}/complete`, {
                method: "POST",
                body: JSON.stringify({ recipientId: friendId }),
              });
              if (!completeRes.ok) {
                const body = await completeRes.text().catch(() => "");
                throw new Error(`Queue complete failed (HTTP ${completeRes.status}): ${body || completeRes.statusText}`);
              }
            }
          } finally {
            invoke("set_tray_tooltip", { text: "VORP" }).catch(() => {});
          }
          setRingProgress(100);
          setFriendMsg("Sent!");
          setTimeout(() => {
            setFriendMsg("");
            setRingActive(false);
            setRingProgress(0);
            setActiveSendFriendId(null);
          }, 1200);
          emitSendState("done", 100, "Sent!");
          notify("VORP", `Sent ${fileName}`);
          track("send_completed", { source: "shell_send_to_friend", size: fileSize });
          hideMainSoon();
        } catch (err: any) {
          // Tray tooltip + in-window "Sending…" text both reset on error.
          // Window stays VISIBLE so the user can see what failed — that's
          // the whole point of the v0.7.22 pivot away from the silent
          // corner-popup flow.
          invoke("set_tray_tooltip", { text: "VORP" }).catch(() => {});
          setFriendMsg("");
          setRingActive(false);
          setRingProgress(0);
          setActiveSendFriendId(null);
          const errMsg = err?.message || String(err);
          showToast(`Couldn't send ${fileName}: ${errMsg}`);
          notify("VORP: Send failed", errMsg);
          track("send_failed", { source: "shell_send_to_friend", error: errMsg });
        }
      });

      // Send-to-group / Create-Link listeners removed in v0.3.27 —
      // those entries are gone from the right-click menu and Generate
      // Code now handles both code-creation paths silently.

      // Cold-start handoff: when the app was launched from a context-menu
      // action (e.g. right-click → Generate Code), Rust persisted the
      // action to disk in setup() rather than guessing how long React
      // would take to mount. Now that all the listeners above are live,
      // drain the file and round-trip via emit so the same handlers
      // process it. Replaces the pre-v1 5-second sleep.
      try {
        await Promise.all(registrations);
        const { invoke } = await import("@tauri-apps/api/core");
        const pending = await invoke<{ event: string; path: string } | null>("take_pending_action");
        if (pending && pending.event && typeof pending.path === "string") {
          await emit(pending.event, pending.path);
        }
      } catch (e) {
        console.warn("[pending-action] drain failed:", e);
      }
    });

    return () => { disposed = true; unlisteners.forEach(fn => fn()); };
  }, [user]);

  // Native drag-drop into the main window. Reuses the same `send-to-friend`
  // event the right-click menu fires, so the dropped file flows into the
  // same picker UX. Multi-file drops take the first path — single-file
  // matches the right-click semantics. Directories surface a read error
  // from the existing handler (zipping them is a follow-up). Re-enabled
  // along with `dragDropEnabled: true` in tauri.conf.json.
  useEffect(() => {
    if (!IS_TAURI_EARLY || !user) return;
    let unlisten: (() => void) | null = null;
    let cancelled = false;
    (async () => {
      const [{ getCurrentWindow }, { emit }] = await Promise.all([
        import("@tauri-apps/api/window"),
        import("@tauri-apps/api/event"),
      ]);
      if (cancelled) return;
      try {
        const off = await getCurrentWindow().onDragDropEvent(async ({ payload }) => {
          if (payload.type !== "drop") return;
          const paths = (payload as any).paths as string[] | undefined;
          if (!paths || paths.length === 0) return;
          // If a friend is open in the right pane, dropping sends straight to
          // them — files AND folders, immediately, no intermediate screen and
          // no code. Folders are packed into one transfer (handles the dropped
          // directory that the old read-file path couldn't open). Falls back to
          // the generic send view only when no friend is selected.
          const target = selectedContactRef.current;
          if (target) {
            for (const p of paths) {
              try { await sendDroppedPathToFriendRef.current(target.friendId, p); } catch {}
            }
            return;
          }
          await emit("send-to-friend", paths[0]);
        });
        // Effect may have been cleaned up while we awaited registration
        // (re-runs on every user refresh) — don't leak a duplicate handler
        // that would send each dropped file twice.
        if (cancelled) off(); else unlisten = off;
      } catch (e) {
        console.warn("[drag-drop] register failed:", e);
      }
    })();
    return () => { cancelled = true; if (unlisten) unlisten(); };
  }, [user]);

  // Scroll reveals (landing page only)
  useEffect(() => {
    if (!introDone || animationsDisabled || user) return;
    const observer = new IntersectionObserver(
      (entries) => entries.forEach((e) => { if (e.isIntersecting) { e.target.classList.add("visible"); observer.unobserve(e.target); } }),
      { threshold: 0.15 }
    );
    const t = setTimeout(() => document.querySelectorAll(".reveal").forEach((el) => observer.observe(el)), 100);
    return () => { clearTimeout(t); observer.disconnect(); };
  }, [introDone, user]);

  // Close download dropdown
  useEffect(() => {
    const handleClick = (e: MouseEvent) => {
      if (downloadRef.current && !downloadRef.current.contains(e.target as Node)) setShowDownload(false);
    };
    if (showDownload) document.addEventListener("mousedown", handleClick);
    return () => document.removeEventListener("mousedown", handleClick);
  }, [showDownload]);

  // Close profile dropdown on outside click
  useEffect(() => {
    const handleClick = (e: MouseEvent) => {
      if (profileDropdownRef.current && !profileDropdownRef.current.contains(e.target as Node)) setProfileDropdown(false);
    };
    if (profileDropdown) document.addEventListener("mousedown", handleClick);
    return () => document.removeEventListener("mousedown", handleClick);
  }, [profileDropdown]);


  // Sync Windows right-click menu — auto-derived top 5 from recency
  // (most recent send/receive first). No manual quick-send picker
  // anymore; the menu mirrors the sidebar order.
  //
  // Skip the invoke when the computed top-5 is unchanged: this effect
  // re-fires on every transfers update (i.e. constantly during sends),
  // and each redundant call rewrites the registry Explorer is reading.
  const lastQuickSendPayload = useRef("");
  useEffect(() => {
    if (!IS_TAURI) return;
    if (friends.length === 0) return;
    const accepted = friends.filter(f => f.status === "accepted");
    const lastBy: Record<string, number> = {};
    for (const t of transfers) {
      const { other } = transferParty(t, user?.userId);
      if (!other || other === "someone") continue;
      const ts = new Date(t.createdAt).getTime();
      if (!Number.isFinite(ts)) continue;
      if (ts > (lastBy[other] || 0)) lastBy[other] = ts;
    }
    const ranked = [...accepted].sort((a, b) => {
      const ta = lastBy[a.username] || 0;
      const tb = lastBy[b.username] || 0;
      if (tb !== ta) return tb - ta;
      return a.username.localeCompare(b.username);
    });
    const friendData = ranked.slice(0, 5).map(f => ({ id: f.friendId, name: f.username }));
    const payload = JSON.stringify(friendData);
    if (payload !== lastQuickSendPayload.current) {
      lastQuickSendPayload.current = payload;
      (window as any).__TAURI_INTERNALS__?.invoke("update_quick_send", { friends: friendData }).catch(() => {});
    }
  }, [friends, transfers, user?.userId]);

  // Close vault menu on outside click
  useEffect(() => {
    if (!vaultMenuOpen) return;
    const handleClick = (e: MouseEvent) => {
      if ((e.target as HTMLElement).closest(".vault-portal-menu, .vault-card-menu-btn, .vault-card-dropdown, .vault-fab-dropdown")) return;
      setVaultMenuOpen(null);
    };
    document.addEventListener("mousedown", handleClick);
    return () => document.removeEventListener("mousedown", handleClick);
  }, [vaultMenuOpen]);


  // Load profile pic URL
  useEffect(() => {
    if (!user) return;
    setProfileBio(user.bio || "");
    if (user.profilePicUrl) {
      api("/auth/profile-pic-url").then(r => r.json()).then(data => {
        if (data.url) setProfilePicViewUrl(data.url);
      }).catch(() => {});
    }
  }, [user?.userId]);

  // ---- Data loaders ----
  const loadFriends = useCallback(async () => {
    try {
      const res = await api("/friends");
      // Never clobber the list on a transient error/500 — that's what made
      // connections "flicker" (a failed poll set them to []). Only replace
      // when we actually got a friends array back.
      if (!res.ok) return;
      const data = await res.json();
      if (Array.isArray(data.friends)) setFriends(data.friends);
    } catch {}
  }, []);

  // Auto-process queue: when files land in the queue, save them
  // straight to the VORP folder. The VORP folder IS the inbox —
  // files should appear there without an Accept click.
  //
  // Two refs because download and notification have different idempotency:
  //   notifiedQueueIdsRef  — "we've already shown the user this item exists"
  //                          (fire once per item, never re-notify).
  //   downloadedQueueIdsRef — "we've successfully pulled this off S3 AND
  //                           told the server to release it" (filters the
  //                           download attempt, not the notification).
  // Splitting them means a failed download retries on every subsequent
  // poll until it succeeds, but the user only sees ONE "incoming" toast.
  // Before this split, a single transient failure (preview URL race, S3
  // hiccup, recipient on a stale build) would mark the item "seen" and
  // blackhole it for the rest of the session.
  const notifiedQueueIdsRef = useRef<Set<string>>(new Set());
  // Folders we've already announced once via the queue path, so a folder
  // doesn't fire a notification per file (the whole point of grouping).
  const notifiedFolderIdsRef = useRef<Set<string>>(new Set());
  const downloadedQueueIdsRef = useRef<Set<string>>(new Set());
  //   downloadingQueueIdsRef — "a download+accept is in flight RIGHT NOW".
  // queue-incoming-notify fires polls at 2/8/20 s on top of the 20 s
  // interval, so multiple loadQueue cycles overlap. Without this guard each
  // one independently starts download→accept for the same item; the first
  // wins (accepts + deletes the row) and the rest 404 on accept and log
  // false failures. This set keeps a queueId single-flight across overlapping
  // polls.
  const downloadingQueueIdsRef = useRef<Set<string>>(new Set());
  const queueFirstLoadRef = useRef(true);
  // Tray-icon dot state — track last value sent so we don't IPC-spam
  // every loadQueue with the same dot/no-dot setting.
  const trayDotRef = useRef<boolean | null>(null);

  const loadQueue = useCallback(async () => {
    try {
      const res = await api("/queue");
      // A transient 5xx must not blank the inbox / clear the tray dot.
      if (!res.ok) return;
      const data = await res.json();
      const items: QueueItem[] = data.queue || [];
      setQueueItems(items);

      // Tray icon: red dot when there's anything pending.
      const wantDot = items.length > 0;
      if (IS_TAURI_EARLY && trayDotRef.current !== wantDot) {
        trayDotRef.current = wantDot;
        (window as any).__TAURI_INTERNALS__?.invoke("set_tray_dot", { dot: wantDot }).catch(() => {});
      }
      // v0.8.5: taskbar overlay badge (Discord-style "you have N
      // pending" indicator on the taskbar icon). Same trigger as
      // the tray dot — keep them visually consistent. Count is the
      // pending-queue length; 0 clears the overlay.
      (window as any).__TAURI_INTERNALS__?.invoke("set_taskbar_overlay", { count: items.length }).catch(() => {});

      const isFirstLoad = queueFirstLoadRef.current;
      queueFirstLoadRef.current = false;

      // Open ONE progress window for a folder that's waiting in the queue
      // (covers app-open with folder files pending). Single-window model,
      // so the first folder seen wins; ensureFolderRecvSession no-ops if a
      // session is already live.
      const firstFolderItem = items.find(it => it.folderId);
      if (firstFolderItem && IS_TAURI_EARLY) {
        ensureFolderRecvSession({
          id: firstFolderItem.folderId!, name: firstFolderItem.folderName || "Folder",
          count: firstFolderItem.folderCount || 0, bytes: firstFolderItem.folderBytes || 0,
          senderId: firstFolderItem.senderId || "", senderName: firstFolderItem.senderUsername,
        });
      }

      // Notify once per item. First-load is suppressed so opening VORP
      // after a long absence doesn't spam 14 toasts at once. Folder files
      // notify ONCE for the whole folder (not per file) — same collapse
      // the P2P path does; completion fires from noteFolderFileDone.
      for (const item of items) {
        if (notifiedQueueIdsRef.current.has(item.queueId)) continue;
        notifiedQueueIdsRef.current.add(item.queueId);
        if (isFirstLoad) continue;
        if (item.folderId) {
          if (!notifiedFolderIdsRef.current.has(item.folderId)) {
            notifiedFolderIdsRef.current.add(item.folderId);
            const n = item.folderCount || 0;
            notify("VORP", `${item.senderUsername} sent you ${item.folderName} (${n} file${n === 1 ? "" : "s"})`);
          }
        } else {
          notify(`New file from ${item.senderUsername}`, item.fileName);
        }
      }

      // Auto-download anything we haven't already pulled. Items only land
      // in `downloadedQueueIdsRef` after BOTH `download_streamed` and
      // `/accept` succeed, so transient failures retry on every poll.
      const downloadable = items.filter(it => !downloadedQueueIdsRef.current.has(it.queueId) && !downloadingQueueIdsRef.current.has(it.queueId));
      if (downloadable.length > 0 && IS_TAURI_EARLY) {
        // Claim all of these synchronously — BEFORE the first await — so an
        // overlapping poll computing its own `downloadable` during the
        // dynamic-import gap can't also grab them.
        downloadable.forEach(it => downloadingQueueIdsRef.current.add(it.queueId));
        const { invoke } = await import("@tauri-apps/api/core");
        const { emit } = await import("@tauri-apps/api/event");
        const emitReceiveState = (
          senderId: string | undefined,
          transferId: string,
          phase: "receiving" | "done" | "error",
          pct: number,
          msg: string,
          fileName?: string,
          fileSize?: number,
        ) => {
          if (!senderId) return;
          emit("receive-chat:state", { senderId, transferId, phase, pct, msg, fileName, fileSize }).catch(() => {});
        };
        await Promise.all(downloadable.map(async item => {
          const logId = startTransferLog({ direction: "receive", peer: item.senderUsername || "—", fileName: item.fileName, fileSize: item.fileSize || 0, path: "queue", stage: "downloading from queue" });
          const senderId = (item as any).senderId as string | undefined;
          // Receive chat window auto-spawn disabled in v0.7.28 — see
          // the queue-incoming-notify handler for the full incident
          // notes. emitReceiveState is kept for the day we re-enable.
          emitReceiveState(senderId, item.queueId, "receiving", 0, `Receiving ${item.fileName}…`, item.fileName, item.fileSize);
          try {
            const previewRes = await api(`/queue/${item.queueId}/preview`, { method: "POST" });
            if (!previewRes.ok) {
              const body = await previewRes.text().catch(() => "");
              throw new Error(`preview ${previewRes.status}: ${body || previewRes.statusText}`);
            }
            const { previewUrl, fileName, enc } = await previewRes.json();
            // Three branches:
            //   - enc.algo === "AES-256-GCM": single-shot prestage
            //     decrypt (whole ciphertext loaded into memory; only
            //     used for files ≤ 250 MB).
            //   - enc.algo === "AES-256-GCM-CHUNKED": v0.8.19 streaming
            //     queue path. Decrypts one ciphertext chunk at a time;
            //     peak memory is one chunk regardless of file size.
            //   - no enc: legacy unencrypted queue upload (raw bytes
            //     on S3 with bucket-level encryption only). Stream
            //     straight to disk.
            //   - enc with unrecognized algo: refuse so an old build
            //     never silently saves ciphertext as plaintext.
            let savedPath = "";
            if (enc && enc.algo === "AES-256-GCM" && enc.key && enc.nonce) {
              updateTransferLog(logId, { path: "prestage", stage: "decrypting prestaged file" });
              savedPath = await invoke<string>("prestage_download_decrypt", {
                url: previewUrl,
                fileName,
                encKeyB64: enc.key,
                nonceB64: enc.nonce,
              });
            } else if (enc && enc.algo === "AES-256-GCM-CHUNKED" && enc.key && enc.noncePrefix && typeof enc.chunkPlainSize === "number") {
              updateTransferLog(logId, { path: "queue", stage: "streaming + decrypting" });
              savedPath = await invoke<string>("queue_download_decrypt_streaming", {
                url: previewUrl,
                fileName,
                keyB64: enc.key,
                noncePrefixB64: enc.noncePrefix,
                chunkPlainSize: enc.chunkPlainSize,
                // Lets the decryptor reject a download cut short at a chunk boundary.
                expectedSize: item.fileSize > 0 ? item.fileSize : null,
              });
            } else if (enc) {
              throw new Error(`Unknown encryption algorithm '${enc.algo}'. Update VORP.`);
            } else {
              savedPath = await invoke<string>("download_streamed", { url: previewUrl, fileName });
            }
            // Server-side: drop the queue row + S3 object. If /accept
            // fails we don't mark downloaded — next poll will re-download
            // (writing a "(2)" suffix variant) and try accept again.
            // Wasteful in that edge case but self-healing.
            const acceptRes = await api(`/queue/${item.queueId}/accept`, { method: "POST" });
            if (!acceptRes.ok) {
              const body = await acceptRes.text().catch(() => "");
              throw new Error(`accept ${acceptRes.status}: ${body || acceptRes.statusText}`);
            }
            downloadedQueueIdsRef.current.add(item.queueId);
            transferDelivered(logId, { path: enc ? "prestage" : "queue" });
            emitReceiveState(senderId, item.queueId, "done", 100, `Got ${fileName}`, fileName, item.fileSize);
            // Packed folder arriving via the queue (big archive / offline
            // recipient): unpack into a tree, then announce once.
            const unpackedQ = await unpackReceivedFolder(savedPath, fileName);
            if (unpackedQ) {
              if (!isFirstLoad) notify("VORP", `Got ${unpackedQ.folderName} (${unpackedQ.fileCount} file${unpackedQ.fileCount === 1 ? "" : "s"}) from ${item.senderUsername}`);
            } else if (item.folderId) {
              // Legacy per-file folder send (old sender): roll into the
              // single folder window. One notification fires from
              // noteFolderFileDone when the whole folder lands.
              noteFolderFileDone(item.queueId, item.folderId, item.fileSize || 0);
            } else if (!isFirstLoad) {
              showToast(`Got ${fileName} from ${item.senderUsername}`);
              notify("VORP", `Got ${fileName} from ${item.senderUsername}`);
            }
          } catch (e) {
            transferFailed(logId, "queue download", e);
            emitReceiveState(senderId, item.queueId, "error", 0, `Couldn't receive ${item.fileName}`, item.fileName, item.fileSize);
            console.warn(`[queue] download failed for "${item.fileName}" (queueId=${item.queueId}), will retry next poll:`, e);
          } finally {
            // Release the in-flight claim. Successful items are also in
            // downloadedQueueIdsRef so they won't be retried; failed ones
            // become eligible again on the next poll (self-healing).
            downloadingQueueIdsRef.current.delete(item.queueId);
          }
        }));
        loadQueue();
      }
    } catch {}
  }, []);

  const loadStorage = useCallback(async () => {
    try {
      const res = await api("/storage");
      if (!res.ok) return; // keep last-known files/limit on a 5xx
      const data = await res.json();
      setStorageFiles(data.files || []);
      setStorageTotalUsed(data.totalUsed || 0);
      setStorageLimit(data.storageLimit || 0);
    } catch {}
  }, []);

  const loadHistory = useCallback(async () => {
    try {
      const res = await api("/transfers");
      if (!res.ok) return; // a failed poll must not wipe the history list
      const data = await res.json();
      setTransfers(data.transfers || []);
    } catch {}
  }, []);

  // ---- Predictor / pre-stager ("the AI") ------------------------------
  // The Rust watcher emits `prestage:candidate` events for new/modified
  // files under ~/Downloads, ~/Desktop, ~/Documents. We rank each one
  // against the user's send history (predictor.ts) and, on a hit above
  // the score threshold, encrypt + upload the file's ciphertext to S3
  // ahead of time. When the user actually clicks Send, sendFileToFriend's
  // prestage fast-path finds the hit and bypasses the upload entirely.
  //
  // Predictor lives in JS so the heuristic is iterable without a rebuild
  // and so the API/auth client stays in one place. The Rust side is
  // just a signal source.
  const transfersRef = useRef<TransferHistoryItem[]>([]);
  useEffect(() => { transfersRef.current = transfers as unknown as TransferHistoryItem[]; }, [transfers]);

  // ─── v0.8.4 Project → recipient mapping ────────────────────────
  // Workflow-aware predictor data: when a file from Projects/ClientA
  // gets sent to alice, remember that the project ships to alice.
  // Next time ANY file from Projects/ClientA appears, the watcher
  // prestages to alice without needing per-file features to cross the
  // classifier threshold. Persists in localStorage.
  const PROJECT_RECIPIENTS_KEY = "vorp_project_recipients_v1";
  const projectRecipientsRef = useRef<Record<string, string[]>>({});
  useEffect(() => {
    try {
      const raw = localStorage.getItem(PROJECT_RECIPIENTS_KEY);
      if (raw) projectRecipientsRef.current = JSON.parse(raw);
    } catch {}
  }, []);
  const recordProjectSend = useCallback((filePath: string | undefined, recipientId: string) => {
    if (!filePath || !recipientId) return;
    const projectId = inferProjectId(filePath);
    if (!projectId) return;
    const cur = projectRecipientsRef.current[projectId] || [];
    if (cur.includes(recipientId)) return;
    const next = [...cur, recipientId];
    projectRecipientsRef.current = { ...projectRecipientsRef.current, [projectId]: next };
    try { localStorage.setItem(PROJECT_RECIPIENTS_KEY, JSON.stringify(projectRecipientsRef.current)); } catch {}
    console.log(`[predictor] learned: project ${projectId} ships to ${recipientId.slice(0, 8)}`);
  }, []);

  // Predictor classifier — retrained on every history/friends change.
  // Cheap (<100 ms typical), so we don't bother caching across sessions.
  // Null when there isn't enough data; topSuggestion falls back to the
  // heuristic in that case.
  const classifierRef = useRef<ClassifierModel | null>(null);
  // ONNX-backed predictor activation. `onnxLoadedRef` flips true after a
  // successful onnx_predictor_load on app boot (model file present at
  // <config>/vorp/models/intent_predictor.onnx); `onnxMetaRef` holds the
  // parsed sidecar with the learned recipient-embedding table. BOTH must
  // be present for ONNX scoring — the candidate handler prefers ONNX,
  // then the in-JS classifier, then the heuristic.
  const onnxLoadedRef = useRef(false);
  const onnxMetaRef = useRef<OnnxSidecar | null>(null);
  const acceptedFriendIdsRef = useRef<string[]>([]);
  useEffect(() => {
    const accepted = friends.filter(f => f.status === "accepted").map(f => f.friendId);
    acceptedFriendIdsRef.current = accepted;
    const next = trainClassifier(transfersRef.current, accepted);
    classifierRef.current = next;
    if (next) {
      console.log(`[predictor] classifier trained on ${next.positiveExamples} sends; bias=${next.bias.toFixed(2)}, weights=[${next.weights.map(w => w.toFixed(2)).join(", ")}]`);
    }
  }, [friends, transfers]);

  // Bridge-initiated sends wait for the user to say yes in the app. A file
  // name a friend sent can carry text that tries to talk the user's Claude
  // into mailing out something private (~/.ssh, say), so Claude alone can
  // never make a file leave this PC. No answer in 2 minutes = cancelled.
  type BridgeAsk = { key: number; fileName: string; path: string; size: number; to: string };
  const [bridgeAsks, setBridgeAsks] = useState<BridgeAsk[]>([]);
  const bridgeAnswerRef = useRef(new Map<number, (ok: boolean) => void>());
  const bridgeAskSeq = useRef(0);
  const askBridgeSendRef = useRef((a: Omit<BridgeAsk, "key">): Promise<boolean> => {
    const key = ++bridgeAskSeq.current;
    return new Promise<boolean>((resolve) => {
      const finish = (ok: boolean) => {
        if (!bridgeAnswerRef.current.has(key)) return;
        window.clearTimeout(timer);
        bridgeAnswerRef.current.delete(key);
        setBridgeAsks(q => q.filter(x => x.key !== key));
        resolve(ok);
      };
      const timer = window.setTimeout(() => finish(false), 2 * 60 * 1000);
      bridgeAnswerRef.current.set(key, finish);
      setBridgeAsks(q => [...q, { ...a, key }]);
      // Bring VORP forward so the question is actually seen.
      import("@tauri-apps/api/window").then(async ({ getCurrentWindow }) => {
        const w = getCurrentWindow();
        await w.show(); await w.unminimize(); await w.setFocus();
      }).catch(() => {});
    });
  });

  // Agent bridge relay. The Rust loopback door (bridge.rs) parks each HTTP
  // request and emits bridge-request; this side owns the friends list and
  // the real send path, answers, and unparks it via bridge_respond. This is
  // what lets the user's own Claude (or any local tool with the token) say
  // "send this file to this friend" and have it actually happen.
  useEffect(() => {
    if (!IS_TAURI) return;
    let unlisten: (() => void) | null = null;
    let bridgeDisposed = false;
    (async () => {
      const { listen } = await import("@tauri-apps/api/event");
      const { invoke } = await import("@tauri-apps/api/core");
      unlisten = await listen<{ id: number; kind: string; payload: string }>("bridge-request", async (e) => {
        const { id, kind, payload } = e.payload;
        const answer = (body: any) => invoke("bridge_respond", { id, body: JSON.stringify(body) }).catch(() => {});
        try {
          if (kind === "peers") {
            const peers = friendsRef.current
              .filter(f => f.status === "accepted")
              .map(f => ({ friendId: f.friendId, username: f.username }));
            await answer({ ok: true, peers });
            return;
          }
          if (kind === "inbox") {
            // Chat-to-chat: the RECEIVING side's Claude asks what arrived.
            // Recent delivered receives from the transfer log, with the
            // ~/VORP landing path so the agent can pick the file up.
            const recv = getTransferLog()
              .filter(t => t.direction === "receive" && t.status === "delivered")
              .slice(0, 20)
              .map(t => ({ from: t.peer, fileName: t.fileName, at: t.endedTs || t.ts }));
            await answer({ ok: true, folder: "~/VORP", received: recv });
            return;
          }
          if (kind === "session-share") {
            // Live agent sessions are retired (the old liveSession module and
            // its panel were removed), so there's never a session to share
            // into. Keep answering so an older plugin gets a clear reply.
            await answer({ ok: false, error: "not in a live session right now" });
            return;
          }
          if (kind === "send") {
            const req = JSON.parse(payload || "{}");
            const toRaw = String(req.to || "");
            const to = toRaw.toLowerCase();
            const path = String(req.path || "");
            const friend = friendsRef.current.find(
              f => f.status === "accepted" && (f.friendId === toRaw || f.username.toLowerCase() === to)
            );
            if (!friend) { await answer({ ok: false, error: `no accepted friend named "${toRaw}"` }); return; }
            if (!path) { await answer({ ok: false, error: "path required" }); return; }
            const size = await invoke<number>("get_file_size", { path });
            if (size > 100 * 1024 * 1024) { await answer({ ok: false, error: "over 100 MB: bridge sends cap at 100 MB for now" }); return; }
            const fileName = path.split(/[\\/]/).pop() || "file";
            const approved = await askBridgeSendRef.current({ fileName, path, size, to: friend.username });
            if (!approved) { await answer({ ok: false, error: "the user didn't approve this send in VORP, so nothing was sent" }); return; }
            const bytes: number[] = await invoke("read_file_bytes", { path });
            const file = new File([new Uint8Array(bytes)], fileName);
            const outcome = await sendFileToFriendRef.current(friend.friendId, file, { sourcePath: path });
            await answer({ ok: true, result: outcome === "outbox" ? "queued: friend offline, delivers when they return" : "sent", to: friend.username });
            return;
          }
          await answer({ ok: false, error: "unknown kind" });
        } catch (err: any) {
          await answer({ ok: false, error: String(err?.message || err) });
        }
      });
      // Unmounted before listen() resolved (StrictMode double-mount):
      // a leaked second handler would answer + send every bridge file twice.
      if (bridgeDisposed && unlisten) { unlisten(); unlisten = null; }
    })();
    return () => { bridgeDisposed = true; if (unlisten) unlisten(); };
  }, []);

  useEffect(() => {
    if (!IS_TAURI || !user) return;
    let cancelled = false;
    let listenOff: (() => void) | null = null;
    const debounceTimers = new Map<string, number>();
    // Avoid re-ranking the same path inside one watcher session — a
    // settled file fires Modify(Data) on every touch (e.g., open in an
    // editor); we already decided and uploaded it once.
    const ranked = new Set<string>();

    (async () => {
      // Best-effort: ensure history is loaded so the very first events
      // have something to rank against. Subsequent loadHistory calls
      // (after every send) keep transfersRef fresh.
      if (transfersRef.current.length === 0) await loadHistory();
      if (cancelled) return;

      const { invoke } = await import("@tauri-apps/api/core");
      const { listen } = await import("@tauri-apps/api/event");

      const defaults: string[] = await invoke("watcher_default_dirs").catch(() => []) as string[];
      if (cancelled) return;
      if (defaults.length === 0) {
        console.log("[predictor] no default watch dirs available; predictor idle");
        return;
      }
      const watched: number = await invoke("watcher_set_dirs", { dirs: defaults }).catch(() => 0) as number;
      console.log(`[predictor] watching ${watched} dir(s):`, defaults);

      listenOff = await listen<{ path: string; size: number }>("prestage:candidate", (ev) => {
        const { path, size } = ev.payload || ({} as any);
        if (!path || typeof path !== "string") return;
        // Skip received files (they live under ~/VORP, which the user
        // might also have as a watched location). Prestage'ing files
        // someone just sent US is wasted bandwidth — they're never
        // going back out from this machine.
        if (/[\\/]VORP[\\/]/.test(path)) return;
        // 250 MB cap matches the Rust prestage_upload cap.
        if (!size || size > 250 * 1024 * 1024) return;
        if (ranked.has(path)) return;

        // v0.8.14: short debounce (500 ms) + active-write check at fire
        // time. The 5 s quiet-window used to be conservative for long
        // copies, but in practice most files settle in well under a
        // second; the stability check below catches the rare still-
        // copying case without making every file wait 5 s.
        const existing = debounceTimers.get(path);
        if (existing) clearTimeout(existing);
        const timer = window.setTimeout(async () => {
          debounceTimers.delete(path);
          try {
            const { invoke } = await import("@tauri-apps/api/core");
            // Stability check: read the file size now, wait 300 ms,
            // read again. If it grew, the copy is still in flight — bail
            // and wait for the watcher to re-fire after it settles.
            const sizeA: number = await invoke("get_file_size", { path });
            if (!sizeA || sizeA > 250 * 1024 * 1024) return;
            await new Promise(r => setTimeout(r, 300));
            const sizeB: number = await invoke("get_file_size", { path });
            if (sizeA !== sizeB) return;
          } catch { return; }

          if (ranked.has(path)) return;
          ranked.add(path);
          const candFileName = path.split(/[\\/]/).pop() || "";

          // Eager hold-out gate: by hash-shaped key alone (no recipient).
          // Held files DON'T pre-stage — that's the no-prestage baseline
          // we compare against. The other 95% upload to S3 immediately.
          const key = candidateKey(user?.userId || "anon", `${candFileName}|${size}`, "*eager*");
          const armed = shouldArm(key);

          // Predictor still runs purely for measurement — records which
          // recipient it WOULD have predicted, so we can compute
          // recipient-prediction accuracy after the fact. Doesn't drive
          // any behavior anymore.
          let predictedRecipient = "";
          let predictedScore = 0;
          let predictedSource: "onnx" | "classifier" | "heuristic" | "project" = "heuristic";
          const projectId = inferProjectId(path);
          const projectRecipients = projectId
            ? (projectRecipientsRef.current[projectId] || [])
            : [];
          if (projectRecipients.length > 0) {
            predictedRecipient = projectRecipients[0];
            predictedScore = 1;
            predictedSource = "project";
          } else {
            // Learned-model path first: score every sidecar-known friend
            // through the ONNX head (hashed file emb + learned recipient
            // emb + the same 7 hand features the classifier uses). Null
            // when no model/sidecar, no scorable friend, or the best
            // probability is under threshold — then the classifier /
            // heuristic chain decides, exactly as before.
            let suggestion = null;
            if (onnxLoadedRef.current && onnxMetaRef.current) {
              try {
                const { invoke } = await import("@tauri-apps/api/core");
                suggestion = await onnxTopSuggestion(
                  path, size,
                  transfersRef.current,
                  acceptedFriendIdsRef.current,
                  onnxMetaRef.current,
                  (fileEmb, recipientEmb, handFeatures) =>
                    invoke<number>("onnx_predictor_score", { fileEmb, recipientEmb, handFeatures }),
                );
                if (suggestion) predictedSource = "onnx";
              } catch (e) {
                console.warn("[predictor] ONNX scoring failed, falling back:", e);
                suggestion = null;
              }
            }
            if (!suggestion) {
              suggestion = topSuggestion(
                path, size,
                transfersRef.current,
                acceptedFriendIdsRef.current,
                classifierRef.current,
              );
              if (suggestion) predictedSource = classifierRef.current ? "classifier" : "heuristic";
            }
            if (suggestion) {
              predictedRecipient = suggestion.recipientId;
              predictedScore = suggestion.score;
            }
          }
          logPrediction({
            key, fileName: candFileName, fileSize: size,
            recipientId: predictedRecipient, score: predictedScore,
            source: predictedSource, armed,
          });

          if (!armed) {
            console.log(`[predictor] HELD OUT (measurement) ${candFileName}`);
            return;
          }

          // Recipient-agnostic eager prestage. Goes to S3 ciphertext, no
          // recipient bound until the user clicks Send.
          try {
            await prestageFile(path, key);
            console.log(`[prestage] eager-uploaded ${candFileName}${projectId ? ` (project ${projectId})` : ""}`);
          } catch (e) {
            console.warn(`[prestage] eager upload failed for ${path}:`, e);
          }

          // If the predictor surfaced a likely recipient AND they're
          // online but unwarmed, kick off a warm-up in the background.
          // This used to gate the prestage; now it's purely a connection
          // pre-warm so the click-Send hits the warm path.
          if (predictedRecipient && onlineFriendIdsRef.current.has(predictedRecipient)) {
            establishPersistentPeer(predictedRecipient).catch(() => {});
          }
        }, 500);
        debounceTimers.set(path, timer);
      });
      // Cleanup may have run while we awaited watcher_set_dirs/listen —
      // drop the handler instead of leaking it past logout.
      if (cancelled && listenOff) { listenOff(); listenOff = null; }
    })();

    return () => {
      cancelled = true;
      if (listenOff) listenOff();
      for (const t of debounceTimers.values()) clearTimeout(t);
      debounceTimers.clear();
      ranked.clear();
    };
  }, [user?.userId, loadHistory]);

  /**
   * End-to-end prestage of one file for one recipient: hash → presign →
   * encrypt + PUT → record locally. Idempotent on (sha256, recipientId)
   * via the Rust dedup in `prestage_upload`.
   *
   * v0.7.22 disabled this in favour of an as-yet-unbuilt P2P-direct
   * transport; v0.7.23 turned it back on because the alternative is
   * losing the entire pre-stage win until that transport ships. The
   * privacy posture is now "ciphertext only on S3 with 24 h TTL, key
   * never leaves the sender until release" — same as it was in v0.7.21.
   */
  const prestageFile = useCallback(async (filePath: string, predKey?: string) => {
    const { invoke } = await import("@tauri-apps/api/core");
    const fileSize: number = await invoke("get_file_size", { path: filePath });
    if (!fileSize || fileSize <= 0) return;
    const hash: string = await invoke("prestage_hash_file", { path: filePath });
    const measureKey = predKey ?? `eager:${filePath.split(/[\\/]/).pop()}|${fileSize}`;

    // v0.8.14: recipient-agnostic. We don't know who you'll send this to
    // yet — we just encrypt + upload ciphertext so the bytes are on the
    // wire by the time you click Send. The recipient is chosen at
    // release time via /prewarm/release.
    const existing = await invoke("prestage_get", { sha256: hash });
    if (existing) return;

    const presign = await api("/prewarm/presign", {
      method: "POST",
      body: JSON.stringify({ size: fileSize, sha256: hash }),
    });
    if (!presign.ok) {
      const body = await presign.text().catch(() => "");
      throw new Error(`presign HTTP ${presign.status}: ${body || presign.statusText}`);
    }
    const { uploadUrl, s3Key } = await presign.json();
    await invoke("prestage_upload", {
      filePath, uploadUrl, s3Key, mimeType: null,
    });
    logPrestage({
      key: measureKey, recipientId: "", fileHash: hash,
      bytesSent: fileSize, bytesDeduped: 0,
      route: "s3", ok: true,
    });
  }, []);

  // v0.8.16: eager prestage on file-PICK, not just on watcher events.
  // The v0.8.14 design only fired prestage when a file appeared in a
  // watched folder (Downloads/Desktop/Documents). Most real send flows
  // are "right-click Send via VORP" or drag-onto-friend, where the file
  // is wherever the user keeps it — never touches a watched folder. So
  // the fast path never fired and every send fell through to cold-p2p
  // -> queue. Wiring prestage to selectedFilePath catches the actual
  // picking moment: the bytes start moving the instant you pick a file,
  // before you even choose a recipient.
  useEffect(() => {
    if (!IS_TAURI) return;
    if (!user) return;
    const path = selectedFilePath;
    if (!path) return;
    let cancelled = false;
    (async () => {
      try {
        const { invoke } = await import("@tauri-apps/api/core");
        const size: number = await invoke("get_file_size", { path });
        if (cancelled) return;
        if (!size || size > 250 * 1024 * 1024) return;
        const candFileName = path.split(/[\\/]/).pop() || "";
        const key = candidateKey(user.userId, `${candFileName}|${size}`, "*pick*");
        if (!shouldArm(key)) {
          console.log(`[predictor] HELD OUT (file-pick) ${candFileName}`);
          return;
        }
        console.log(`[prestage] eager-uploading (file-pick): ${candFileName}`);
        await prestageFile(path, key);
        if (cancelled) return;
        console.log(`[prestage] eager-uploaded (file-pick): ${candFileName}`);
      } catch (e) {
        console.warn(`[prestage] eager (file-pick) failed for ${path}:`, e);
      }
    })();
    return () => { cancelled = true; };
  }, [selectedFilePath, user?.userId, prestageFile]);

  /**
   * v0.8.0 foundation: ask a recipient (over WS) which chunks of a file
   * they don't already have in their chunkstore.
   *
   * Returns the manifest + the list of missing chunk hashes. The next
   * slice (v0.8.0-release) will then push only the missing chunks over
   * the warm P2P channel.
   *
   * For now this is testable from devtools:
   *
   *     await window.__VORP_PRESTAGE__.negotiate(friendId, "C:/path/file.zip")
   *
   * If the recipient isn't online or doesn't respond within the timeout,
   * the promise rejects. Foundation slice — no chunks transfer yet.
   */
  const prestageNegotiate = useCallback(async (
    friendId: string,
    filePath: string,
  ): Promise<{ manifest: any; missing: string[]; enc: any }> => {
    const { invoke } = await import("@tauri-apps/api/core");
    const key = new Uint8Array(32);
    const prefix = new Uint8Array(4);
    crypto.getRandomValues(key);
    crypto.getRandomValues(prefix);
    const keyB64 = btoa(String.fromCharCode(...key));
    const noncePrefixB64 = btoa(String.fromCharCode(...prefix));
    const sealedManifest: any = await invoke("p2p_seal_file", {
      filePath,
      keyB64,
      noncePrefixB64,
    });
    const chunkHashes: string[] = sealedManifest.chunks.map((c: any) => c.ctHash);
    const manifest = {
      fileName: sealedManifest.fileName,
      fileSize: sealedManifest.fileSize,
      chunkerVersion: sealedManifest.chunkerVersion,
      chunks: sealedManifest.chunks.map((c: any) => ({ hash: c.ptHash, offset: c.offset, len: c.ptLen })),
    };
    const enc = { key: keyB64, noncePrefix: noncePrefixB64, sealedManifest };
    const ws = flowWsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      throw new Error("signaling WS not connected");
    }
    const queryId = `pq-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const QUERY_TIMEOUT_MS = 10_000;
    const missing: string[] = await new Promise((resolve, reject) => {
      const to = setTimeout(() => {
        prestageQueryPendingRef.current.delete(queryId);
        reject(new Error("prestage chunk-query timeout — recipient didn't respond"));
      }, QUERY_TIMEOUT_MS);
      prestageQueryPendingRef.current.set(queryId, (m) => {
        clearTimeout(to);
        prestageQueryPendingRef.current.delete(queryId);
        resolve(m);
      });
      ws.send(JSON.stringify({
        type: "prestage-chunk-query",
        toUserId: friendId,
        queryId,
        fileName: manifest.fileName,
        fileSize: manifest.fileSize,
        chunkHashes,
      }));
    });
    console.log(`[prestage] negotiate → ${friendId.slice(0, 8)}: ${manifest.fileName} = ${manifest.chunks.length} chunks, ${missing.length} missing (${((1 - missing.length / Math.max(1, manifest.chunks.length)) * 100).toFixed(1)}% dedup)`);
    return { manifest, missing, enc };
  }, []);

  /**
   * v0.8.0-push: receiver-side handler for an inbound "prestage" data
   * channel. Sender opens this on the existing warm RTCPeerConnection
   * and streams missing chunks one at a time. Each chunk arrives as
   * one JSON header frame followed by N binary fragments (16 KB max
   * per WebRTC message). When the accumulated bytes reach the declared
   * len, we hash-verify via chunk_put and reset for the next chunk.
   *
   * Frame format:
   *   header  (string JSON): { type: "chunk", hash, len }
   *   body    (binary):       len-byte payload, possibly across many
   *                           sub-frames
   *   end     (string JSON): { type: "done" }
   *
   * On any error (bad framing, hash mismatch), we close the channel.
   * Sender can re-open and retry on the next negotiation cycle —
   * partial chunks are wasted bandwidth but never corrupt the store.
   */
  const handlePrestageChannel = useCallback((dc: RTCDataChannel, fromUserId: string) => {
    let currentHash: string | null = null;
    let expectedLen = 0;
    let received: Uint8Array[] = [];
    let receivedBytes = 0;
    let storedCount = 0;

    dc.onmessage = async (e) => {
      try {
        if (typeof e.data === "string") {
          const msg = JSON.parse(e.data);
          if (msg.type === "chunk") {
            currentHash = String(msg.hash);
            expectedLen = Number(msg.len);
            received = [];
            receivedBytes = 0;
          } else if (msg.type === "done") {
            console.log(`[prestage] channel done from ${fromUserId.slice(0, 8)}; stored ${storedCount} chunks`);
            dc.close();
          }
          return;
        }
        // Binary fragment.
        const frag = new Uint8Array(e.data as ArrayBuffer);
        received.push(frag);
        receivedBytes += frag.byteLength;
        if (!currentHash) {
          // Fragment with no header in effect — drop instead of
          // accumulating unbounded memory.
          received = []; receivedBytes = 0;
          return;
        }
        if (receivedBytes >= expectedLen) {
          // Reassemble and snapshot + reset state SYNCHRONOUSLY. The
          // handler is async: the next chunk's header/fragments can be
          // dispatched while we await chunk_put below, and resetting
          // after the await used to wipe the next chunk's progress (and
          // pair these bytes with the next chunk's hash).
          const hash = currentHash;
          const combined = new Uint8Array(receivedBytes);
          let off = 0;
          for (const f of received) { combined.set(f, off); off += f.byteLength; }
          const exact = combined.subarray(0, expectedLen);
          currentHash = null;
          received = [];
          receivedBytes = 0;
          const { invoke } = await import("@tauri-apps/api/core");
          await invoke("chunk_put", exact, {
            headers: { "x-vorp-chunk-hash": hash },
          } as any);
          storedCount++;
        }
      } catch (err) {
        console.warn("[prestage] receive failed, closing channel:", err);
        try { dc.close(); } catch {}
      }
    };
    dc.onclose = () => { /* nothing to do */ };
    dc.onerror = (e) => console.warn("[prestage] channel error:", e);
  }, []);

  /**
   * v0.8.0-push: sender-side push. Given the result of prestageNegotiate
   * (manifest + missing-list), open a "prestage" data channel on the
   * warm peer's RTCPeerConnection and stream the missing chunks. Reads
   * each chunk's bytes from the source file via read_file_range (no
   * full-file load into memory).
   *
   * Fragments at 16 KB per WebRTC message (WebRTC default limit).
   * Backpressures off the channel's bufferedAmount to avoid drowning
   * the recipient — 64 MB high-water, drop into a small wait when
   * exceeded.
   *
   * Returns the number of chunks actually pushed. Foundation: no
   * persistent record yet — release-flow slice (next) adds the
   * sender-side manifest store.
   */
  const prestagePush = useCallback(async (
    friendId: string,
    filePath: string,
    manifest: any,
    missing: string[],
    enc?: any,
  ): Promise<number> => {
    const warm = persistentPeersRef.current.get(friendId);
    if (!warm || warm.state !== "open") throw new Error("no warm channel to friend");
    const dc = warm.pc.createDataChannel("prestage", { ordered: true });
    await new Promise<void>((resolve, reject) => {
      const to = setTimeout(() => reject(new Error("prestage channel open timeout")), 5000);
      dc.onopen = () => { clearTimeout(to); resolve(); };
      dc.onerror = (e) => { clearTimeout(to); reject(e as any); };
    });

    const { invoke } = await import("@tauri-apps/api/core");
    const missingSet = new Set(missing);
    const FRAME = 16 * 1024;
    const HIGH_WATER = 64 * 1024 * 1024;
    let pushed = 0;

    const pushChunks = enc?.sealedManifest?.chunks ?? manifest.chunks;
    for (const chunk of pushChunks) {
      const wireHash = enc ? chunk.ctHash : chunk.hash;
      if (!missingSet.has(wireHash)) continue;
      // Preemption gate: this push is speculative. If a real send to
      // this recipient is in flight (or our channel is backed up),
      // yield until the pipe is free. Per-chunk granularity — no
      // mid-chunk preemption. Keeps wrong guesses from harming real
      // sends, which is the contention metric we're measuring.
      await waitForSpeculativeSlot(friendId, dc);
      // Sealed chunks come from our chunkstore (ciphertext); legacy reads source bytes.
      const resp: any = enc
        ? await invoke("chunk_get", { hash: wireHash })
        : await invoke("read_file_range", { path: filePath, offset: chunk.offset, len: chunk.len });
      const bytes = resp instanceof Uint8Array ? resp : new Uint8Array(resp);
      // Send header.
      dc.send(JSON.stringify({ type: "chunk", hash: wireHash, len: bytes.byteLength }));
      // Send body in WebRTC-sized frames with backpressure.
      for (let off = 0; off < bytes.byteLength; off += FRAME) {
        while (dc.bufferedAmount > HIGH_WATER) {
          await new Promise(r => setTimeout(r, 25));
        }
        dc.send(bytes.subarray(off, Math.min(off + FRAME, bytes.byteLength)));
      }
      pushed++;
    }
    // Drain buffer before signalling done so the receiver actually gets
    // all the bytes before closing.
    while (dc.bufferedAmount > 0) {
      await new Promise(r => setTimeout(r, 25));
    }
    dc.send(JSON.stringify({ type: "done" }));
    // Let the receiver's done-handler close gracefully.
    setTimeout(() => { try { dc.close(); } catch {} }, 500);

    // Persist the manifest so a later click-Send can find it. file_hash
    // is the blake3 of the file's full content (same algo as the S3
    // prestage cache's sha256 field — keeps the lookup key stable
    // across send paths). If hashing fails we still return success on
    // the push itself; the file just won't be discoverable at release
    // time and the user falls through to the regular send paths.
    try {
      const fileHash: string = await invoke("prestage_hash_file", { path: filePath });
      await invoke("p2p_prestage_record", {
        fileHash,
        manifest,
        mimeType: null,
        chunksPushed: pushed,
        enc: enc ?? null,
        // Remember who actually got the chunks: a release must only go to them.
        recipientId: friendId,
      });
      console.log(`[prestage] pushed ${pushed}/${manifest.chunks.length} chunks → ${friendId.slice(0, 8)} (recorded${enc ? ", sealed" : ""})`);
    } catch (e) {
      console.warn("[prestage] push completed but record-save failed:", e);
    }
    return pushed;
  }, []);

  // Expose prestage helpers on window so we can probe from devtools
  // without wiring real UI yet. Foundation slice — gone in v0.8.0-release
  // once the predictor invokes the full flow internally.
  useEffect(() => {
    (window as any).__VORP_PRESTAGE__ = {
      negotiate: prestageNegotiate,
      push: prestagePush,
      // One-shot helper: negotiate THEN push. Returns the manifest +
      // count so caller can store it for the eventual release.
      run: async (friendId: string, filePath: string) => {
        const { manifest, missing, enc } = await prestageNegotiate(friendId, filePath);
        const pushed = await prestagePush(friendId, filePath, manifest, missing, enc);
        return { manifest, missing, pushed };
      },
    };
    return () => { delete (window as any).__VORP_PRESTAGE__; };
  }, [prestageNegotiate, prestagePush]);

  // ─── v0.8.2 Peer mesh — query layer ─────────────────────────────
  // Used at assembly time (and proactively by the predictor) to learn
  // which of the user's online friends already hold the chunks needed
  // for a file. Multi-source fetch is v0.8.3 — this slice ships the
  // discovery protocol only so it can be tested + measured.

  const meshQueryPendingRef = useRef<Map<string, (present: boolean[]) => void>>(new Map());

  /**
   * Ask N online friends in parallel which of the given chunk hashes
   * each one has. Returns a Map<friendId, presentBitmap>. Friends who
   * don't respond within MESH_TIMEOUT_MS get an empty bitmap (treated
   * as "don't have any") and the call still resolves.
   *
   * Cheap — the worker just relays. Recipient's chunks_have lookup is
   * O(1) per hash via the in-memory index.
   */
  const MESH_QUERY_TIMEOUT_MS = 4000;
  const meshQueryChunks = useCallback(async (
    friendIds: string[],
    hashes: string[],
  ): Promise<Map<string, boolean[]>> => {
    const ws = flowWsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      throw new Error("signaling WS not connected");
    }
    const results = new Map<string, boolean[]>();
    const empty = new Array(hashes.length).fill(false);
    await Promise.all(friendIds.map(friendId => new Promise<void>((resolve) => {
      // Skip offline + self.
      if (!onlineFriendIdsRef.current.has(friendId)) {
        results.set(friendId, empty.slice());
        resolve();
        return;
      }
      const queryId = `mq-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const to = setTimeout(() => {
        meshQueryPendingRef.current.delete(queryId);
        results.set(friendId, empty.slice());
        resolve();
      }, MESH_QUERY_TIMEOUT_MS);
      meshQueryPendingRef.current.set(queryId, (present) => {
        clearTimeout(to);
        meshQueryPendingRef.current.delete(queryId);
        results.set(friendId, present);
        resolve();
      });
      ws.send(JSON.stringify({
        type: "mesh-chunk-query",
        toUserId: friendId,
        queryId,
        hashes,
      }));
    })));
    return results;
  }, []);

  useEffect(() => {
    (window as any).__VORP_MESH__ = {
      query: meshQueryChunks,
    };
    return () => { delete (window as any).__VORP_MESH__; };
  }, [meshQueryChunks]);

  // v0.8.6: bandit observability surface. Stats accumulate in
  // localStorage; thompsonPick will route the first transport attempt
  // in a later slice. The window helper is for testing the math.
  useEffect(() => {
    (window as any).__VORP_BANDIT__ = {
      stats: () => getTransportStats(),
      record: (peerId: string, path: any, status: "delivered" | "failed", wallClockMs: number) =>
        recordTransportOutcome(peerId, path, status, wallClockMs),
      pick: (peerId: string, eligibleArms: any[]) => {
        const stats = getTransportStats()[peerId] || {};
        return transportThompsonPick(stats, eligibleArms);
      },
    };
    return () => { delete (window as any).__VORP_BANDIT__; };
  }, []);

  // v0.8.8: automatic bandit recording. Subscribe to the transfer log;
  // when a SEND entry reaches a terminal state (delivered/failed),
  // record its (recipientId, path, outcome, wall-clock) into the
  // bandit's per-peer Beta stats. Centralised here rather than at the
  // ~6 transferDelivered/Failed call sites — one subscriber, no
  // scattered edits. Each entry recorded exactly once (recordedIdsRef
  // dedups across the many stage-update emissions). peer-username →
  // friendId via the friends list (usernames are unique in VORP).
  const banditRecordedIdsRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    const unsub = subscribeTransferLog(() => {
      const entries = getTransferLog();
      for (const e of entries) {
        if (e.direction !== "send") continue;
        if (e.status !== "delivered" && e.status !== "failed") continue;
        if (banditRecordedIdsRef.current.has(e.id)) continue;
        // Map recipient username → friendId.
        const friend = friendsRef.current.find(f => f.username === e.peer);
        if (!friend) continue; // can't key the bandit without an id
        banditRecordedIdsRef.current.add(e.id);
        const wallMs = e.endedTs && e.ts ? Math.max(0, e.endedTs - e.ts) : 0;
        recordTransportOutcome(friend.friendId, e.path, e.status as "delivered" | "failed", wallMs);
      }
    });
    return unsub;
  }, []);

  // Sender's queue items still waiting to be picked up. status "pending" =
  // uploaded, recipient hasn't received yet (still unsendable). When the
  // recipient accepts, the row is deleted server-side, so it drops off this
  // list = received. Drives the "Waiting to be received" section in Activity.
  const [sentQueue, setSentQueue] = useState<any[]>([]);
  const loadSentQueue = useCallback(async () => {
    try {
      const res = await api("/queue/sent");
      if (!res.ok) return;
      const data = await res.json();
      setSentQueue(Array.isArray(data.items) ? data.items.filter((i: any) => i.status === "pending" || i.status === "uploading") : []);
    } catch {}
  }, []);

  // Unsend — retract a file the recipient hasn't picked up yet.
  const handleUnsend = useCallback(async (queueId: string, recipientId: string, fileName: string) => {
    try {
      const res = await api(`/queue/${queueId}/unsend`, { method: "POST", body: JSON.stringify({ recipientId }) });
      if (!res.ok) { showToast("Couldn't unsend"); return; }
      setSentQueue(prev => prev.filter(i => i.queueId !== queueId));
      showToast(`Unsent ${fileName}`);
    } catch { showToast("Couldn't unsend"); }
  }, [showToast]);

  // Clear ALL history (asks first), and delete a single entry.
  const clearHistory = useCallback(() => {
    askToast("Clear your whole transfer history?", async () => {
      try {
        await api("/transfers", { method: "DELETE" });
        setTransfers([]);
        showToast("History cleared");
      } catch { showToast("Couldn't clear history"); }
    });
  }, [askToast, showToast]);

  const deleteHistoryEntry = useCallback(async (transferId: string) => {
    setTransfers(prev => prev.filter(t => t.transferId !== transferId));
    try { await api(`/transfers/${transferId}`, { method: "DELETE" }); }
    catch { showToast("Couldn't remove entry"); }
  }, [showToast]);

  // Preload all core data as soon as user is authenticated (runs during
  // splash on Tauri). dataLoaded gates the splash dismissal so the user
  // sees populated UI on first paint, not skeletons.
  useEffect(() => {
    if (!user) { setDataLoaded(false); return; }
    let cancelled = false;
    // Safety net: any single loadX call that hangs (e.g. one API endpoint
    // 502s and never sends the response stream end) would otherwise keep
    // dataLoaded false forever → splash stuck. 15 s is comfortably longer
    // than any healthy round-trip but short enough that a real hang
    // doesn't strand the user. The individual loadX calls still resolve
    // later and update their state — we just stop blocking the splash.
    const safetyTimer = setTimeout(() => {
      if (cancelled) return;
      console.warn("[boot] data preload >15s, forcing splash to dismiss");
      setDataLoaded(true);
    }, 15000);
    Promise.all([loadFriends(), loadQueue(), loadStorage(), loadHistory()])
      .finally(() => {
        clearTimeout(safetyTimer);
        if (!cancelled) setDataLoaded(true);
      });
    return () => { cancelled = true; clearTimeout(safetyTimer); };
  }, [user?.userId]);

  // Background queue poll — a safety net for files that land in the queue
  // (right-click sends, queued fallbacks) when the recipient is idle on a
  // static view. Real-time delivery does NOT depend on this: the WS
  // `queue-incoming-notify` push fires immediate 2/8/20 s polls the moment a
  // file is actually incoming. So this interval only catches notifications
  // missed while the WS was down.
  //
  // v0.7.1: widened 20 s → 120 s to cut Netlify function invocations (the
  // account hit its monthly function cap). Each idle user was generating
  // ~4,300 GET /queue calls/day at 20 s; 120 s drops that ~6×. Revisit once
  // the API is on Cloudflare Workers (100k req/day free tier).
  const QUEUE_POLL_MS = 120_000;
  useEffect(() => {
    if (!user) return;
    // While the window is hidden (tray), poll 5× less often: the WS push
    // still delivers in real time; this is only the missed-notify net.
    let lastPoll = Date.now();
    const id = window.setInterval(() => {
      if (document.hidden && Date.now() - lastPoll < QUEUE_POLL_MS * 5) return;
      lastPoll = Date.now();
      loadQueue();
    }, QUEUE_POLL_MS);
    const onVis = () => { if (!document.hidden && Date.now() - lastPoll > QUEUE_POLL_MS) { lastPoll = Date.now(); loadQueue(); } };
    document.addEventListener("visibilitychange", onVis);
    return () => { clearInterval(id); document.removeEventListener("visibilitychange", onVis); };
  }, [user?.userId]);

  useEffect(() => {
    if (!user) return;
    if (view === "home") { loadFriends(); loadQueue(); loadStorage(); loadHistory(); }
    if (view === "friends" || view === "connections" || view === "send" || view === "settings") loadFriends();
    if (view !== "settings") setSettingsSubview("");
    if (view === "settings") loadBlockedUsers();
    if (view === "settings" && IS_TAURI_EARLY) {
      // Load the current receive folder path so the Preferences subview
      // can render it. Cheap call — just reads a file or returns the
      // default ~/VORP path. Re-runs whenever the user enters Settings.
      import("@tauri-apps/api/core").then(({ invoke }) => {
        invoke<string>("get_receive_folder")
          .then(p => setReceiveFolderPath(p))
          .catch(e => console.warn("[settings] get_receive_folder failed:", e));
      });
    }
    if (view === "inbox") loadQueue();
    if (view === "vault") { loadStorage(); loadFriends(); setVaultSelected(new Set()); setVaultMenuOpen(null); setCurrentFolder(""); setFolderPath([]); }
    if (view === "history" || view === "activity") { loadHistory(); loadSentQueue(); refreshOutbox(); }
    if (view === "friends") loadFriends();
  }, [view, user]);

  const goHome = useCallback(() => setView("home"), []);

  // ---- Auth ----
  const openAuth = (mode: AuthMode) => {
    setAuthMode(mode);
    setAuthEmail(""); setAuthUsername(""); setAuthPassword(""); setAuthError("");
    setAuthOtpMode(null); setOtpCodeSent(false); setAuthOtp("");
    setRegisterStep("request"); setRegisterToken("");
    setTwoFactorPending(null); setTwoFactorCode(""); setUseBackupCode(false);
  };

  const handleVerifyTwoFactor = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!twoFactorPending) return;
    setAuthError(""); setAuthLoading(true);
    try {
      const res = await fetch(`${API_URL}/auth/2fa/verify-login`, {
        method: "POST", cache: "no-store", signal: AbortSignal.timeout(15_000),
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ pendingToken: twoFactorPending.pendingToken, code: twoFactorCode }),
      });
      const data = await res.json();
      if (!res.ok) { setAuthError(data.error || "Wrong code"); setAuthLoading(false); return; }
      localStorage.setItem("vorp_token", data.token);
      if (IS_TAURI_EARLY) (window as any).__TAURI_INTERNALS__?.invoke("set_shared_token", { token: data.token }).catch(() => {});
      setUser(data.user);
      setAuthMode(null);
      setTwoFactorPending(null); setTwoFactorCode(""); setUseBackupCode(false);
      identifyUser(data.user.userId, { email: data.user.email, username: data.user.username });
      track("user_signed_in", { via: "totp" });
    } catch (err: any) {
      setAuthError(friendlyAuthError(err));
    }
    setAuthLoading(false);
  };

  // handleWaitlist removed

  const handleAuth = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthError(""); setAuthLoading(true);
    try {
      if (authMode === "register") {
        if (registerStep === "request") {
          if (!authEmail) { setAuthError("Email required"); setAuthLoading(false); return; }
          const res = await fetch(`${API_URL}/auth/otp/request`, {
            method: "POST", cache: "no-store", signal: AbortSignal.timeout(15_000),
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ email: authEmail, purpose: "register" }),
          });
          const data = await res.json();
          if (!res.ok) { setAuthError(data.error || "Couldn't send code"); setAuthLoading(false); return; }
          if (!data.regToken) { setAuthError("Server didn't return a verification token"); setAuthLoading(false); return; }
          setRegisterToken(data.regToken);
          setRegisterStep("verify");
          setAuthOtp("");
          setAuthLoading(false);
          return;
        }
        // verify step — submit all four fields together
        if (!authEmail || !authUsername || !authPassword || !authOtp) { setAuthError("All fields are required"); setAuthLoading(false); return; }
        if (authPassword.length < 8) { setAuthError("Password must be at least 8 characters"); setAuthLoading(false); return; }
        const res = await fetch(`${API_URL}/auth/register`, {
          method: "POST", cache: "no-store", signal: AbortSignal.timeout(15_000),
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ email: authEmail, username: authUsername, password: authPassword, otp: authOtp, regToken: registerToken }),
        });
        const data = await res.json();
        if (!res.ok) { setAuthError(data.error || "Registration failed"); setAuthLoading(false); return; }
        localStorage.setItem("vorp_token", data.token);
        if (IS_TAURI_EARLY) (window as any).__TAURI_INTERNALS__?.invoke("set_shared_token", { token: data.token }).catch(() => {});
        setUser(data.user);
        setAuthMode(null);
        setRegisterStep("request"); setRegisterToken(""); setAuthOtp("");
        identifyUser(data.user.userId, { email: data.user.email, username: data.user.username });
        track("user_signed_up", { via: viralSource() });
        // Viral attribution — landed via a drop link then created an account
        if (viralSource()) track("viral_invite_signup", { code: viralSource() });
      } else {
        if (!authEmail || !authPassword) { setAuthError("Email and password required"); setAuthLoading(false); return; }
        const res = await fetch(`${API_URL}/auth/login`, {
          method: "POST", cache: "no-store", signal: AbortSignal.timeout(15_000),
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ email: authEmail, password: authPassword }),
        });
        const data = await res.json();
        if (!res.ok) { setAuthError(data.error || "Login failed"); setAuthLoading(false); return; }
        // 2FA gate. Password was correct but the user has TOTP on —
        // swap to the code prompt and stash the pending token. No
        // JWT is set yet; that happens on successful verify.
        if (data.requires2fa) {
          setTwoFactorPending({ pendingToken: data.pendingToken });
          setTwoFactorCode("");
          setUseBackupCode(false);
          setAuthLoading(false);
          return;
        }
        localStorage.setItem("vorp_token", data.token);
        if (IS_TAURI_EARLY) (window as any).__TAURI_INTERNALS__?.invoke("set_shared_token", { token: data.token }).catch(() => {});
        setUser(data.user);
        setAuthMode(null);
        identifyUser(data.user.userId, { email: data.user.email, username: data.user.username });
        track("user_signed_in");
        // Offer to save a passkey after a successful password sign-in.
        // Skip when the user already has one and skip permanently if
        // they've dismissed before.
        maybeOfferPasskey();
      }
    } catch (err: any) {
      setAuthError(friendlyAuthError(err));
      console.error("[Auth] login/register error:", err, "API_URL:", API_URL);
    }
    setAuthLoading(false);
  };

  // ---- Passkeys ----
  // Browser-based ceremony, hosted at projectvorp.com/auth/passkey-*.
  // Desktop opens the page in the system browser, ceremony runs there
  // (so WebAuthn's RP-ID match works), and the result returns via a
  // vorp://auth/passkey-callback URL caught by tauri-plugin-deep-link
  // (see lib.rs setup).
  const passkeyNonceRef = useRef<{ value: string; exp: number } | null>(null);
  // One random nonce per passkey flow (login or enroll), valid 5 min. The
  // hosted page echoes it in the vorp://auth/passkey-callback fragment.
  const newPasskeyNonce = () => {
    const bytes = new Uint8Array(24);
    crypto.getRandomValues(bytes);
    const nonce = Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
    passkeyNonceRef.current = { value: nonce, exp: Date.now() + 5 * 60_000 };
    return nonce;
  };
  // Latest signed-in user for the []-deps deep-link listener below.
  const userRef = useRef(user);
  userRef.current = user;
  const maybeOfferPasskey = async () => {
    if (!IS_TAURI) return;
    if (localStorage.getItem("vorp_passkey_dismissed") === "1") return;
    try {
      const res = await api("/auth/passkey/status");
      if (res.ok) {
        const data = await res.json();
        if ((data.count || 0) > 0) return;
      }
    } catch { /* show anyway on network error */ }
    setPasskeyOffer(true);
  };

  const openPasskeyEnroll = async () => {
    setPasskeyOffer(false);
    setPasskeyMsg("");
    const token = localStorage.getItem("vorp_token") || "";
    if (!token) { setPasskeyMsg("Sign in first."); return; }
    const nonce = newPasskeyNonce();
    // Nonce in the query, token in the fragment (the page echoes the nonce back).
    const url = `https://projectvorp.com/auth/passkey-register.html?nonce=${nonce}#token=${encodeURIComponent(token)}`;
    try {
      const { open } = await import("@tauri-apps/plugin-shell");
      await open(url);
    } catch (e) {
      console.warn("[passkey] could not open enrollment URL:", e);
      window.open(url, "_blank");
    }
  };

  const openPasskeyLogin = async () => {
    // Login-CSRF guard: a one-time nonce (5 min) that the hosted page must
    // echo back in the vorp://auth/passkey-callback fragment. A callback
    // carrying a token but no matching nonce is ignored.
    const nonce = newPasskeyNonce();
    const url = `https://projectvorp.com/auth/passkey-login.html?nonce=${nonce}`;
    try {
      const { open } = await import("@tauri-apps/plugin-shell");
      await open(url);
    } catch (e) {
      console.warn("[passkey] could not open login URL:", e);
      window.open(url, "_blank");
    }
  };

  // Deep-link callback from the hosted passkey pages. URL shape:
  //   vorp://auth/passkey-callback?status=ok
  //   vorp://auth/passkey-callback#status=ok&token=<JWT>   (login)
  //   vorp://auth/passkey-callback?status=cancel
  useEffect(() => {
    if (!IS_TAURI) return;
    let off: (() => void) | null = null;
    let offDisposed = false; // listen() resolves async; don't leak if cleaned up first
    import("@tauri-apps/api/event").then(({ listen }) => {
      listen<string>("deep-link", (e) => {
        const raw = e.payload;
        if (!raw.startsWith("vorp://auth/passkey-callback")) return;
        // Pull both query and fragment so we don't care which the
        // caller used — login token comes via fragment, enrollment
        // status via query.
        const tail = raw.replace("vorp://auth/passkey-callback", "");
        const cleaned = tail.replace(/^[?#]/, "");
        // Some shells decode URLs to "vorp:auth/..."; normalize.
        const params = new URLSearchParams(cleaned);
        const status = params.get("status");
        const token = params.get("token");
        // Every callback must answer a flow WE started (login-CSRF guard).
        const expectedNonce = passkeyNonceRef.current;
        const gotNonce = params.get("nonce") || "";
        if (!expectedNonce || Date.now() > expectedNonce.exp || gotNonce !== expectedNonce.value) {
          console.warn("[passkey] ignored callback with missing/stale nonce");
          return;
        }
        passkeyNonceRef.current = null; // one-shot
        if (status !== "ok") {
          if (status === "cancel") setPasskeyMsg("Passkey setup cancelled.");
          else setPasskeyMsg("Passkey flow finished without success.");
          return;
        }
        if (token) {
          // Login flow (nonce already verified above).
          (async () => {
            try {
              // Validate the token BEFORE storing it, so a bad one never
              // replaces a working session.
              const r = await fetch(`${API_URL}/auth/me`, { cache: "no-store", headers: { "Authorization": `Bearer ${token}` } });
              const u = r.ok ? await r.json() : null;
              if (!u?.userId) { setPasskeyMsg("Passkey sign-in failed. Try again."); return; }
              const cur = userRef.current;
              if (cur && cur.userId !== u.userId) {
                let ok = false;
                try {
                  const { ask } = await import("@tauri-apps/plugin-dialog");
                  ok = await ask(`You're signed in as ${cur.username}. Switch to ${u.username}?`, { title: "VORP", kind: "warning" });
                } catch { ok = window.confirm(`You're signed in as ${cur.username}. Switch to ${u.username}?`); }
                if (!ok) return;
              }
              localStorage.setItem("vorp_token", token);
              if (IS_TAURI_EARLY) (window as any).__TAURI_INTERNALS__?.invoke("set_shared_token", { token }).catch(() => {});
              setUser(u); setAuthMode(null);
              identifyUser(u.userId, { email: u.email, username: u.username });
              track("user_signed_in", { via: "passkey" });
            } catch (e) { console.warn("[passkey] /auth/me failed:", e); }
          })();
        } else {
          // Enrollment flow — already authenticated, just confirm.
          setPasskeyMsg("Passkey saved. You can sign in with it next time.");
        }
      }).then(unl => { if (offDisposed) unl(); else off = unl; });
    });
    return () => { offDisposed = true; if (off) off(); };
  }, []);

  // ---- OTP (email code) sign-in + password reset ----
  // Server-side: routes/accounts.ts. The request endpoint always returns
  // ok:true to avoid leaking which emails exist; the verify endpoints
  // return a token / success only when the code matches.
  const handleOtpRequest = async () => {
    if (!authEmail || !authOtpMode) return;
    setAuthError(""); setAuthLoading(true);
    try {
      const res = await fetch(`${API_URL}/auth/otp/request`, {
        method: "POST", cache: "no-store", signal: AbortSignal.timeout(15_000),
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: authEmail, purpose: authOtpMode }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setAuthError(data.error || "Couldn't send code. Try again.");
      } else {
        setOtpCodeSent(true);
        setAuthOtp("");
      }
    } catch (err: any) {
      setAuthError(err?.message || "Couldn't reach the server. Try again.");
    }
    setAuthLoading(false);
  };

  const handleOtpVerify = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!authOtpMode) return;
    setAuthError(""); setAuthLoading(true);
    try {
      if (authOtpMode === "login") {
        if (!authEmail || !authOtp) { setAuthError("Enter the 6-digit code"); setAuthLoading(false); return; }
        const res = await fetch(`${API_URL}/auth/otp/verify-login`, {
          method: "POST", cache: "no-store", signal: AbortSignal.timeout(15_000),
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ email: authEmail, otp: authOtp }),
        });
        const data = await res.json();
        if (!res.ok) { setAuthError(data.error || "Invalid code"); setAuthLoading(false); return; }
        localStorage.setItem("vorp_token", data.token);
        if (IS_TAURI_EARLY) (window as any).__TAURI_INTERNALS__?.invoke("set_shared_token", { token: data.token }).catch(() => {});
        setUser(data.user);
        setAuthMode(null);
        setAuthOtpMode(null); setOtpCodeSent(false); setAuthOtp("");
        identifyUser(data.user.userId, { email: data.user.email, username: data.user.username });
        track("user_signed_in", { via: "otp" });
      } else {
        if (!authEmail || !authOtp || !authPassword) { setAuthError("Code and new password required"); setAuthLoading(false); return; }
        if (authPassword.length < 8) { setAuthError("Password must be at least 8 characters"); setAuthLoading(false); return; }
        const res = await fetch(`${API_URL}/auth/otp/verify-reset`, {
          method: "POST", cache: "no-store", signal: AbortSignal.timeout(15_000),
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ email: authEmail, otp: authOtp, newPassword: authPassword }),
        });
        const data = await res.json();
        if (!res.ok) { setAuthError(data.error || "Couldn't reset password"); setAuthLoading(false); return; }
        // Reset succeeded — drop back to the password sign-in form with
        // the email already filled so the user just types the new password.
        setAuthOtpMode(null); setOtpCodeSent(false); setAuthOtp(""); setAuthPassword("");
        setAuthError("Password reset. Sign in with your new password.");
        track("password_reset");
      }
    } catch (err: any) {
      setAuthError(friendlyAuthError(err));
    }
    setAuthLoading(false);
  };

  const handleLogout = () => {
    track("user_signed_out");
    resetAnalytics();
    localStorage.removeItem("vorp_token");
    if (IS_TAURI_EARLY) (window as any).__TAURI_INTERNALS__?.invoke("set_shared_token", { token: "" }).catch(() => {});
    // Clear in-memory auth form state so the next person on this
    // machine doesn't see the previous user's email + masked-but-present
    // password pre-filled when the auth screen renders. The form values
    // were leaking via React state across logout — only the token was
    // being cleared.
    setAuthEmail("");
    setAuthUsername("");
    setAuthPassword("");
    setAuthError("");
    setAuthMode(null);
    // Drop the previous account's data. friendsRef in particular is read
    // by the signaling WS onopen to build the `register` friendIds list —
    // if it still held user A's friends, signing in as user B registered
    // B with A's friend list (presence leak + warm peers to A's friends)
    // until /friends came back.
    for (const fid of Array.from(persistentPeersRef.current.keys())) {
      try { teardownPersistentPeer(fid, "logout"); } catch {}
    }
    // The shared terminal and workspaces belong to the signed-out account:
    // end the terminal (friends who could type lose access) and close
    // workspaces so the next person on this machine can't use them.
    endTermSession().catch(e => console.warn("[logout] endTermSession failed:", e));
    // TURN creds were issued to this account.
    _turnServers = null; _turnFetchedAt = 0;
    setTermInvite(null);
    setWorkspacesOpen(false);
    friendsRef.current = [];
    setFriends([]);
    setQueueItems([]);
    setTransfers([]);
    setStorageFiles([]);
    setOnlineFriendIds(new Set());
    setIncomingFlow(null);
    notifiedQueueIdsRef.current.clear();
    notifiedFolderIdsRef.current.clear();
    downloadedQueueIdsRef.current.clear();
    queueFirstLoadRef.current = true;
    trayDotRef.current = null;
    if (IS_TAURI_EARLY) {
      (window as any).__TAURI_INTERNALS__?.invoke("set_tray_dot", { dot: false }).catch(() => {});
      (window as any).__TAURI_INTERNALS__?.invoke("set_taskbar_overlay", { count: 0 }).catch(() => {});
    }
    setUser(null);
    setView("home");
  };

  // ---- Send (Drop) ----
  // v0.8.17: under Tauri, use the native open dialog so we get the
  // real disk PATH back — which makes the eager-prestage-on-pick path
  // actually fire for the in-app picker. The HTML5 <input type="file">
  // hands us a File object with no path, which is why prestage never
  // kicked in for picks via this button. Web build still falls back to
  // the HTML input.
  const handlePickFile = async () => {
    if (!IS_TAURI) { fileInputRef.current?.click(); return; }
    try {
      const { open } = await import("@tauri-apps/plugin-dialog");
      const picked = await open({ multiple: false, directory: false });
      if (!picked || typeof picked !== "string") return;
      const { invoke } = await import("@tauri-apps/api/core");
      const size: number = await invoke("get_file_size", { path: picked });
      const name = picked.split(/[\\/]/).pop() || "file";
      // v0.8.18: only load bytes into JS for files small enough that
      // it's safe. For larger files, construct a placeholder File and
      // rely on path-based streaming in sendFileToFriend (Rust
      // upload_file_part_put reads each chunk from disk and PUTs
      // directly to S3, never touching the JS heap). The size getter
      // is overridden so the UI shows the real number.
      const STREAM_THRESHOLD_BYTES = 100 * 1024 * 1024;
      let f: File;
      if (size <= STREAM_THRESHOLD_BYTES) {
        const bytes: number[] = await invoke("read_file_bytes", { path: picked });
        f = new File([new Uint8Array(bytes)], name);
      } else {
        f = new File([new Uint8Array(0)], name);
        try {
          Object.defineProperty(f, "size", { value: size, configurable: true, writable: false });
        } catch (e) {
          console.warn("[picker] could not override File.size on placeholder:", e);
        }
      }
      setSelectedFile(f);
      setSelectedFilePath(picked);
      setSendFileName(name);
      setSendNote("");
    } catch (e) {
      console.warn("[picker] native dialog failed, falling back to HTML input:", e);
      fileInputRef.current?.click();
    }
  };

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) { setSelectedFile(file); setSelectedFilePath(null); setSendFileName(file.name); setSendNote(""); }
  };

  // ---- Friends ----
  const handleSearch = async () => {
    if (!searchQuery.trim()) return;
    try {
      const res = await api(`/auth/search/${encodeURIComponent(searchQuery.trim())}`);
      const data = await res.json();
      const all = data.users ?? (data.user ? [data.user] : []);
      setSearchResults(all);
    } catch { setSearchResults([]); }
  };

  // Debounced global search — fires as the user types in the sidebar
  // Searches by username OR email across all registered users.
  useEffect(() => {
    const q = searchQuery.trim();
    if (q.length < 2) { setSearchResults([]); return; }
    const timer = setTimeout(async () => {
      try {
        const res = await api(`/auth/search/${encodeURIComponent(q)}`);
        const data = await res.json();
        setSearchResults(data.users ?? (data.user ? [data.user] : []));
      } catch { setSearchResults([]); }
    }, 250);
    return () => clearTimeout(timer);
  }, [searchQuery]);

  const handleFriendRequest = async (username: string, userId?: string) => {
    try {
      setFriendMsg("Request sent!");
      // Optimistically insert a friend record with status "outgoing"
      // so the search-row button flips from "Add" → "Cancel"
      // immediately instead of waiting for the API + loadFriends
      // round-trip (which is what made it feel laggy). userId is
      // optional because some call-sites only know the username; if
      // missing we skip the optimistic update and just rely on the
      // post-request refetch.
      if (userId) {
        setFriends(prev => prev.some(f => f.friendId === userId)
          ? prev
          : [...prev, { friendId: userId, username, tag: "", status: "outgoing", pinned: false }]);
      }
      setTimeout(() => setFriendMsg(""), 2000);
      await api("/friends/request", { method: "POST", body: JSON.stringify({ username }) });
      loadFriends();
      // Pulse quick send on first connection
      if (!localStorage.getItem("vorp_connected_once")) {
        localStorage.setItem("vorp_connected_once", "1");
        setQuickSendPulse(true);
        setTimeout(() => setQuickSendPulse(false), 1500);
      }
    } catch (err: any) {
      // Roll back the optimistic add on failure so the user can retry.
      if (userId) setFriends(prev => prev.filter(f => f.friendId !== userId));
      setFriendMsg("Failed");
    }
  };

  const handleAcceptFriend = async (friendId: string) => {
    setFriends(prev => prev.map(f => f.friendId === friendId ? { ...f, status: "accepted" } : f));
    api("/friends/accept", { method: "POST", body: JSON.stringify({ friendId }) }).then(() => loadFriends());
  };

  const handleRemoveFriend = async (friendId: string) => {
    setFriends(prev => prev.filter(f => f.friendId !== friendId));
    api(`/friends/${friendId}`, { method: "DELETE" }).then(() => loadFriends());
  };

  // ---- Send to friend: P2P first, S3 fallback ----
  // Re-read the Rust outbox into React state (drives the "Outgoing /
  // waiting" UI). Cheap; safe to call after any outbox mutation.
  const refreshOutbox = useCallback(async () => {
    if (!IS_TAURI_EARLY) return;
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      const items = await invoke<any[]>("outbox_list");
      setOutboxItems(items || []);
    } catch (e) {
      console.warn("[outbox] list failed:", e);
    }
  }, []);

  // Cancel a parked send (user dismissed it, or it delivered). Removes
  // the disk reference; the source file is untouched.
  const cancelOutboxItem = useCallback(async (id: string) => {
    if (!IS_TAURI_EARLY) return;
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      await invoke("outbox_remove", { id });
      await refreshOutbox();
    } catch (e) {
      console.warn("[outbox] remove failed:", e);
    }
  }, [refreshOutbox]);

  // Load a parked outbox file for sending. The 100 MB cap is checked when
  // the item is parked, but the file can grow on disk before delivery
  // (hours later) — re-check the size and hand big files to the
  // streaming path (placeholder File + sourcePath) instead of pulling the
  // whole thing into the WebView2 heap via read_file_bytes.
  const outboxFileFromDisk = async (filePath: string, fileName: string): Promise<File> => {
    const { invoke } = await import("@tauri-apps/api/core");
    const size = await invoke<number>("get_file_size", { path: filePath });
    if (size > 100 * 1024 * 1024) {
      const f = new File([new Uint8Array(0)], fileName, { type: "application/octet-stream" });
      try { Object.defineProperty(f, "size", { value: size, configurable: true, writable: false }); } catch {}
      return f;
    }
    const bytes = await invoke<ArrayBuffer | number[]>("read_file_bytes", { path: filePath });
    const arr = bytes instanceof ArrayBuffer ? new Uint8Array(bytes) : new Uint8Array(bytes as number[]);
    return new File([arr], fileName, { type: "application/octet-stream" });
  };

  // Deliver everything parked for `friendId` now that they're online.
  // Reads each file fresh from disk and runs the normal send path with
  // fromOutbox:true so it won't re-park. Removes on success; on a missing
  // source file, marks it failed so the UI can explain. Guarded so two
  // presence events don't double-drain the same friend.
  const drainOutboxFor = useCallback(async (friendId: string) => {
    if (!IS_TAURI_EARLY) return;
    if (drainingOutboxRef.current.has(friendId)) return;
    drainingOutboxRef.current.add(friendId);
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      const items = await invoke<any[]>("outbox_list");
      const mine = (items || []).filter(it => it.recipientId === friendId && !it.failedReason);
      for (const it of mine) {
        // Still online? Presence can flip mid-drain.
        if (!onlineFriendIdsRef.current.has(friendId)) break;
        try {
          await invoke("outbox_record_attempt", { id: it.id });
          const file = await outboxFileFromDisk(it.filePath, it.fileName);
          await sendFileToFriendRef.current(friendId, file, { sourcePath: it.filePath, fromOutbox: true });
          await invoke("outbox_remove", { id: it.id });
        } catch (e: any) {
          const reason = String(e?.message || e);
          // Source gone → hard fail (stop retrying). Other errors → leave
          // it parked for the next presence event.
          if (/not found|No such file|cannot find/i.test(reason)) {
            await invoke("outbox_mark_failed", { id: it.id, reason: "file moved or deleted" }).catch(() => {});
          }
          console.warn(`[outbox] delivery of ${it.fileName} failed:`, reason);
        }
      }
      await refreshOutbox();
    } catch (e) {
      console.warn("[outbox] drain failed:", e);
    } finally {
      drainingOutboxRef.current.delete(friendId);
    }
  }, [refreshOutbox]);

  // Staleness backstop (Build 1c): an outbox item that's still parked after
  // FALLBACK_AFTER means the pair never came online together. Rather than
  // leave it stranded, escalate it to the S3 queue so it still arrives —
  // stamping WHY onto the queue row (fallbackReason) for AWS-side
  // observability. This is the 5% case; 95% deliver pure-P2P via the drain.
  const FALLBACK_AFTER_MS = 24 * 60 * 60 * 1000; // 24h
  const escalateStaleOutbox = useCallback(async () => {
    if (!IS_TAURI_EARLY) return;
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      const items = await invoke<any[]>("outbox_list");
      const now = Date.now();
      const stale = (items || []).filter(it => !it.failedReason && now - it.addedAt > FALLBACK_AFTER_MS);
      for (const it of stale) {
        // A presence-triggered drain for this friend may be delivering the
        // very same item right now — escalating it in parallel sent it twice.
        if (drainingOutboxRef.current.has(it.recipientId)) continue;
        try {
          const file = await outboxFileFromDisk(it.filePath, it.fileName);
          await sendFileToFriendRef.current(it.recipientId, file, {
            fromOutbox: true,
            sourcePath: it.filePath,
            escalate: { reason: `parked ${Math.round((now - it.addedAt) / 3600000)}h, ${it.attempts} P2P attempts, never both online` },
          });
          await invoke("outbox_remove", { id: it.id });
        } catch (e: any) {
          const reason = String(e?.message || e);
          if (/not found|No such file|cannot find/i.test(reason)) {
            await invoke("outbox_mark_failed", { id: it.id, reason: "file moved or deleted" }).catch(() => {});
          }
          console.warn(`[outbox] staleness escalation of ${it.fileName} failed:`, reason);
        }
      }
      if (stale.length) await refreshOutbox();
    } catch (e) {
      console.warn("[outbox] staleness check failed:", e);
    }
  }, [refreshOutbox]);

  // Load the outbox once on mount (surfaces parked sends after a restart),
  // and run the staleness backstop hourly thereafter.
  useEffect(() => {
    if (!IS_TAURI_EARLY) return;
    refreshOutbox();
    escalateStaleOutbox();
    const t = window.setInterval(escalateStaleOutbox, 60 * 60 * 1000);
    return () => clearInterval(t);
  }, [refreshOutbox, escalateStaleOutbox]);

  const sendFileToFriend = async (friendId: string, file: File, opts?: { onProgress?: (pct: number) => void; sourcePath?: string; fromOutbox?: boolean; fromBatch?: boolean; escalate?: { reason: string }; folder?: { id: string; name: string; count: number; bytes: number; index: number } }) => {
    const friendObj = friends.find(f => f.friendId === friendId);
    const friendName = friendObj?.username || "friend";
    // Same never-backwards floor as applyRingProgress below: a cold-P2P
    // attempt that dies at 60% and falls back to the queue restarts its
    // XHR progress at 0%, which made the chat window / folder totals fed
    // by onProgress jump 60% → 0% → 100%.
    let reportFloor = 0;
    const reportPct = (pct: number) => {
      if (pct < reportFloor) return;
      reportFloor = pct;
      try { opts?.onProgress?.(pct); } catch {}
    };

    // v0.8.18: streaming send mode. When a sourcePath is set and the
    // file is large enough that loading it into JS would be silly, we
    // route the queue multipart through Rust's upload_file_part_put,
    // which reads each chunk from disk and PUTs it directly to S3
    // without ever crossing the JS boundary. Skip warm/cold p2p in
    // this mode since they need bytes in memory.
    const STREAM_THRESHOLD_BYTES = 100 * 1024 * 1024; // 100 MB
    const streamMode = !!opts?.sourcePath && file.size > STREAM_THRESHOLD_BYTES;
    // v0.8.16: never let displayed progress go backward within one
    // send. Cold-p2p -> queue fallback was showing as 0% -> 5% -> 0% ->
    // 100% because the queue path's XHR onprogress starts from 0%
    // again. Floor is closure-scoped so each sendFileToFriend
    // invocation gets a fresh start; cleanup setTimeouts after delivery
    // still use bare setRingProgress(0) which resets React state for
    // the next send.
    // Folder sends loop through sendFileToFriend N times. Each per-
    // file completion would otherwise schedule a setTimeout that
    // resets the ring to 0 + inactive 1.2 s later — which lands right
    // as the NEXT file is mid-upload, killing the dots and snapping
    // the bar to 0. When fromBatch is set, the caller owns the
    // ring/friendMsg lifecycle across the whole batch.
    const isBatchCall = !!opts?.fromBatch;
    let progressFloor = 0;
    const applyRingProgress = (pct: number) => {
      if (pct < progressFloor) return;
      progressFloor = pct;
      // In batch mode the outer caller aggregates per-file pct into
      // a folder-wide total and writes the ring itself — if we also
      // wrote setRingProgress, each new file would snap the ring
      // back to 0 % at the start of its send.
      if (!isBatchCall) setRingProgress(pct);
    };
    // Inner status writes that the batch caller has already covered.
    // Outer loop sets "Sending myfolder (3 of 25)…"; per-file
    // overrides would clobber that.
    //
    // Also tracks whether any progress-flavoured message has been
    // written. Once it has, generic "Sending to friend…" / "Preparing…"
    // strings are suppressed — without this, a path transition
    // (warm-p2p → cold-p2p → queue) snaps the message back to a
    // less-specific state for a frame between progress updates,
    // which the user reads as a flash. Dedup also kills back-to-back
    // identical writes that don't reach the DOM but still cause a
    // React re-render of the surrounding card.
    let lastFriendMsg = "";
    let progressEmitted = false;
    const isProgressMsg = (msg: string) =>
      /^\d/.test(msg) || /^Sending\s+\d/.test(msg) || msg.includes("%");
    const pushFriendMsg = (msg: string) => {
      if (isBatchCall) return;
      if (msg === lastFriendMsg) return;
      if (isProgressMsg(msg)) progressEmitted = true;
      else if (progressEmitted) return;
      lastFriendMsg = msg;
      setFriendMsg(msg);
    };
    const finishCleanup = () => {
      if (isBatchCall) return;
      setTimeout(() => { setFriendMsg(""); setRingActive(false); setRingProgress(0); setActiveSendFriendId(null); }, 1200);
    };
    const logId = startTransferLog({ direction: "send", peer: friendName, fileName: file.name, fileSize: file.size, stage: "starting" });
    // Bind the send-progress UI (ring + friendMsg) to THIS friend so
    // navigating to another contact mid-send doesn't show their card
    // the wrong state.
    setActiveSendFriendId(friendId);

    // v0.8.4: as soon as we know the (file, recipient) pair, record
    // the project-recipient association. Done at INTENT time rather
    // than at delivery — even if this particular send fails, the
    // user demonstrated they ship Project X files to this recipient,
    // and that's a real signal for future prestaging.
    recordProjectSend(opts?.sourcePath, friendId);

    // Measurement: record this real send against any prior prediction
    // for the same (file, recipient), plus apparent latency from intent
    // to completion. Fired once, by whichever delivery path wins. The
    // key MUST match the one built at prediction time (candidate handler).
    const releaseStartMs = Date.now();
    const releaseKey = candidateKey(user?.userId || "anon", `${file.name}|${file.size}`, friendId);
    let releaseLogged = false;
    const recordRelease = () => {
      if (releaseLogged) return;
      releaseLogged = true;
      logRelease({
        key: releaseKey, recipientId: friendId,
        fileName: file.name, fileSize: file.size,
        msToComplete: Date.now() - releaseStartMs,
      });
    };

    // ─── P2P-direct prestage hit (v0.8.0) ──────────────────────
    // If the predictor previously chunk-pushed this file to this
    // recipient over warm WebRTC, the chunks are already in their
    // local chunkstore. We just emit a release event with the manifest
    // — recipient calls chunk_assemble locally, file appears in ~/VORP.
    // Zero S3, zero double-traversal. ~50 ms perceived end-to-end.
    //
    // streamMode files are >100 MB; eager prestage caps at 250 MB.
    // Files >250 MB are guaranteed to miss both prestage lookups, and
    // blake3-hashing the whole file from disk just to confirm the miss
    // costs 3-5 s on a typical SSD (twice — once per lookup block).
    // Skip the whole prestage probe for files that can't have hit.
    const PRESTAGE_CAP_BYTES = 250 * 1024 * 1024;
    const skipPrestageProbe = streamMode || file.size > PRESTAGE_CAP_BYTES;
    if (IS_TAURI_EARLY && opts?.sourcePath && !skipPrestageProbe) {
      try {
        const { invoke } = await import("@tauri-apps/api/core");
        const fileHash: string = await invoke("prestage_hash_file", { path: opts.sourcePath });
        const record: any = await invoke("p2p_prestage_get", {
          fileHash,
          // Only a record whose chunks were pushed to THIS friend. Keyed by
          // hash alone, a file staged to Alice used to be "released" to Bob.
          recipientId: friendId,
        });
        // The release is a fire-and-forget WS message with no ack: if the
        // recipient is offline the signaling server drops it and we'd show
        // "Sent!" for a file that never arrives. Only take this path when
        // they're actually online; otherwise fall through (outbox/queue).
        let recipientHasChunks = false;
        let hashes: string[] = [];
        const sealed = record?.enc?.key && record.enc?.noncePrefix && Array.isArray(record.enc?.sealedManifest?.chunks) && record.enc.sealedManifest.chunks.length > 0
          ? record.enc
          : null;
        if (record && flowWsRef.current?.readyState === WebSocket.OPEN && onlineFriendIdsRef.current.has(friendId)) {
          // Release has no ack, so confirm first (one small chunk-query round
          // trip) that the recipient really holds every chunk right now. If
          // any are missing (evicted, partial push) or they don't answer
          // quickly, use the normal send path instead of reporting "Sent!"
          // for a file they can't assemble.
          const ws = flowWsRef.current;
          hashes = sealed
            ? sealed.sealedManifest.chunks.map((c: any) => c.ctHash)
            : (record.manifest?.chunks || []).map((c: any) => c.hash);
          const queryId = `pq-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
          const missing = await new Promise<string[] | null>((resolve) => {
            const to = setTimeout(() => { prestageQueryPendingRef.current.delete(queryId); resolve(null); }, 4000);
            prestageQueryPendingRef.current.set(queryId, (m) => {
              clearTimeout(to);
              prestageQueryPendingRef.current.delete(queryId);
              resolve(m);
            });
            ws.send(JSON.stringify({
              type: "prestage-chunk-query", toUserId: friendId, queryId,
              fileName: record.manifest?.fileName, fileSize: record.manifest?.fileSize, chunkHashes: hashes,
            }));
          });
          recipientHasChunks = hashes.length > 0 && Array.isArray(missing) && missing.length === 0;
          if (!recipientHasChunks) {
            console.warn(`[prestage] ${friendId.slice(0, 8)} is missing ${missing ? missing.length : "?"} staged chunks — sending normally`);
          }
        }
        if (recipientHasChunks && flowWsRef.current?.readyState === WebSocket.OPEN) {
          updateTransferLog(logId, { path: "prestage", stage: "p2p-direct release" });
          pushFriendMsg(`Sending to ${friendName}…`);
          setRingActive(true); applyRingProgress(75); reportPct(75);

          const releaseId = `rel-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
          // Wait for the recipient's prestage-ack (sent once the file is
          // saved on their side) before calling it delivered. ~30 s plus
          // 1 s per 20 MB for assembly on a slow disk.
          const ackKey = `${friendId}|${fileHash}`;
          const ackTimeoutMs = 30_000 + Math.ceil(file.size / (20 * 1024 * 1024)) * 1000;
          const ackPromise = new Promise<{ ok: boolean; error?: string } | null>((resolve) => {
            const to = setTimeout(() => { prestageAckPendingRef.current.delete(ackKey); resolve(null); }, ackTimeoutMs);
            prestageAckPendingRef.current.set(ackKey, (ok, error) => {
              clearTimeout(to);
              prestageAckPendingRef.current.delete(ackKey);
              resolve({ ok, error });
            });
          });
          flowWsRef.current.send(JSON.stringify({
            type: "prestage-p2p-release",
            toUserId: friendId,
            releaseId,
            hash: fileHash,
            manifest: record.manifest,
            fileName: file.name,
            fileSize: file.size,
            mimeType: file.type || record.mimeType,
            ...(sealed ? { enc: sealed } : {}),
          }));
          let ack = await ackPromise;
          if (!ack) {
            // No ack — the signaling server may be too old to relay it, or
            // the ack got lost. Ask the recipient directly (the chunk query
            // is a type every server relays) whether it saved the file, so
            // a fallback send never gives them a second copy.
            const ws2 = flowWsRef.current;
            if (ws2 && ws2.readyState === WebSocket.OPEN) {
              const q2 = `pq-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
              const reply = await new Promise<{ missing: string[]; assembled?: boolean } | null>((resolve) => {
                const to = setTimeout(() => { prestageQueryPendingRef.current.delete(q2); resolve(null); }, 25_000);
                prestageQueryPendingRef.current.set(q2, (m, assembled) => {
                  clearTimeout(to);
                  prestageQueryPendingRef.current.delete(q2);
                  resolve({ missing: m, assembled });
                });
                ws2.send(JSON.stringify({
                  type: "prestage-chunk-query", toUserId: friendId, queryId: q2,
                  fileName: record.manifest?.fileName, fileSize: record.manifest?.fileSize,
                  chunkHashes: hashes, releaseHash: fileHash,
                }));
              });
              if (reply?.assembled === true) ack = { ok: true };
              else if (reply && reply.assembled === undefined && reply.missing.length === 0) {
                // Older VORP on their end: it can't ack or say whether it
                // saved the file, but it still holds every chunk, so the
                // release almost certainly worked (the pre-ack behaviour).
                // Resending would leave them with a duplicate.
                ack = { ok: true };
              }
            }
          }
          if (!ack || !ack.ok) {
            console.warn(`[prestage] release to ${friendId.slice(0, 8)} not confirmed (${ack ? ack.error || "failed" : "no reply"}) — sending normally`);
            updateTransferLog(logId, { stage: "prestage release not confirmed, sending normally" });
            throw new Error("prestage release not confirmed");
          }

          // Record sender-side transfer history. Receiver does its own
          // /transfers POST on assembly (see WS handler).
          try {
            await api("/transfers", {
              method: "POST",
              body: JSON.stringify({
                fileName: file.name, fileSize: file.size,
                receiverId: friendId, direction: "sent",
              }),
            });
            loadHistory();
          } catch {}
          applyRingProgress(100); reportPct(100);
          recordRelease();
          transferDelivered(logId, { path: "prestage" });
          if (!isBatchCall) setFriendMsg("Sent!");
          finishCleanup();
          console.log(`[prestage] p2p-release ${file.name} → ${friendId.slice(0, 8)} (${record.manifest.chunks?.length ?? 0} chunks, no upload)`);
          return;
        }
      } catch (e) {
        // Lookup or release failed — fall through to existing paths.
        // Don't burn the existing prestage record on a transient WS
        // hiccup; only drop on confirmed failure modes.
        console.warn("[prestage] p2p-direct lookup failed, falling back:", e);
      }
    }

    // ─── Prestage hit (Phase 3 "AI") ───────────────────────────
    // If the predictor pre-uploaded this exact file's ciphertext for
    // this recipient (still within the 24 h TTL), the bytes are already
    // on S3. Just ask the API to mint a queue row pointing at the
    // existing object — zero upload, ~50 ms of HTTP — and let the
    // recipient's normal queue poll do the rest. The "/release" call
    // includes the AES-GCM key/nonce so the recipient can decrypt on
    // download (see queue.ts /preview + prestage_download_decrypt).
    // (Same skipPrestageProbe gate as above — see note there.)
    if (IS_TAURI_EARLY && opts?.sourcePath && !skipPrestageProbe) {
      try {
        const { invoke } = await import("@tauri-apps/api/core");
        const hash: string = await invoke("prestage_hash_file", { path: opts.sourcePath });
        const record: any = await invoke("prestage_get", { sha256: hash });
        if (record) {
          updateTransferLog(logId, { path: "prestage", stage: "release-prewarm" });
          pushFriendMsg(`Sending to ${friendName}…`);
          setRingActive(true); applyRingProgress(50); reportPct(50);
          const res = await api("/prewarm/release", {
            method: "POST",
            body: JSON.stringify({
              recipientId: friendId,
              s3Key: record.s3Key,
              encKey: record.encKey,
              nonce: record.nonce,
              fileName: file.name,
              fileSize: file.size,
              mimeType: file.type || record.mimeType,
              sha256: hash,
            }),
          });
          if (res.ok) {
            // Tell the recipient in real time — same WS notify the
            // queue-upload path fires, just earlier (no upload to wait on).
            flowWsRef.current?.send(JSON.stringify({
              type: "queue-incoming-notify",
              toUserId: friendId,
              fileName: file.name,
              fileSize: file.size,
            }));
            try {
              await api("/transfers", {
                method: "POST",
                body: JSON.stringify({ fileName: file.name, fileSize: file.size, receiverId: friendId, direction: "sent" }),
              });
              loadHistory();
            } catch {}
            applyRingProgress(100); reportPct(100);
            recordRelease();
            transferDelivered(logId, { path: "prestage" });
            if (!isBatchCall) setFriendMsg("Sent!");
            finishCleanup();
            console.log(`[prestage] released ${file.name} → ${friendId.slice(0, 8)} (no upload, predictor hit)`);
            return;
          }
          updateTransferLog(logId, { stage: "prestage release failed, falling back", reason: `HTTP ${res.status}` });
          // Drop the stale record so next attempt re-stages.
          try { await invoke("prestage_remove", { sha256: hash }); } catch {}
          // Measurement: prestaged ciphertext we paid for but threw
          // away. Not the same as a wrong guess (the user IS sending
          // this file), but still bytes that didn't earn their keep.
          logEviction({
            key: releaseKey, recipientId: friendId,
            bytesEvicted: file.size, reason: "manual",
          });
        }
      } catch (e) {
        updateTransferLog(logId, { stage: "prestage lookup failed, falling back", reason: String((e as any)?.message || e) });
        console.warn("[prestage] lookup/release failed, falling back:", e);
        // Fall through to existing paths.
      }
    }

    // ─── Small-file WS fast-path ────────────────────────────────
    // Under 700 KB and recipient online → push the bytes through the open
    // signaling WS in one round-trip. Cloudflare WS frames cap at 1 MB and
    // base64 inflates ~33 %, so 700 KB raw → ~933 KB JSON, safely under.
    // Sub-second perceived send. Any failure falls through to warm P2P,
    // cold P2P, and ultimately the S3 queue.
    const SMALL_FILE_WS_MAX = 700 * 1024;
    const wsEarly = flowWsRef.current;
    if (
      wsEarly && wsEarly.readyState === WebSocket.OPEN &&
      file.size > 0 && file.size <= SMALL_FILE_WS_MAX &&
      onlineFriendIdsRef.current.has(friendId)
    ) {
      try {
        updateTransferLog(logId, { path: "small-file-ws", stage: "encoding" });
        pushFriendMsg(`Sending to ${friendName}…`);
        setRingActive(true); applyRingProgress(0);
        reportPct(0);

        const buf = await file.arrayBuffer();
        const view = new Uint8Array(buf);
        // Chunk the binary→string conversion — String.fromCharCode.apply()
        // has a per-call argument cap (~65k) and a single 700 KB call
        // exceeds it on some runtimes.
        let bin = "";
        const STRIDE = 0x8000;
        for (let i = 0; i < view.length; i += STRIDE) {
          bin += String.fromCharCode.apply(null, Array.from(view.subarray(i, Math.min(i + STRIDE, view.length))));
        }
        const dataB64 = btoa(bin);

        const msgId = `sf-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        const FAST_TIMEOUT_MS = 8_000;
        const ackPromise = new Promise<"delivered" | "queued">((resolve, reject) => {
          const t = setTimeout(() => {
            smallFilePendingRef.current.delete(msgId);
            reject(new Error("ws ack timeout"));
          }, FAST_TIMEOUT_MS);
          smallFilePendingRef.current.set(msgId, (kind, reason) => {
            clearTimeout(t);
            smallFilePendingRef.current.delete(msgId);
            if (kind === "failed") reject(new Error(`small-file failed: ${reason ?? "unknown"}`));
            else resolve(kind);
          });
        });

        try {
          wsEarly.send(JSON.stringify({
            type: "small-file-send",
            toUserId: friendId, msgId,
            fileName: file.name, fileSize: file.size,
            mimeType: file.type || "application/octet-stream",
            dataB64,
          }));
        } catch (e) {
          smallFilePendingRef.current.delete(msgId);
          throw e;
        }
        applyRingProgress(50);
        updateTransferLog(logId, { stage: "awaiting ack" });

        const outcome = await ackPromise;
        applyRingProgress(100); reportPct(100);
        try {
          await api("/transfers", {
            method: "POST",
            body: JSON.stringify({ fileName: file.name, fileSize: file.size, receiverId: friendId, direction: "sent" }),
          });
          loadHistory();
        } catch {}
        recordRelease();
        transferDelivered(logId, { path: "small-file-ws" });
        if (!isBatchCall) setFriendMsg(outcome === "delivered" ? "Sent!" : "Sent. Waiting for them to come online.");
        finishCleanup();
        console.log(`[small-file-ws] sent ${file.name} (${file.size}B) → ${friendId.slice(0, 8)} (${outcome})`);
        return;
      } catch (e) {
        updateTransferLog(logId, { stage: "small-file-ws failed, falling back", reason: String((e as any)?.message || e) });
        console.warn("[small-file-ws] failed, falling back:", e);
        // Fall through to warm/cold/queue paths.
      }
    }

    // v0.8.13: single-flight gate. If a warm-up is mid-negotiation
    // for this peer, wait for it to settle before we start our own
    // cold-p2p flow. Two concurrent WebRTC negotiations to the same
    // peer cross-pollinate at the signaling layer — peer-joined /
    // answer / ICE handlers all live in flowRtcHandlersRef and don't
    // filter by roomId, so messages for one flow get processed by
    // the other's handler. That race was the v0.8.11 dual-send /
    // thrashing-progress bug. Single-flight here means: either we
    // adopt the warm session if it opens, or we tear it down and
    // proceed alone — never both at once.
    {
      let pending = persistentPeersRef.current.get(friendId);
      if (pending && pending.state === "establishing") {
        const WAIT_MS = 8000;
        const waitStart = Date.now();
        while (pending && pending.state === "establishing" && Date.now() - waitStart < WAIT_MS) {
          await new Promise(r => setTimeout(r, 100));
          pending = persistentPeersRef.current.get(friendId);
        }
        if (pending && pending.state === "establishing") {
          console.warn(`[persistent-p2p] warm-up still establishing after ${WAIT_MS}ms — tearing down so the user's send doesn't race the signaling handlers`);
          teardownPersistentPeer(friendId, "warmup-stuck-during-send");
        }
      }
    }

    // ─── Persistent P2P fast path ───────────────────────────────
    // If a warmed-up session is already open for this friend, stream
    // bytes immediately on the existing channels — zero negotiation
    // wait, no TURN egress. On any failure, fall through to the cold
    // P2P + S3 paths below so we never strand a transfer.
    const warm = persistentPeersRef.current.get(friendId);
    if (!streamMode && warm && warm.state === "open" && warm.channels.length === 4 && warm.channels.every(c => c.readyState === "open")) {
      try {
        updateTransferLog(logId, { path: "warm-p2p", stage: "sending on warm channel" });
        pushFriendMsg(`Sending to ${friendName}…`);
        setRingActive(true); applyRingProgress(0);
        const endRealWarm = markRealTransferStart(friendId);
        try {
          await sendFile({ file, channels: warm.channels, onProgress: (p: any) => {
            const pct = Math.round(p.percent);
            applyRingProgress(pct); reportPct(pct);
            pushFriendMsg(`${pct}%`);
          }});
        } finally {
          endRealWarm();
        }
        applyRingProgress(100); reportPct(100);
        // Record sender-side history. Receiver does its own /transfers
        // POST when its receive completes (existing flow at line ~3766).
        try {
          await api("/transfers", {
            method: "POST",
            body: JSON.stringify({ fileName: file.name, fileSize: file.size, receiverId: friendId, direction: "sent" }),
          });
          loadHistory();
        } catch {}
        recordRelease();
        transferDelivered(logId, { path: "warm-p2p" });
        console.log(`[persistent-p2p] sent ${file.name} via warmed channels to ${friendId.slice(0, 8)}`);
        return;
      } catch (e) {
        // Warmed session blew up mid-send. Tear it down so the next
        // send doesn't reuse a dead PC; fall through to the cold path.
        updateTransferLog(logId, { stage: "warm-p2p failed, falling back", reason: String((e as any)?.message || e) });
        console.warn("[persistent-p2p] warm send failed, falling back:", e);
        teardownPersistentPeer(friendId, "send-failed");
      }
    }

    // P2P-first for online friends with non-trivial files. P2P is
    // faster + private. Negative cache only kicks in if we've JUST
    // failed for this friend (last 5 min) — long enough to skip an
    // immediate retry, short enough that pairs that flap don't get
    // permanently downgraded.
    // Was 5 MB: files under it skipped P2P and went through the S3 relay, so a
    // tiny file took a server round-trip and felt slow — contradicting the
    // "direct + private + fast" promise. Small files now go P2P too. If the peer
    // isn't reachable, the 4 s FAST_WAIT + the negative cache below drop it to
    // the queue quickly, so the downside is bounded and never repeats per-friend.
    const SMALL_FILE_THRESHOLD = 0;
    const P2P_FAIL_TTL = 5 * 60 * 1000; // 5 min — short cooldown
    const failCacheKey = "vorp_p2p_fail_cache";
    const readFailCache = (): Record<string, number> => {
      try { return JSON.parse(localStorage.getItem(failCacheKey) || "{}"); } catch { return {}; }
    };
    const writeFailCache = (m: Record<string, number>) => {
      try { localStorage.setItem(failCacheKey, JSON.stringify(m)); } catch {}
    };
    const recordP2PFail = () => {
      const m = readFailCache(); m[friendId] = Date.now(); writeFailCache(m);
    };
    const recordP2PSuccess = () => {
      const m = readFailCache(); delete m[friendId]; writeFailCache(m);
    };
    // Streaming mode has no bytes in JS, so the engine-based paths
    // (warm-p2p, cold-p2p — both consume File.slice) can't carry the
    // send. Force the queue path, which uses Rust upload_file_part_put
    // and streams from disk.
    // Big on-disk files go P2P too: the engine reads them from disk chunk by
    // chunk (diskBackedFile), so there's no size limit. Before, anything over
    // 100 MB skipped P2P and hit the cloud relay's 2-25 GB cap.
    let tryP2P = file.size >= SMALL_FILE_THRESHOLD && (!streamMode || IS_TAURI_EARLY);
    // Don't even attempt P2P with an offline recipient. There's no one to
    // accept the flow-request, so it just burns the 4 s timeout (and the
    // negotiation UI could visibly stall) before falling back. If we know
    // they're offline, go straight to the queue and tell the user the
    // file will deliver when they're back — which is exactly what the
    // queue does (uploads to S3, the recipient's app auto-pulls on its
    // next presence/poll cycle).
    const recipientOnline = onlineFriendIdsRef.current.has(friendId);

    // ─── Local outbox (v0.7.0 hybrid) ───────────────────────────
    // Recipient offline + we have the file on disk → don't upload to a
    // server. Park a *reference* (path + recipient) in the local outbox
    // and deliver P2P the instant they come online (drainOutboxFor, wired
    // into the friend-online handler). The file never leaves this machine
    // until then; S3 is only the staleness backstop (Build 1c). When the
    // call already originates from an outbox drain (fromOutbox) we skip
    // re-queuing — we're mid-delivery, let it run the normal paths.
    // Only park files we can later hold in memory for P2P delivery — the
    // drain reads the file into a JS File, same WebView2 heap ceiling as the
    // inline P2P path. Bigger offline sends fall through to the streaming S3
    // queue (which streams from disk and can't OOM). Lifts once we have
    // send-side streaming for the outbox drain.
    const OUTBOX_MAX_BYTES = 100 * 1024 * 1024;
    if (IS_TAURI_EARLY && !recipientOnline && opts?.sourcePath && !opts?.fromOutbox && file.size <= OUTBOX_MAX_BYTES) {
      try {
        const { invoke } = await import("@tauri-apps/api/core");
        await invoke("outbox_add", {
          id: logId,
          filePath: opts.sourcePath,
          recipientId: friendId,
          recipientUsername: friendName,
        });
        updateTransferLog(logId, { path: "outbox", stage: `waiting for ${friendName} to come online` });
        pushFriendMsg(`${friendName} is offline. VORP will deliver the moment they're online`);
        await refreshOutbox().catch(() => {});
        return "outbox";
      } catch (e) {
        // Couldn't park it (e.g. source moved) — fall through to the
        // existing queue path so the file still goes out.
        console.warn("[outbox] add failed, falling back to queue:", e);
      }
    }

    if (tryP2P && !recipientOnline) {
      tryP2P = false;
      updateTransferLog(logId, { stage: "recipient offline, using queue" });
    }
    if (tryP2P) {
      const last = readFailCache()[friendId];
      if (last && Date.now() - last < P2P_FAIL_TTL) tryP2P = false;
    }

    // Try P2P if signaling WS is connected AND file is large enough to benefit
    const ws = flowWsRef.current;
    if (tryP2P && ws && ws.readyState === WebSocket.OPEN && file.size > 0) {
      // Set when the receiver declines AFTER the transfer started (their
      // auto-accept means a human Decline usually lands mid-transfer).
      // Declared outside the try so the catch can tell decline apart
      // from a routing failure and stop instead of falling back to S3.
      let declinedMidTransfer = false;
      try {
        updateTransferLog(logId, { path: "cold-p2p", stage: "requesting direct connection" });
        // User-facing copy stays neutral ("Sending…") on purpose — the
        // P2P-vs-queue plumbing is an implementation detail and showing
        // "trying direct connection" makes a fast send feel slow and
        // technical. The transfer log still records the real path.
        pushFriendMsg(`Sending to ${friendName}…`);
        await ensureFreshTurn();
        const roomId = crypto.randomUUID();

        // Send flow-request. For a folder send, carry the batch identity
        // (folderId/name/count/bytes/index) so the receiver groups the N
        // files into ONE progress window and fires ONE notification
        // instead of one toast + one "Got X" per file. Fields are
        // optional — a single-file send omits them and old receivers
        // ignore them.
        ws.send(JSON.stringify({
          type: "flow-request", toUserId: friendId, roomId,
          senderId: user!.userId, senderName: user!.username,
          fileName: file.name, fileSize: file.size,
          mimeType: file.type || "application/octet-stream",
          ...(opts?.folder ? {
            folderId: opts.folder.id,
            folderName: opts.folder.name,
            folderCount: opts.folder.count,
            folderBytes: opts.folder.bytes,
            folderIndex: opts.folder.index,
          } : {}),
        }));

        // Wait for flow-accepted. We don't show any "holding for user
        // (offline)" UI — if P2P doesn't accept within the short
        // window, drop straight to the S3 fallback to keep delivery
        // fast. flow-queued is treated as a fast fail and the queued
        // request is cancelled so the receiver doesn't get a stale P2P
        // offer when they reconnect.
        const FAST_WAIT_MS = 4000;
        let queued = false;
        let declined = false;
        let resolveOuter: (v: boolean) => void;
        let timeoutHandle: ReturnType<typeof setTimeout>;
        const accepted = await new Promise<boolean>((resolve) => {
          resolveOuter = resolve;
          timeoutHandle = setTimeout(() => resolveOuter(false), FAST_WAIT_MS);
          const h = (msg: any) => {
            if (msg.type === "flow-accepted" && msg.roomId === roomId) {
              flowRtcHandlersRef.current.delete(h);
              clearTimeout(timeoutHandle);
              resolveOuter(true);
            } else if (msg.type === "flow-declined" && msg.roomId === roomId) {
              declined = true;
              flowRtcHandlersRef.current.delete(h);
              clearTimeout(timeoutHandle);
              resolveOuter(false);
            } else if (msg.type === "flow-queued" && msg.roomId === roomId) {
              queued = true;
              flowRtcHandlersRef.current.delete(h);
              clearTimeout(timeoutHandle);
              resolveOuter(false);
            } else if (msg.type === "flow-error" && msg.roomId === roomId) {
              flowRtcHandlersRef.current.delete(h);
              clearTimeout(timeoutHandle);
              resolveOuter(false);
            }
          };
          flowRtcHandlersRef.current.add(h);
        });

        if (!accepted) {
          if (declined) {
            // Explicit decline is a TERMINAL outcome, not a routing
            // failure — the P2P catch below recognizes the marker and
            // stops the send instead of falling back to the queue.
            const err = new Error(`${friendName} declined`);
            (err as any).declined = true;
            throw err;
          }
          // Cancel any parked queued request before falling back to S3
          // so the receiver doesn't get a resurrected P2P offer.
          if (queued) {
            try { ws.send(JSON.stringify({ type: "flow-cancel", toUserId: friendId, roomId })); } catch {}
          }
          throw new Error("P2P not available");
        }

        // WebRTC connection
        // v0.7.29: flipped from "relay" → "all" so WebRTC tries direct
        // peer-to-peer candidates AND TURN relay simultaneously and
        // picks whichever wins the connectivity check. Wins: LAN-
        // adjacent peers transfer at LAN speed (no Cloudflare hop),
        // and well-NAT'd peers get a direct internet connection
        // (half the wall-clock vs going through TURN). Relay still
        // serves as fallback when direct fails.
        const pc = new RTCPeerConnection({ iceServers: getIceServersSync(), iceTransportPolicy: "all" });
        reportIceType(pc, "send");
        // Diagnostic: surface ICE/connection state so we can tell from
        // the console whether the failure was no-candidates, gather
        // timeout, peer unreachable, etc. instead of guessing.
        pc.oniceconnectionstatechange = () => console.log("[P2P send] iceConnectionState:", pc.iceConnectionState);
        pc.onicegatheringstatechange = () => console.log("[P2P send] iceGatheringState:", pc.iceGatheringState);
        pc.onconnectionstatechange = () => console.log("[P2P send] connectionState:", pc.connectionState);
        const pendingCandidates: RTCIceCandidateInit[] = [];
        let hasRemote = false;

        pc.onicecandidate = (e) => {
          if (e.candidate) ws.send(JSON.stringify({ type: "ice-candidate", candidate: e.candidate.toJSON() }));
        };

        const rtcHandler = (msg: any) => {
          if (msg.type === "answer") {
            pc.setRemoteDescription(msg.sdp).then(() => {
              hasRemote = true;
              pendingCandidates.forEach(c => pc.addIceCandidate(new RTCIceCandidate(c)).catch(() => {}));
              pendingCandidates.length = 0;
            }).catch(() => {});
          } else if (msg.type === "ice-candidate" && msg.candidate) {
            if (hasRemote) pc.addIceCandidate(new RTCIceCandidate(msg.candidate)).catch(() => {});
            else pendingCandidates.push(msg.candidate);
          }
        };
        flowRtcHandlersRef.current.add(rtcHandler);

        // Mid-transfer decline. Closing the pc alone isn't enough — the
        // engine would requeue chunks onto dead channels and could sit
        // there forever — so the in-flight send is also raced against
        // this rejection below.
        let rejectDeclined: ((e: Error) => void) | null = null;
        const declinedMidPromise = new Promise<never>((_, rej) => { rejectDeclined = rej; });
        declinedMidPromise.catch(() => {}); // only consumed inside Promise.race; don't leak an unhandled rejection
        const declineMidHandler = (msg: any) => {
          if (msg.type === "flow-declined" && msg.roomId === roomId) {
            declinedMidTransfer = true;
            const err = new Error(`${friendName} declined`);
            (err as any).declined = true;
            rejectDeclined?.(err);
            try { pc.close(); } catch {}
          }
        };
        flowRtcHandlersRef.current.add(declineMidHandler);

        // Open four data channels — receiver waits for exactly four
        // before advancing past "connecting…", and the core engine
        // uses parallel channels for striping. Single-channel was a
        // legacy holdover and silently hung receivers.
        const CHANNEL_COUNT = 4;
        const channels: RTCDataChannel[] = [];
        for (let i = 0; i < CHANNEL_COUNT; i++) {
          const ch = pc.createDataChannel(`vorp-${i}`, { ordered: false, maxRetransmits: 0 });
          ch.binaryType = "arraybuffer";
          channels.push(ch);
        }

        try {
          pushFriendMsg(`Sending to ${friendName}…`);
          ws.send(JSON.stringify({ type: "create-room", roomId }));

          // Wait for peer-joined. 6s is generous for a clean network
          // and short enough that flaky pairs fail fast and we move
          // to S3 instead of leaving the user staring at a frozen UI.
          {
            let joinH: ((msg: any) => void) | null = null;
            let joinT: ReturnType<typeof setTimeout> | undefined;
            try {
              await Promise.race([
                new Promise<void>((resolve, reject) => {
                  joinH = (msg: any) => {
                    if (msg.type === "peer-joined") resolve();
                    else if (isRoomError(msg, roomId, ["Room already exists"])) reject(new Error(msg.message));
                  };
                  flowRtcHandlersRef.current.add(joinH);
                }),
                new Promise<never>((_, r) => { joinT = setTimeout(() => r(new Error("Timeout")), 6000); }),
              ]);
            } finally {
              if (joinH) flowRtcHandlersRef.current.delete(joinH);
              if (joinT) clearTimeout(joinT);
            }
          }

          pushFriendMsg(`Sending to ${friendName}…`);
          const offer = await pc.createOffer();
          await pc.setLocalDescription(offer);
          ws.send(JSON.stringify({ type: "offer", sdp: offer }));

          // Wait for ALL channels to open. If WebRTC can't punch
          // through in ~10s, retry ONCE forcing the TURN relay (ICE
          // restart on the same room) before falling back to S3.
          const allOpen = Promise.all(channels.map(ch =>
            ch.readyState === "open"
              ? Promise.resolve()
              : new Promise<void>(resolve => { ch.onopen = () => resolve(); })
          ));
          const waitOpen = (ms: number) => {
            let t: ReturnType<typeof setTimeout> | undefined;
            return Promise.race([
              allOpen.then(() => true),
              new Promise<boolean>(r => { t = setTimeout(() => r(false), ms); }),
            ]).finally(() => { if (t) clearTimeout(t); });
          };
          let opened = await waitOpen(10000);
          if (!opened && pc.signalingState !== "closed" && hasTurnRelay()) {
            updateTransferLog(logId, { stage: "cold-p2p: direct failed, retrying via relay" });
            try {
              await ensureFreshTurn();
              pc.setConfiguration({ iceServers: getIceServersSync(), iceTransportPolicy: "relay" });
              const offer2 = await pc.createOffer({ iceRestart: true });
              await pc.setLocalDescription(offer2);
              ws.send(JSON.stringify({ type: "offer", sdp: offer2 }));
              opened = await waitOpen(10000);
            } catch (e) {
              console.warn("[P2P send] relay retry failed:", e);
            }
          }
          if (!opened) throw new Error("Timeout");

          // Send file via P2P across all channels.
          updateTransferLog(logId, { stage: "transferring (cold-p2p)" });
          pushFriendMsg(`Sending to ${friendName}…`);

          // Mark this as a real transfer to friendId so any speculative
          // prestage push to the same recipient yields the pipe.
          const endRealCold = markRealTransferStart(friendId);
          void holdAwake(true);
          // Send-side stall watchdog. The engine pump waits on the receiver's
          // SACKs and has NO overall timeout (engine.ts#_pump), so a receiver
          // that goes silent mid-transfer — app backgrounded, WebView2
          // throttled, or busy unpacking a folder — leaves the send spinning
          // at ~100% forever: the phantom "stuck at 100%" with no Sent! and no
          // error. The receive side already has a 30s stall guard; this is its
          // missing twin. If progress stops advancing for STALL_MS we abort
          // P2P and fall straight through to the queue, so the transfer becomes
          // a retryable queued send instead of a dead 100%.
          const SEND_STALL_MS = 30000;
          let sendStallTimer: ReturnType<typeof setTimeout> | null = null;
          let rejectSendStall: ((e: Error) => void) | null = null;
          const sendStallPromise = new Promise<never>((_, rej) => { rejectSendStall = rej; });
          sendStallPromise.catch(() => {}); // consumed only via Promise.race; don't leak a rejection
          const armSendStall = () => {
            if (sendStallTimer) clearTimeout(sendStallTimer);
            sendStallTimer = setTimeout(() => {
              const err = new Error("send stalled (no progress for 30s)");
              (err as any).sendStalled = true;
              rejectSendStall?.(err);
            }, SEND_STALL_MS);
          };
          armSendStall();
          try {
          // Delta fast-path: if we have a source path on disk, chunk
          // the file and try the dedup-aware delta protocol on channel[0]
          // first. The peer's receiveWithRouting peeks byte 0 of the
          // first message — 0x10 = MANIFEST, route to deltaReceive;
          // anything else, route to the engine. A peer on v0.7.18 or
          // older ignores the MANIFEST entirely; deltaSend's 4s no-HAVE
          // timer fires and we fall back to engine on the same channels.
          let sentViaDelta = false;
          const srcPath = opts?.sourcePath;
          if (srcPath && !streamMode) {
            try {
              const { deltaSend } = await import("@vorp/core");
              const { chunkFile, readFileRange } = await import("./deltaStore");
              updateTransferLog(logId, { stage: "delta: chunking" });
              const manifest = await chunkFile(srcPath);
              updateTransferLog(logId, { stage: `delta: manifest (${manifest.chunks.length} chunks)` });
              const r = await Promise.race([deltaSend({
                manifest,
                channel: channels[0] as unknown as import("@vorp/core").DeltaChannel,
                readChunk: (off, len) => readFileRange(srcPath, off, len),
                onProgress: (p) => {
                  armSendStall();
                  const pct = Math.round(p.pct);
                  applyRingProgress(pct); reportPct(pct);
                  pushFriendMsg(`Sending ${pct}%`);
                },
                handshakeTimeoutMs: 4000,
              }), declinedMidPromise, sendStallPromise]);
              if (r.ok) {
                sentViaDelta = true;
                updateTransferLog(logId, { stage: `delta: sent ${r.bytesSent} bytes (file ${file.size})` });
              } else if (r.reason === "no-handshake") {
                // Peer doesn't speak delta — engine fallback below.
                updateTransferLog(logId, { stage: "delta: no-handshake, falling back to engine" });
              } else {
                // Delta progressed past handshake then failed; channel
                // state is ambiguous. Don't try engine on the same
                // channels — bubble up so the queue path can take over.
                // ("error" only exists on some failure shapes; guard it.)
                const detail = "error" in r && r.error ? r.error : r.reason;
                throw new Error(`delta send failed: ${detail}`);
              }
            } catch (e) {
              // Decline mid-delta is terminal — don't fall back to the
              // engine on channels the receiver just tore down. A stall is
              // also terminal for P2P: retrying the engine on the same silent
              // receiver would just burn another 30s, so bubble straight to
              // the queue fallback.
              if (declinedMidTransfer || (e as any)?.declined || (e as any)?.sendStalled) throw e;
              updateTransferLog(logId, { stage: "delta: errored, falling back to engine", reason: String((e as Error)?.message || e) });
              console.warn("[delta] sender errored, falling back:", e);
            }
          }

          if (!sentViaDelta) {
            const engineFile = streamMode && opts?.sourcePath
              ? diskBackedFile(opts.sourcePath, file.size, file.name)
              : file;
            await Promise.race([sendFile({ file: engineFile, channels, onProgress: (p: any) => {
              armSendStall();
              const pct = Math.round(p.percent);
              applyRingProgress(pct); reportPct(pct);
              pushFriendMsg(`Sending ${pct}%`);
            }}), declinedMidPromise, sendStallPromise]);
          }
          if (sendStallTimer) { clearTimeout(sendStallTimer); sendStallTimer = null; }
          applyRingProgress(100); reportPct(100);

          // P2P success — clear the per-friend fail cache so future
          // sends try direct again instead of going straight to S3.
          recordP2PSuccess();
          recordRelease();
          transferDelivered(logId, { path: "cold-p2p" });
          if (!localStorage.getItem("vorp_sent_once")) {
            localStorage.setItem("vorp_sent_once", "1");
            setP2pToast(true);
            setTimeout(() => setP2pToast(false), 3000);
          }
          return; // Done — no need for S3
          } finally {
            if (sendStallTimer) { clearTimeout(sendStallTimer); sendStallTimer = null; }
            endRealCold();
            void holdAwake(false);
          }
        } finally {
          flowRtcHandlersRef.current.delete(rtcHandler);
          flowRtcHandlersRef.current.delete(declineMidHandler);
          pc.close();
        }
      } catch (e) {
        // Receiver pressed Decline (before or during the transfer) —
        // terminal. Falling through to the queue here would deliver a
        // file the receiver just refused, with the sender shown "Sent!".
        // Not a P2P infra failure either, so no recordP2PFail().
        if (declinedMidTransfer || (e as any)?.declined) {
          transferFailed(logId, "declined by receiver", "receiver declined");
          setFriendMsg("");
          setRingActive(false);
          setRingProgress(0);
          setActiveSendFriendId(null);
          if ((e as any)?.declined) throw e;
          const derr = new Error(`${friendName} declined`);
          (derr as any).declined = true;
          throw derr;
        }
        // P2P failed — remember it so we don't waste the user's time
        // retrying within the next hour, then fall through to S3.
        updateTransferLog(logId, { stage: "cold-p2p failed, falling back to queue", reason: String((e as any)?.message || e) });
        recordP2PFail();
      }
    }

    // S3 fallback. Two server response shapes:
    //   - small files (≤ 8 MB): { uploadUrl, multipart: false }
    //   - large files: { partUrls: [{partNumber, url, start, end}], partSize, multipart: true }
    updateTransferLog(logId, { path: "queue", stage: "uploading via queue" });
    try {
    // If the recipient is offline, say so plainly — the upload still
    // happens now, and VORP delivers it the moment they're back online.
    pushFriendMsg(recipientOnline ? `Sending to ${friendName}…` : `${friendName} is offline. VORP will deliver the moment they're online`);
    // Without setRingActive(true) the animation loop is gated off and
    // the dotted ring never lights up — only warm-p2p was activating
    // it, so any send that fell back to queue (most large sends) looked
    // silent. Reproduced after the v0.7.22 popup removal made the lack
    // of progress visible. setRingProgress alone isn't enough.
    setRingActive(true);
    applyRingProgress(0);
    // Decided BEFORE /queue/send: the server binds each part URL's length to it.
    const queueEncryptsParts = !!(streamMode && opts?.sourcePath);
    const res = await api("/queue/send", {
      method: "POST",
      body: JSON.stringify({
        friendId, fileName: file.name, fileSize: file.size, mimeType: file.type,
        // Observability: when this send is the S3 backstop for a long-pending
        // local-outbox item, stamp WHY so the AWS queue row explains the
        // fallback (see docs/delta-sync-design.md).
        ...(opts?.escalate ? { fallbackReason: opts.escalate.reason, fallbackFrom: "local-outbox", clientVersion: appVersion || "unknown" } : {}),
        // Folder grouping — so a queued folder file (recipient offline, or
        // >100 MB streamed) lands in the SAME single progress window as the
        // P2P folder files instead of spamming one notification per file.
        ...(opts?.folder ? {
          folderId: opts.folder.id, folderName: opts.folder.name,
          folderCount: opts.folder.count, folderBytes: opts.folder.bytes, folderIndex: opts.folder.index,
        } : {}),
        // Part URLs on demand (refreshable mid-upload), each signed for the
        // exact part body length: +16 bytes GCM tag when Rust encrypts.
        lazyPartUrls: true,
        encryptedParts: queueEncryptsParts,
      }),
    });
    // A 502/HTML error page would make res.json() throw "Unexpected token <"
    // and hide the real status — parse defensively.
    const data = await res.json().catch(() => ({} as any));
    if (res.status === 403) throw new Error(NOT_FRIEND_MSG);
    if (!res.ok) throw new Error(data.error || `queue/send ${res.status}`);

    let completeBody: any = { recipientId: friendId };

    if (data.multipart) {
      // Multipart: PUT each slice in parallel (max 3 concurrent), collect
      // ETags, send to /complete. v0.8.17: switched from fetch (no
      // upload progress events) to XHR per part with onprogress, summed
      // across concurrent parts. v0.8.19: streamMode branch additionally
      // encrypts each plaintext part with AES-256-GCM (per-chunk nonce)
      // before PUT, so the queue path matches prestage's E2E posture
      // for files >250 MB. Key + 4-byte nonce prefix generated here,
      // shipped to the receiver via the enc envelope on /complete.
      const plan = queuePartPlan(data.queueId, friendId, file.size, data);
      const parts = plan.parts;

      // Stream-mode encryption material — only generated when we'll
      // actually use it. The receiver reads enc.chunkPlainSize off the
      // queue row to know how many ciphertext bytes (chunk + 16-byte
      // tag) to buffer per decrypt iteration.
      let streamEncKeyB64 = "";
      let streamEncNoncePrefixB64 = "";
      let streamEncChunkPlainSize = 0;
      if (streamMode) {
        const keyBytes = new Uint8Array(32);
        const noncePrefix = new Uint8Array(4);
        crypto.getRandomValues(keyBytes);
        crypto.getRandomValues(noncePrefix);
        const toB64 = (u8: Uint8Array) => btoa(String.fromCharCode(...u8));
        streamEncKeyB64 = toB64(keyBytes);
        streamEncNoncePrefixB64 = toB64(noncePrefix);
        // S3 multipart: all parts are partSize except the last. The last
        // ciphertext chunk simply ends sooner; receiver handles that.
        streamEncChunkPlainSize = plan.partSize || (parts.length > 0 ? (parts[0].end - parts[0].start) : 0);
      }

      let totalLoaded = 0;
      const bumpProgress = () => {
        const pct = Math.round((totalLoaded / file.size) * 100);
        applyRingProgress(pct); reportPct(pct);
        pushFriendMsg(`${pct}%`);
      };
      const uploadPart = async (part: typeof parts[number]) => {
        const partLen = part.end - part.start;
        let lastPartErr403 = false;
        for (let attempt = 0; attempt < 3; attempt++) {
          try {
            // v0.8.18: streaming branch. When the renderer doesn't have
            // the file's bytes in memory (sourcePath set + size above
            // STREAM_THRESHOLD_BYTES, set higher up), defer to Rust to
            // read this part's chunk from disk and PUT it to S3
            // directly. No JS heap pressure, no File.slice. Progress
            // is reported up-front for the whole part since reqwest's
            // PUT body is opaque from JS — slightly less smooth than
            // XHR upload events but accurate at part granularity.
            if (queueEncryptsParts && opts?.sourcePath) {
              const { invoke } = await import("@tauri-apps/api/core");
              const srcPath = opts.sourcePath;
              // chunk_index is 0-based and matches the part order on
              // the receiver side — partNumber is 1-based per S3.
              const etag: string = await withPartUrlRetry(plan, part.partNumber, (url) => invoke<string>("queue_encrypt_and_upload_part", {
                filePath: srcPath,
                offset: part.start,
                length: partLen,
                keyB64: streamEncKeyB64,
                noncePrefixB64: streamEncNoncePrefixB64,
                chunkIndex: part.partNumber - 1,
                url,
              }));
              totalLoaded += partLen;
              bumpProgress();
              return { partNumber: part.partNumber, etag };
            }
            // Buffered branch: file's bytes are in JS, use XHR with
            // upload.onprogress for byte-level smoothness.
            const blob = file.slice(part.start, part.end);
            let attemptLoaded = 0;
            const partUrl = await plan.url(part.partNumber, attempt > 0 && lastPartErr403);
            return await new Promise<{ partNumber: number; etag: string }>((resolve, reject) => {
              const xhr = new XMLHttpRequest();
              xhr.open("PUT", partUrl);
              xhr.timeout = 5 * 60 * 1000;
              xhr.upload.onprogress = (e) => {
                if (e.lengthComputable) {
                  const delta = e.loaded - attemptLoaded;
                  attemptLoaded = e.loaded;
                  totalLoaded += delta;
                  bumpProgress();
                }
              };
              xhr.onload = () => {
                if (xhr.status >= 200 && xhr.status < 300) {
                  const etag = xhr.getResponseHeader("ETag") || xhr.getResponseHeader("etag") || "";
                  resolve({ partNumber: part.partNumber, etag });
                } else {
                  reject(new Error(`Part ${part.partNumber} HTTP ${xhr.status}`));
                }
              };
              xhr.onerror = () => reject(new Error(`Part ${part.partNumber} network error`));
              xhr.ontimeout = () => reject(new Error(`Part ${part.partNumber} timed out`));
              xhr.send(blob);
            }).catch((err) => {
              // Rewind this attempt's bytes so a retry doesn't double-
              // count. applyRingProgress's floor stops the display
              // from moving backward; this just keeps the math sane.
              totalLoaded -= attemptLoaded;
              throw err;
            });
          } catch (e) {
            if ((e as any)?.stopUpload || attempt === 2) throw e;
            // An S3 403 means the signed URL expired: next try gets a fresh one.
            lastPartErr403 = /\b403\b/.test(String((e as any)?.message || e));
            await new Promise(r => setTimeout(r, 1000 * (attempt + 1)));
          }
        }
        throw new Error(`Part ${part.partNumber} failed`);
      };
      // streamMode encrypts + PUTs each part in Rust (no XHR upload
      // events, so smoothness comes from concurrency, not in-part
      // progress). Bump from 3 → 6 concurrent so S3 throughput tracks
      // upstream bandwidth instead of being capped at one-batch
      // latency. Buffered branch keeps the conservative 3 because its
      // XHR onprogress is byte-level smooth already.
      const PART_CONCURRENCY = streamMode ? 6 : 3;
      // Surface immediate feedback: until the first part completes
      // (~1-2 s for the Rust encrypt+PUT round-trip on a fast link),
      // the ring sits at 0 % and the user can't tell anything started.
      if (streamMode) pushFriendMsg(`Preparing ${friendName}…`);
      const etags: { partNumber: number; etag: string }[] = [];
      for (let i = 0; i < parts.length; i += PART_CONCURRENCY) {
        const batch = parts.slice(i, i + PART_CONCURRENCY);
        const results = await Promise.all(batch.map(uploadPart));
        etags.push(...results);
      }
      completeBody.parts = etags;
      if (streamMode) {
        completeBody.enc = {
          algo: "AES-256-GCM-CHUNKED",
          key: streamEncKeyB64,
          noncePrefix: streamEncNoncePrefixB64,
          chunkPlainSize: streamEncChunkPlainSize,
        };
      }
    } else {
      // Single PUT.
      await new Promise<void>((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open("PUT", data.uploadUrl);
        // Hard timeout so a misrouted request doesn't leave the ring
        // animation hanging forever.
        xhr.timeout = 5 * 60 * 1000;
        xhr.upload.onprogress = (e) => {
          if (e.lengthComputable) {
            const pct = Math.round((e.loaded / e.total) * 100);
            applyRingProgress(pct); reportPct(pct);
            pushFriendMsg(`${pct}%`);
          }
        };
        xhr.onload = () => (xhr.status >= 200 && xhr.status < 300 ? resolve() : reject(new Error(`Upload failed (${xhr.status})`)));
        xhr.onerror = () => reject(new Error("Upload network error"));
        xhr.ontimeout = () => reject(new Error("Upload timed out"));
        xhr.send(file);
      });
    }

    // Don't hit 100% until the server has actually finalized the row —
    // an unchecked /complete failure used to show "Sent!" + log a
    // delivered transfer for a file the recipient would never get.
    const completeRes = await api(`/queue/send/${data.queueId}/complete`, {
      method: "POST",
      body: JSON.stringify(completeBody),
    });
    if (!completeRes.ok) {
      const body = await completeRes.text().catch(() => "");
      throw new Error(`Couldn't finish the upload (HTTP ${completeRes.status})${body ? `: ${body.slice(0, 200)}` : ""}`);
    }
    applyRingProgress(100); reportPct(100);
    // Record transfer history for the sender. Without this, S3-relay
    // sends never land in `/transfers` (only P2P sends did), so the
    // sender's history view appeared empty for files they had clearly
    // sent. Failure here is non-fatal — the file already reached the
    // recipient at this point.
    try {
      await api("/transfers", {
        method: "POST",
        body: JSON.stringify({
          fileName: file.name,
          fileSize: file.size,
          receiverId: friendId,
          direction: "sent",
        }),
      });
      loadHistory();
    } catch {}
    recordRelease();
    transferDelivered(logId, { path: "queue" });
    } catch (e) {
      // The whole queue path failed (create, upload, or complete).
      // Mark it in the log with the real reason. Clear the friend-view
      // "Sending…" / ring state too — without this, a queue 500 left
      // the UI showing "Sending to friend…" forever (reproduced on the
      // 13.9 MB UNIT 1 LEC NOTES.pdf incident, 2026-05-23). Then
      // re-throw so the caller's UI shows the error as before.
      setFriendMsg("");
      setRingActive(false);
      setRingProgress(0);
      setActiveSendFriendId(null);
      transferFailed(logId, "queue upload", e);
      throw e;
    }
  };
  // Keep the ref pointing at the current sendFileToFriend closure so the
  // outbox drainer (defined earlier) always calls the latest version.
  sendFileToFriendRef.current = sendFileToFriend;

  // Clear the avatar progress ring. sendFileToFriend turns the ring ON
  // (warm-p2p path) but doesn't own turning it OFF, so every caller has
  // to. handleSendToFriend/Group used to skip this → ring stuck at 100%
  // after a send. Brief delay so the 100% lands visibly first.
  const clearSendRing = () => setTimeout(() => {
    setFriendMsg("");
    setRingActive(false);
    setRingProgress(0);
    setActiveSendFriendId(null);
  }, 1200);

  const handleSendToFriend = async (friendId: string) => {
    if (selectedFile) {
      // Use the already-selected file
      try {
        setFriendMsg("Sending...");
        const outcome = await sendFileToFriend(friendId, selectedFile, selectedFilePath ? { sourcePath: selectedFilePath } : undefined);
        // sendFileToFriend already set the right friendMsg in the outbox
        // case ("offline — will deliver…"); only override for a real send.
        if (outcome !== "outbox") setFriendMsg("Sent!");
        setSelectedFile(null); setSelectedFilePath(null); setSendFileName(""); setSendNote("");
        clearSendRing();
      } catch (err: any) { setFriendMsg(err.message || "Send failed"); setRingActive(false); setRingProgress(0); }
      return;
    }
    const input = document.createElement("input");
    input.type = "file";
    input.onchange = async () => {
      const file = input.files?.[0];
      if (!file) return;
      try {
        await sendFileToFriend(friendId, file);
        setFriendMsg("Sent!"); clearSendRing();
      } catch (err: any) { setFriendMsg(err.message || "Send failed"); setRingActive(false); setRingProgress(0); }
    };
    input.click();
  };

  // Send a whole folder as ONE packed archive. Replaces the old loop that
  // did a full P2P handshake per file (hours for a 32k-file tree). The
  // folder is packed to a temp .vorpfolder, sent through the normal single-
  // file pipeline (so the ring + progress just work), and unpacked on the
  // receiver. The temp archive is always cleaned up.
  const sendFolderToFriend = async (friendId: string, folderPath: string) => {
    const friendObj = friends.find(f => f.friendId === friendId);
    const friendName = friendObj?.username || "friend";
    let archivePath = "";
    let queued = false;
    let skipped: string[] = [];
    try {
      setActiveSendFriendId(friendId);
      setRingActive(true); setRingProgress(0);
      setFriendMsg("Packing folder…");
      const { invoke } = await import("@tauri-apps/api/core");
      const packed = await invoke<{ archivePath: string; folderName: string; fileCount: number; totalBytes: number; archiveBytes: number; skipped?: string[] }>(
        "pack_folder", { folderPath }
      );
      archivePath = packed.archivePath;
      skipped = Array.isArray(packed.skipped) ? packed.skipped : [];
      if (packed.fileCount === 0) { setFriendMsg("Folder is empty"); return; }

      // The transfer's filename carries the marker extension; the receiver
      // detects it and unpacks. Small archives load into JS for the buffered
      // P2P engine; big ones stay on disk and stream (streamMode/delta read
      // ranges directly) so a giant folder can't OOM WebView2.
      const archiveName = `${packed.folderName}.vorpfolder`;
      const STREAM_BYTES = 100 * 1024 * 1024;
      let fileObj: File;
      if (packed.archiveBytes <= STREAM_BYTES) {
        const bytes = await invoke<number[] | ArrayBuffer>("read_file_bytes", { path: archivePath });
        const data = bytes instanceof ArrayBuffer ? new Uint8Array(bytes) : new Uint8Array(bytes);
        fileObj = new File([data], archiveName);
      } else {
        fileObj = new File([new Uint8Array(0)], archiveName);
        try { Object.defineProperty(fileObj, "size", { value: packed.archiveBytes, configurable: true, writable: false }); } catch {}
      }

      setFriendMsg(`Sending ${packed.folderName} (${packed.fileCount} file${packed.fileCount === 1 ? "" : "s"})…`);
      const outcome = await sendFileToFriend(friendId, fileObj, { sourcePath: archivePath });
      queued = outcome === "outbox";
      if (!queued) setFriendMsg("Sent!");
      if (skipped.length > 0) {
        // Entries look like "sub/file.txt (locked by another app)"; show
        // just the names.
        const names = skipped.slice(0, 5).map(s => s.replace(/\s+\([^()]*\)$/, ""));
        const more = skipped.length > 5 ? ` and ${skipped.length - 5} more` : "";
        const n = skipped.length;
        showToast(`${n} file${n === 1 ? " was" : "s were"} skipped because another app had ${n === 1 ? "it" : "them"} open: ${names.join(", ")}${more}`, 9000);
      }
    } catch (err: any) {
      if (err?.declined) setFriendMsg(`${friendName} declined`);
      else setFriendMsg(err?.message || "Failed to send folder");
    } finally {
      // Only delete the temp archive if it was actually sent (or failed
      // outright). When the friend is offline the send is PARKED in the
      // outbox as a reference to this exact path, and the drain reads it
      // back when they come online — deleting it here meant a folder sent
      // to an offline friend could never be delivered. (Follow-up: park
      // queued archives somewhere durable, not %TEMP%, so Windows temp
      // cleanup can't remove them before the drain runs.)
      if (archivePath && !queued) {
        try { const { invoke } = await import("@tauri-apps/api/core"); await invoke("remove_temp_archive", { path: archivePath }); } catch {}
      }
      setTimeout(() => { setFriendMsg(""); setRingActive(false); setRingProgress(0); setActiveSendFriendId(null); }, 1500);
    }
  };
  sendFolderToFriendRef.current = sendFolderToFriend;

  // Route a dropped path to the right send: directory → pack+send, file →
  // read+send. Lets a drag-drop onto an open friend send immediately.
  const sendDroppedPathToFriend = async (friendId: string, path: string) => {
    const { invoke } = await import("@tauri-apps/api/core");
    let isDir = false;
    try { isDir = await invoke<boolean>("path_is_dir", { path }); } catch {}
    if (isDir) { await sendFolderToFriend(friendId, path); return; }
    // File: small ones load into JS so the buffered P2P engine has bytes;
    // big ones stay on disk and stream (placeholder + sourcePath) so a large
    // drop can't OOM WebView2. Mirrors handlePickFile / the folder packer.
    const name = path.split(/[\\/]/).pop() || "file";
    let size = 0;
    try { size = await invoke<number>("get_file_size", { path }); } catch {}
    const STREAM_BYTES = 100 * 1024 * 1024;
    let fileObj: File;
    try {
      if (size <= STREAM_BYTES) {
        const bytes = await invoke<number[] | ArrayBuffer>("read_file_bytes", { path });
        const data = bytes instanceof ArrayBuffer ? new Uint8Array(bytes) : new Uint8Array(bytes);
        fileObj = new File([data], name);
      } else {
        fileObj = new File([new Uint8Array(0)], name);
        try { Object.defineProperty(fileObj, "size", { value: size, configurable: true, writable: false }); } catch {}
      }
    } catch {
      // The drag-drop caller swallows errors, so an unreadable drop
      // (locked file, permission denied) used to do nothing at all.
      setActiveSendFriendId(friendId);
      setFriendMsg(`Couldn't read ${name}`);
      clearSendRing();
      return;
    }
    try {
      setActiveSendFriendId(friendId);
      setRingActive(true); setRingProgress(0);
      const outcome = await sendFileToFriend(friendId, fileObj, { sourcePath: path });
      if (outcome !== "outbox") setFriendMsg("Sent!");
      clearSendRing();
    } catch (err: any) {
      setFriendMsg(err?.declined ? "Declined" : (err?.message || "Send failed"));
      setRingActive(false); setRingProgress(0);
    }
  };
  sendDroppedPathToFriendRef.current = sendDroppedPathToFriend;

  // ---- Inbox ----
  // /accept returns a presigned download URL AND deletes the queue row
  // server-side. downloadBlob writes into ~/VORP/ via vorp_save_dir().
  // No cloud-vault round-trip — that flow was removed in v0.6.27.
  const handleQueueAccept = async (queueId: string) => {
    try {
      const res = await api(`/queue/${queueId}/accept`, { method: "POST" });
      const data = await res.json();
      if (!res.ok) { showToast(data.error || "Accept failed"); return; }
      if (data.downloadUrl) {
        await downloadBlob(data.downloadUrl, data.fileName);
      }
      loadQueue();
    } catch (err: any) {
      showToast(err.message || "Download failed");
    }
  };

  const handleQueueDecline = async (queueId: string) => {
    await api(`/queue/${queueId}/decline`, { method: "POST" });
    loadQueue();
  };

  const handleQueueSaveToVault = async (queueId: string) => {
    try {
      const res = await api(`/queue/${queueId}/save-to-vault`, { method: "POST" });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      loadQueue();
    } catch (err: any) {
      alert(err.message || "Couldn't save to your VORP folder");
    }
  };

  // ---- Vault ----
  const handleVaultUpload = () => vaultInputRef.current?.click();

  const handleVaultFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (!files || files.length === 0) return;
    try {
      for (const file of Array.from(files)) {
        const res = await api("/storage/upload", {
          method: "POST",
          body: JSON.stringify({ fileName: file.name, fileSize: file.size, mimeType: file.type, parentFolder: currentFolder }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error);
        const put = await fetch(data.uploadUrl, { method: "PUT", cache: "no-store", body: file });
        if (!put.ok) throw new Error(`upload ${put.status}`);
      }
      loadStorage();
    } catch {}
    e.target.value = "";
  };

  const handleVaultPreview = async (fileId: string, fileName: string) => {
    try {
      const pType = isPreviewable(fileName);
      if (!pType) return;
      const res = await api(`/storage/${fileId}/download`);
      const data = await res.json();
      if (data.downloadUrl) {
        // In Tauri, PDFs don't render in iframes — open in system browser instead
        if (pType === "pdf" && IS_TAURI) {
          (window as any).__TAURI_INTERNALS__?.invoke("open_url", { url: data.downloadUrl })
            .catch(() => window.open(data.downloadUrl, "_blank"));
          return;
        }
        setPreviewUrl(data.downloadUrl);
        setPreviewName(fileName);
        setPreviewType(pType);
      }
    } catch {}
  };

  const handleVaultDownload = async (fileId: string) => {
    try {
      const res = await api(`/storage/${fileId}/download`);
      const data = await res.json();
      if (!res.ok) { showToast(data.error || "Download failed"); return; }
      if (data.downloadUrl) {
        await downloadBlob(data.downloadUrl, data.fileName);
        showToast(`Downloaded ${data.fileName}`);
      }
    } catch (err: any) {
      showToast(err.message || "Download failed");
    }
  };

  // Deleting a big folder may come back with {remaining}: the server
  // removes it in batches, so keep calling until it's gone (capped).
  const deleteStorageItem = async (fileId: string) => {
    for (let i = 0; i < 50; i++) {
      const r = await api(`/storage/${fileId}`, { method: "DELETE" });
      if (!r.ok) return;
      const d = await r.json().catch(() => ({} as any));
      if (!(typeof d?.remaining === "number" && d.remaining > 0)) return;
    }
  };

  const handleVaultDelete = async (fileId: string) => {
    await deleteStorageItem(fileId).catch(() => {});
    loadStorage();
  };

  const handleVaultBulkDelete = async () => {
    if (vaultSelected.size === 0) return;
    await Promise.all(Array.from(vaultSelected).map(id => deleteStorageItem(id).catch(() => {})));
    setVaultSelected(new Set());
    loadStorage();
  };

  const toggleVaultSelect = (fileId: string) => {
    setVaultSelected(prev => {
      const next = new Set(prev);
      if (next.has(fileId)) next.delete(fileId); else next.add(fileId);
      return next;
    });
  };

  // Bulk download all selected files
  const handleVaultBulkDownload = async () => {
    const ids = Array.from(vaultSelected).filter(id => {
      const f = storageFiles.find(sf => sf.fileId === id);
      return f && !f.isFolder;
    });
    for (const id of ids) await handleVaultDownload(id);
  };

  // Bulk move selected to folder
  const handleVaultBulkMove = async (targetFolderId: string) => {
    const ids = Array.from(vaultSelected).filter(id => id !== targetFolderId);
    setStorageFiles(prev => prev.map(f => ids.includes(f.fileId) ? { ...f, parentFolder: targetFolderId } : f));
    setVaultSelected(new Set());
    try {
      await Promise.all(ids.map(id => api(`/storage/${id}/move`, { method: "PATCH", body: JSON.stringify({ parentFolder: targetFolderId }) })));
    } catch { loadStorage(); }
  };

  // Bulk send to friend
  const handleVaultBulkSendFriend = async (friendId: string) => {
    const ids = Array.from(vaultSelected).filter(id => {
      const f = storageFiles.find(sf => sf.fileId === id);
      return f && !f.isFolder;
    });
    if (ids.length === 0) return;
    try {
      const res = await api("/storage/send", {
        method: "POST",
        body: JSON.stringify({ fileIds: ids, recipientId: friendId }),
      });
      const data = await res.json().catch(() => ({} as any));
      if (res.status === 403) throw new Error(NOT_FRIEND_MSG);
      if (!res.ok) throw new Error(data.error || `Send failed (HTTP ${res.status})`);
      setFriendMsg(`${data.sent} file${data.sent > 1 ? "s" : ""} sent!`); setTimeout(() => setFriendMsg(""), 2000);
    } catch (err: any) { setFriendMsg(err.message || "Send failed"); }
    setVaultSelected(new Set());
  };

  const handleVaultRename = async (fileId: string) => {
    if (!renameValue.trim()) return;
    const original = storageFiles.find(f => f.fileId === fileId);
    const extMatch = original && !original.isFolder ? original.name.match(/(\.[^/.]+)$/) : null;
    const ext = extMatch ? extMatch[1] : "";
    const newName = renameValue.trim().endsWith(ext) ? renameValue.trim() : renameValue.trim() + ext;
    await api(`/storage/${fileId}`, { method: "PATCH", body: JSON.stringify({ name: newName }) });
    setRenamingFile(null); setRenameValue("");
    loadStorage();
  };

  const handleCreateFolder = async () => {
    if (!newFolderName.trim()) return;
    try {
      const res = await api("/storage/folder", {
        method: "POST",
        body: JSON.stringify({ name: newFolderName.trim(), parentFolder: currentFolder }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      setCreatingFolder(false);
      setNewFolderName("");
      loadStorage();
    } catch {}
  };

  const navigateToFolder = (folderId: string, folderName: string) => {
    setCurrentFolder(folderId);
    setFolderPath(prev => [...prev, { id: folderId, name: folderName }]);
    setVaultSelected(new Set());
    setVaultMenuOpen(null);
  };

  const navigateUp = () => {
    if (folderPath.length === 0) return;
    const newPath = folderPath.slice(0, -1);
    setFolderPath(newPath);
    setCurrentFolder(newPath.length > 0 ? newPath[newPath.length - 1].id : "");
    setVaultSelected(new Set());
    setVaultMenuOpen(null);
  };

  const navigateToBreadcrumb = (index: number) => {
    if (index < 0) {
      setCurrentFolder("");
      setFolderPath([]);
    } else {
      const newPath = folderPath.slice(0, index + 1);
      setFolderPath(newPath);
      setCurrentFolder(newPath[newPath.length - 1].id);
    }
    setVaultSelected(new Set());
    setVaultMenuOpen(null);
  };

  const handleMoveToFolder = async (fileId: string, targetFolderId: string) => {
    // Optimistic update
    setStorageFiles(prev => prev.map(f => f.fileId === fileId ? { ...f, parentFolder: targetFolderId } : f));
    try {
      await api(`/storage/${fileId}/move`, {
        method: "PATCH",
        body: JSON.stringify({ parentFolder: targetFolderId }),
      });
    } catch {
      loadStorage(); // Revert on failure
    }
  };

  // ---- Vault Interaction System (Explorer-style) ----
  const DRAG_THRESHOLD = 6;
  const isMobileDevice = () => "ontouchstart" in window || navigator.maxTouchPoints > 0;

  // Single-click: preview (fall back to download). Ctrl/Shift select via modifier.
  // Plain selection is reserved for the checkbox + right-click menu.
  const handleVaultItemClick = (e: React.MouseEvent, fileId: string, index: number, filtered: StorageFile[]) => {
    if (vaultInteraction.current.moved) return;
    const file = storageFiles.find(f => f.fileId === fileId);
    if (e.ctrlKey || e.metaKey) {
      toggleVaultSelect(fileId);
      lastSelectedIdx.current = index;
      return;
    }
    if (e.shiftKey && lastSelectedIdx.current >= 0) {
      const start = Math.min(lastSelectedIdx.current, index);
      const end = Math.max(lastSelectedIdx.current, index);
      const range = new Set(filtered.slice(start, end + 1).map(f => f.fileId));
      setVaultSelected(range);
      return;
    }
    if (file?.isFolder) {
      navigateToFolder(fileId, file.name);
      return;
    }
    if (!file) return;
    // Clear any stale selection from a prior range-select so the card
    // styling doesn't stay highlighted while previewing.
    if (vaultSelected.size > 0) setVaultSelected(new Set());
    const pType = isPreviewable(file.name);
    if (pType) {
      handleVaultPreview(fileId, file.name);
    } else {
      // Not previewable — fall back to download with a confirmation toast.
      handleVaultDownload(fileId);
    }
  };

  // Context menu (right-click desktop / long-press mobile)
  const handleVaultContextMenu = (e: React.MouseEvent, fileId: string) => {
    e.preventDefault();
    e.stopPropagation();
    if (!vaultSelected.has(fileId)) setVaultSelected(new Set([fileId]));
    const MENU_W = 200, MENU_H = 600;
    const x = e.clientX + 8 + MENU_W > window.innerWidth  ? e.clientX - MENU_W - 4 : e.clientX + 8;
    const y = e.clientY + 8 + MENU_H > window.innerHeight ? window.innerHeight - MENU_H - 8 : e.clientY + 8;
    setVaultContextMenu({ x, y });
  };

  // Marquee selection helpers
  const getMarqueeSelectedIds = (rect: { x: number; y: number; w: number; h: number }) => {
    const ids: string[] = [];
    const grid = vaultGridRef.current;
    if (!grid) return ids;
    const cards = grid.querySelectorAll<HTMLElement>("[data-vault-id]");
    const rx = Math.min(rect.x, rect.x + rect.w);
    const ry = Math.min(rect.y, rect.y + rect.h);
    const rw = Math.abs(rect.w);
    const rh = Math.abs(rect.h);
    cards.forEach(card => {
      const b = card.getBoundingClientRect();
      if (b.left < rx + rw && b.right > rx && b.top < ry + rh && b.bottom > ry) {
        ids.push(card.dataset.vaultId!);
      }
    });
    return ids;
  };

  // Pointer down on empty grid space → marquee; on item → prepare drag
  const onVaultGridPointerDown = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    const tag = (e.target as HTMLElement).tagName;
    if (tag === "BUTTON" || tag === "INPUT" || tag === "SELECT" || tag === "LABEL" || tag === "A") return;
    if ((e.target as HTMLElement).closest(".vault-card-dropdown, .vault-card-menu-btn, .vault-portal-menu, .vault-fab, .vault-context-menu, .section-header, .btn, .vault-fab-dropdown")) return;

    const i = vaultInteraction.current;
    i.startX = e.clientX;
    i.startY = e.clientY;
    i.pointerId = e.pointerId;
    i.moved = false;

    // Check if we clicked on a vault item
    const itemEl = (e.target as HTMLElement).closest<HTMLElement>("[data-vault-id]");
    if (itemEl) {
      const fileId = itemEl.dataset.vaultId!;
      i.mode = "drag";
      // Prep drag items without touching selection state — let onClick handle selection
      i.dragItems = vaultSelected.has(fileId) ? Array.from(vaultSelected) : [fileId];
      // On mobile, use long press to activate drag
      if (isMobileDevice()) {
        i.longPressTimer = window.setTimeout(() => {
          i.moved = true; // force drag mode
          activateDrag(e.clientX, e.clientY);
        }, 300);
      }
    } else {
      // Empty space → marquee (desktop only) or clear selection
      if (!isMobileDevice()) {
        i.mode = "marquee";
        if (!e.shiftKey && !e.ctrlKey) setVaultSelected(new Set());
      } else {
        setVaultSelected(new Set());
        setVaultContextMenu(null);
        i.mode = "none";
        return;
      }
    }
    // Use window listeners instead of setPointerCapture so click events still fire on cards.
    // Listen for pointercancel too so alt-tab / window blur can't ppuleave stale listeners.
    window.addEventListener("pointermove", onVaultGridPointerMove as any, { passive: true });
    window.addEventListener("pointerup", onVaultGridPointerUp);
    window.addEventListener("pointercancel", onVaultGridPointerUp);
  };

  const activateDrag = (x: number, y: number) => {
    const i = vaultInteraction.current;
    const items = i.dragItems.length > 0 ? i.dragItems : Array.from(vaultSelected);
    i.dragItems = items;
    setVaultDragging(items);
    // Create stacked ghost
    const ghost = document.createElement("div");
    ghost.className = "vault-drag-ghost";
    const first = storageFiles.find(f => f.fileId === items[0]);
    // DOM building, not innerHTML: file names are user/peer controlled.
    const ghostName = document.createElement("span");
    ghostName.className = "vault-ghost-name";
    ghostName.textContent = first?.name || "File";
    ghost.appendChild(ghostName);
    if (items.length > 1) {
      const ghostCount = document.createElement("span");
      ghostCount.className = "vault-ghost-count";
      ghostCount.textContent = `+${items.length - 1}`;
      ghost.appendChild(ghostCount);
    }
    ghost.style.left = `${x}px`;
    ghost.style.top = `${y}px`;
    document.body.appendChild(ghost);
    i.ghostEl = ghost;
  };

  const onVaultGridPointerMove = (e: React.PointerEvent) => {
    const i = vaultInteraction.current;
    if (i.mode === "none") return;
    const dx = e.clientX - i.startX;
    const dy = e.clientY - i.startY;
    const dist = Math.abs(dx) + Math.abs(dy);

    if (!i.moved && dist < DRAG_THRESHOLD) return;

    if (!i.moved) {
      i.moved = true;
      if (i.longPressTimer) { clearTimeout(i.longPressTimer); i.longPressTimer = null; }
    }

    if (i.mode === "marquee") {
      const rect = { x: i.startX, y: i.startY, w: dx, h: dy };
      setMarqueeRect(rect);
      const ids = getMarqueeSelectedIds(rect);
      setVaultSelected(new Set(ids));
    } else if (i.mode === "drag") {
      if (!i.ghostEl) activateDrag(e.clientX, e.clientY);
      if (i.ghostEl) {
        i.ghostEl.style.left = `${e.clientX}px`;
        i.ghostEl.style.top = `${e.clientY}px`;
      }
      // Hit-test for folder drop targets
      if (i.ghostEl) i.ghostEl.style.pointerEvents = "none";
      const el = document.elementFromPoint(e.clientX, e.clientY);
      if (i.ghostEl) i.ghostEl.style.pointerEvents = "";
      const card = el?.closest<HTMLElement>("[data-vault-folder-id]");
      const folderId = card?.dataset.vaultFolderId || null;
      if (folderId !== i.dropTarget) {
        if (i.autoOpenTimer) { clearTimeout(i.autoOpenTimer); i.autoOpenTimer = null; }
        i.dropTarget = folderId;
        setVaultDropTarget(folderId);
        if (folderId) {
          i.autoOpenTimer = window.setTimeout(() => {
            const folder = storageFiles.find(f => f.fileId === folderId);
            if (folder) navigateToFolder(folderId, folder.name);
          }, 1000);
        }
      }
    }
  };

  const onVaultGridPointerUp = () => {
    // Remove both listeners we added in onPointerDown.
    window.removeEventListener("pointermove", onVaultGridPointerMove as any);
    window.removeEventListener("pointerup", onVaultGridPointerUp);
    window.removeEventListener("pointercancel", onVaultGridPointerUp);

    const i = vaultInteraction.current;
    if (i.longPressTimer) { clearTimeout(i.longPressTimer); i.longPressTimer = null; }
    if (i.autoOpenTimer) { clearTimeout(i.autoOpenTimer); i.autoOpenTimer = null; }

    if (i.mode === "drag" && i.moved && i.dropTarget) {
      const toMove = i.dragItems.filter(id => id !== i.dropTarget);
      if (toMove.length > 0) {
        // Move all dragged items to the target folder
        const targetId = i.dropTarget;
        setStorageFiles(prev => prev.map(f => toMove.includes(f.fileId) ? { ...f, parentFolder: targetId } : f));
        setVaultSelected(new Set());
        Promise.all(toMove.map(id =>
          api(`/storage/${id}/move`, { method: "PATCH", body: JSON.stringify({ parentFolder: targetId }) })
        )).catch(() => loadStorage());
      }
    }

    if (i.ghostEl) { i.ghostEl.remove(); i.ghostEl = null; }
    setVaultDragging([]);
    setVaultDropTarget(null);
    setMarqueeRect(null);

    const wasDrag = i.moved;
    i.mode = "none";
    i.dragItems = [];
    i.dropTarget = null;
    i.moved = false;

    // Suppress click after drag
    if (wasDrag) {
      requestAnimationFrame(() => { i.moved = false; });
      i.moved = true;
      setTimeout(() => { i.moved = false; }, 100);
    }
  };

  // Global cleanup
  useEffect(() => {
    const cleanup = () => {
      const i = vaultInteraction.current;
      if (i.mode !== "none") onVaultGridPointerUp();
    };
    window.addEventListener("pointerup", cleanup);
    window.addEventListener("pointercancel", cleanup);
    return () => { window.removeEventListener("pointerup", cleanup); window.removeEventListener("pointercancel", cleanup); };
  }, []);

  // Close context menu on click outside or ESC
  useEffect(() => {
    if (!vaultContextMenu) return;
    const close = () => setVaultContextMenu(null);
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setVaultContextMenu(null); };
    window.addEventListener("pointerdown", close);
    window.addEventListener("keydown", onKey);
    return () => { window.removeEventListener("pointerdown", close); window.removeEventListener("keydown", onKey); };
  }, [vaultContextMenu]);

  // ---- Blocklist ----
  const loadBlockedUsers = async () => {
    try {
      const res = await api("/friends/blocked");
      const data = await res.json();
      if (data.blocked) setBlockedUsers(data.blocked);
    } catch {}
  };

  const handleBlockUser = async (targetUserId: string) => {
    // Optimistic UI everywhere: drop them from contacts AND insert
    // them into the blocked list in the same render so the Settings
    // Privacy view + sidebar update instantly instead of after the
    // /friends/block + /friends DELETE + loadBlockedUsers + loadFriends
    // round-trips (which was the lag the user noticed).
    const target = friends.find(f => f.friendId === targetUserId);
    setFriends(prev => prev.filter(f => f.friendId !== targetUserId));
    setBlockedUsers(prev => prev.some(u => u.userId === targetUserId)
      ? prev
      : [...prev, { userId: targetUserId, username: target?.username || "", tag: target?.tag || "" }]);
    try {
      await api("/friends/block", { method: "POST", body: JSON.stringify({ targetUserId }) });
      await api(`/friends/${targetUserId}`, { method: "DELETE" }).catch(() => {});
      // Reconcile against the server in the background — drops the
      // record back in if either call actually failed.
      loadBlockedUsers();
      loadFriends();
    } catch {
      // Roll back the optimistic block on hard failure.
      if (target) setFriends(prev => [...prev, target]);
      setBlockedUsers(prev => prev.filter(u => u.userId !== targetUserId));
    }
  };

  const handleUnblockUser = async (targetUserId: string) => {
    // Optimistic remove first, then API. If the call fails we put
    // the entry back so the user can retry.
    const target = blockedUsers.find(u => u.userId === targetUserId);
    setBlockedUsers(prev => prev.filter(u => u.userId !== targetUserId));
    try {
      await api(`/friends/block/${targetUserId}`, { method: "DELETE" });
    } catch {
      if (target) setBlockedUsers(prev => [...prev, target]);
    }
  };

  // ---- View Profile ----
  const handleViewProfile = async (userId: string) => {
    try {
      const res = await api(`/auth/profile/${userId}`);
      const data = await res.json();
      if (data.userId) setProfileModal(data);
    } catch {}
  };

  // ---- Settings ----
  const handleChangePassword = async () => {
    setSettingsMsg("");
    try {
      const res = await api("/auth/change-password", {
        method: "POST",
        body: JSON.stringify({ currentPassword: currentPw, newPassword: newPw }),
      });
      const data = await res.json();
      if (!res.ok) { setSettingsMsg(data.error); return; }
      // Changing the password signs out every other session server-side;
      // keep THIS device signed in with the fresh token the server returns.
      if (typeof data.token === "string" && data.token) {
        localStorage.setItem("vorp_token", data.token);
        if (IS_TAURI_EARLY) (window as any).__TAURI_INTERNALS__?.invoke("set_shared_token", { token: data.token }).catch(() => {});
      }
      setSettingsMsg("Password changed!"); setCurrentPw(""); setNewPw("");
    } catch { setSettingsMsg("Failed"); }
  };


  // ---- Profile ----
  const handleChangeUsername = async () => {
    setProfileMsg("");
    const trimmed = newUsername.trim().toLowerCase();
    if (!/^[a-z0-9_]{3,20}$/.test(trimmed)) {
      setProfileMsg("3–20 letters, numbers, or underscores");
      return;
    }
    try {
      const res = await api("/auth/set-username", {
        method: "POST",
        body: JSON.stringify({ username: trimmed }),
      });
      const data = await res.json();
      if (!res.ok) { setProfileMsg(data.error || "Failed"); return; }
      // Server returns a fresh JWT with the new username baked in —
      // swap it so subsequent requests carry the new identity, otherwise
      // the next API call will rehydrate the user from the old token.
      localStorage.setItem("vorp_token", data.token);
      if (IS_TAURI_EARLY) (window as any).__TAURI_INTERNALS__?.invoke("set_shared_token", { token: data.token }).catch(() => {});
      setUser(data.user);
      setEditingUsername(false);
      setProfileMsg("Username updated!");
      setTimeout(() => setProfileMsg(""), 2000);
    } catch { setProfileMsg("Failed"); }
  };

  // ---- 2FA ----
  const loadTotpStatus = async () => {
    try {
      const res = await api("/auth/2fa/status");
      if (res.ok) setTotpStatus(await res.json());
    } catch { /* leave null */ }
  };

  // Auto-refresh when Profile or Settings becomes visible — both
  // surface the 2FA status now; lazy-load once per session so we don't
  // burn a request on every view change.
  useEffect(() => {
    if ((view === "profile" || view === "settings") && user && totpStatus === null) loadTotpStatus();
  }, [view, user, totpStatus]);

  const handleStartTotpEnroll = async () => {
    setTotpMsg(""); setTotpEnrollCode("");
    try {
      const res = await api("/auth/2fa/enroll", { method: "POST" });
      const data = await res.json();
      if (!res.ok) { setTotpMsg(data.error || "Couldn't start enrollment"); return; }
      // Render the otpauth URI into a data-URL QR image so the modal
      // shows it inline — qrcode lib is ~6 kB gzipped, no network call.
      const { toDataURL } = await import("qrcode");
      const qrDataUrl = await toDataURL(data.otpauthUri, { width: 220, margin: 1, color: { dark: "#0a0a0a", light: "#ffffff" } });
      setTotpEnroll({ step: "qr", secret: data.secret, otpauthUri: data.otpauthUri, qrDataUrl });
    } catch (e: any) { setTotpMsg(e?.message || "Couldn't start enrollment"); }
  };

  // Turning 2FA on/off signs every other device out; the server sends this
  // device a fresh token so it stays signed in.
  const keepRotatedSession = (data: any) => {
    if (typeof data?.token !== "string") return;
    localStorage.setItem("vorp_token", data.token);
    if (IS_TAURI_EARLY) (window as any).__TAURI_INTERNALS__?.invoke("set_shared_token", { token: data.token }).catch(() => {});
  };

  const handleConfirmTotp = async () => {
    setTotpMsg("");
    if (!/^\d{6}$/.test(totpEnrollCode)) { setTotpMsg("Enter the 6-digit code from your authenticator app"); return; }
    try {
      const res = await api("/auth/2fa/confirm", {
        method: "POST",
        body: JSON.stringify({ code: totpEnrollCode, rotateSession: true }),
      });
      const data = await res.json();
      if (!res.ok) { setTotpMsg(data.error || "Wrong code"); return; }
      keepRotatedSession(data);
      setTotpEnroll(prev => prev ? { ...prev, step: "backup", backupCodes: data.backupCodes } : prev);
      setTotpEnrollCode("");
      loadTotpStatus();
    } catch (e: any) { setTotpMsg(e?.message || "Wrong code"); }
  };

  const handleDisableTotp = async () => {
    setTotpMsg("");
    if (!totpDisableCode) { setTotpMsg("Enter your authenticator code (or a backup code) to disable 2FA"); return; }
    try {
      const res = await api("/auth/2fa/disable", {
        method: "POST",
        body: JSON.stringify({ code: totpDisableCode, rotateSession: true }),
      });
      const data = await res.json();
      if (!res.ok) { setTotpMsg(data.error || "Wrong code"); return; }
      keepRotatedSession(data);
      setTotpDisableOpen(false);
      setTotpDisableCode("");
      loadTotpStatus();
    } catch (e: any) { setTotpMsg(e?.message || "Wrong code"); }
  };

  const handleUpdateBio = async () => {
    setProfileMsg("");
    try {
      const res = await api("/auth/profile", {
        method: "PUT",
        body: JSON.stringify({ bio: profileBio }),
      });
      const data = await res.json();
      if (!res.ok) { setProfileMsg(data.error); return; }
      setUser(data);
      setProfileMsg("Bio updated!");
      setTimeout(() => setProfileMsg(""), 2000);
    } catch { setProfileMsg("Failed"); }
  };

  const handleProfilePicSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (!file.type.startsWith("image/")) { setProfileMsg("Must be an image file"); return; }
    if (file.size > 5 * 1024 * 1024) { setProfileMsg("Image must be under 5MB"); return; }
    cropFileRef.current = file;
    const reader = new FileReader();
    reader.onload = () => {
      setCropSrc(reader.result as string);
      setCropScale(1);
      setCropOffset({ x: 0, y: 0 });
      setCropImgDisplaySize({ w: CROP_SIZE, h: CROP_SIZE });
    };
    reader.readAsDataURL(file);
    e.target.value = "";
  };

  const handleCropConfirm = async () => {
    if (!cropSrc || !cropCanvasRef.current) return;
    const canvas = cropCanvasRef.current;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const img = cropImgRef.current;
    if (!img || !img.naturalWidth) return;

    const size = 256;
    canvas.width = size;
    canvas.height = size;
    ctx.clearRect(0, 0, size, size);

    // Scale image to cover the 256x256 canvas, applying user's zoom + pan
    const imgW = img.naturalWidth;
    const imgH = img.naturalHeight;
    const coverScale = Math.max(size / imgW, size / imgH) * cropScale;
    const drawW = imgW * coverScale;
    const drawH = imgH * coverScale;
    // Center + apply user offset (scaled from 200px preview space to 256px canvas)
    const drawX = (size - drawW) / 2 + cropOffset.x * (size / CROP_SIZE);
    const drawY = (size - drawH) / 2 + cropOffset.y * (size / CROP_SIZE);

    ctx.drawImage(img, drawX, drawY, drawW, drawH);

    canvas.toBlob(async (blob) => {
      if (!blob) return;
      setProfileMsg("");
      setCropSrc(null);
      try {
        const res = await api("/auth/profile-pic", {
          method: "POST",
          // size: the server signs the S3 PUT for exactly this many bytes (max 2 MB).
          body: JSON.stringify({ contentType: "image/png", size: blob.size }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error);
        const put = await fetch(data.uploadUrl, { method: "PUT", cache: "no-store", body: blob, headers: { "Content-Type": "image/png" } });
        if (!put.ok) throw new Error("Upload failed");
        setProfilePicViewUrl(data.viewUrl);
        setProfileMsg("Profile picture updated!");
        setTimeout(() => setProfileMsg(""), 2000);
        // Refresh user data so header avatar also updates
        const me = await api("/auth/me"); const meData = await me.json();
        if (meData.userId) setUser(meData);
      } catch (err: any) { setProfileMsg(err.message || "Upload failed"); }
    }, "image/png");
  };

  // refreshProfile removed — unused

  // ─── Persistent P2P plumbing ────────────────────────────────────
  // Initiator establishes a 4-channel WebRTC connection in the
  // background once a friend comes online. Channels stay open and are
  // reused by sendFileToFriend for instant sends (no negotiation wait).
  // Returns the session if it opened in time, otherwise null.
  // ICE "disconnected" on a long-lived peer usually means the path died
  // (Wi-Fi switch, sleep). Give it 5 s to recover on its own, then treat
  // the channel as dead so the next send renegotiates instead of writing
  // into a black hole. Only tears down if this pc is still the session's.
  const watchPersistentIce = (pc: RTCPeerConnection, friendId: string, tag: string) => {
    let t: ReturnType<typeof setTimeout> | undefined;
    pc.oniceconnectionstatechange = () => {
      const s = pc.iceConnectionState;
      console.log(`[persistent-p2p] ${friendId.slice(0, 8)}${tag} iceConnectionState: ${s}`);
      if (s === "disconnected") {
        if (t === undefined) t = setTimeout(() => {
          t = undefined;
          if (pc.iceConnectionState === "disconnected" && persistentPeersRef.current.get(friendId)?.pc === pc) {
            teardownPersistentPeerRef.current?.(friendId, "ice-disconnected-5s");
          }
        }, 5000);
      } else if (t !== undefined) { clearTimeout(t); t = undefined; }
    };
  };
  const teardownPersistentPeerRef = useRef<((friendId: string, reason: string) => void) | null>(null);
  const establishPersistentPeer = useCallback(async (friendId: string): Promise<PeerSession | null> => {
    if (!isPersistentP2PEnabled() || !user) return null;
    const ws = flowWsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return null;
    const map = persistentPeersRef.current;
    const existing = map.get(friendId);
    if (existing && (existing.state === "establishing" || existing.state === "open")) return existing;

    // Critical: TURN credentials are fetched lazily by prefetchTurnServers.
    // If we skip this and the cache is empty, getIceServersSync returns
    // only STUN — no `relay` candidates — and direct P2P fails when both
    // peers are behind symmetric NAT. v0.6.24 logs confirmed this was the
    // cause of `iceConnectionState: disconnected → failed` on warmup PCs.
    await ensureFreshTurn();

    const roomId = `warm-${user.userId}-${friendId}-${Date.now()}`;
    const pc = new RTCPeerConnection({ iceServers: getIceServersSync(), iceTransportPolicy: "all" });
    const session: PeerSession = {
      pc, channels: [], state: "establishing",
      establishedAt: 0, roomId, rtcHandler: () => {}, initiator: true,
    };
    map.set(friendId, session);
    console.log(`[persistent-p2p] establishing → ${friendId.slice(0, 8)} room=${roomId}`);

    pc.onconnectionstatechange = () => {
      const s = pc.connectionState;
      console.log(`[persistent-p2p] ${friendId.slice(0, 8)} connectionState: ${s}`);
      if (s === "failed" || s === "closed") {
        teardownPersistentPeer(friendId, "connection-state-" + s);
      }
    };
    watchPersistentIce(pc, friendId, "");
    pc.onicegatheringstatechange = () => console.log(`[persistent-p2p] ${friendId.slice(0, 8)} iceGatheringState: ${pc.iceGatheringState}`);
    const pendingCandidates: RTCIceCandidateInit[] = [];
    let hasRemote = false;
    pc.onicecandidate = (e) => {
      if (e.candidate) {
        console.log(`[persistent-p2p] ${friendId.slice(0, 8)} sent ICE candidate type=${e.candidate.type}`);
        ws.send(JSON.stringify({ type: "ice-candidate", candidate: e.candidate.toJSON() }));
      }
    };
    const rtcHandler = (msg: any) => {
      if (msg.type === "answer") {
        pc.setRemoteDescription(msg.sdp).then(() => {
          hasRemote = true;
          pendingCandidates.forEach(c => pc.addIceCandidate(new RTCIceCandidate(c)).catch(() => {}));
          pendingCandidates.length = 0;
        }).catch(() => {});
      } else if (msg.type === "ice-candidate" && msg.candidate) {
        if (hasRemote) pc.addIceCandidate(new RTCIceCandidate(msg.candidate)).catch(() => {});
        else pendingCandidates.push(msg.candidate);
      }
    };
    session.rtcHandler = rtcHandler;
    flowRtcHandlersRef.current.add(rtcHandler);

    // Sender owns the room. Critical: we MUST wait for `peer-joined`
    // (server fires this when the receiver runs join-room) before
    // sending the offer. Otherwise the offer broadcasts into a room
    // with only the sender present and the receiver never sees it.
    // This was the v0.6.22 race that caused both sides to timeout.
    ws.send(JSON.stringify({ type: "create-room", roomId, role: "sender" }));
    // Initiator side: the 4 "vorp-N" channels are created by us; we
    // don't see ondatachannel for those. But the OTHER side can later
    // open a "prestage" channel for v0.8.0-push, and we need to handle
    // that ondatachannel event. Without this handler, prestage pushes
    // from the other side land in a void.
    pc.ondatachannel = (e) => {
      const ch = e.channel;
      ch.binaryType = "arraybuffer";
      if (ch.label === "prestage") {
        handlePrestageChannel(ch, friendId);
      }
      // Any non-"prestage" channel from the other side is unexpected
      // here — engine channels are created by THIS side, not received.
    };
    const channels: RTCDataChannel[] = [];
    for (let i = 0; i < 4; i++) {
      const ch = pc.createDataChannel(`vorp-${i}`, { ordered: false, maxRetransmits: 0 });
      ch.binaryType = "arraybuffer";
      channels.push(ch);
    }
    session.channels = channels;
    ws.send(JSON.stringify({ type: "peer-warmup-request", toUserId: friendId, roomId }));

    // Wait up to 5s for the receiver to join the room. The signaling
    // server emits `peer-joined` to the room creator on join.
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => {
        flowRtcHandlersRef.current.delete(joinHandler);
        reject(new Error("peer-joined-timeout"));
      }, 5000);
      const joinHandler = (msg: any) => {
        if (msg.type === "peer-joined") {
          clearTimeout(timeout);
          flowRtcHandlersRef.current.delete(joinHandler);
          resolve();
        }
      };
      flowRtcHandlersRef.current.add(joinHandler);
    });

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    ws.send(JSON.stringify({ type: "offer", sdp: offer }));

    try {
      await Promise.race([
        Promise.all(channels.map(ch =>
          ch.readyState === "open"
            ? Promise.resolve()
            : new Promise<void>(resolve => { ch.onopen = () => resolve(); })
        )),
        new Promise<never>((_, r) => setTimeout(() => r(new Error("warmup-timeout")), 20000)),
      ]);
      session.state = "open";
      session.establishedAt = Date.now();
      console.log(`[persistent-p2p] OPEN ${friendId.slice(0, 8)} (${channels.length} channels)`);
      return session;
    } catch (e) {
      console.warn(`[persistent-p2p] failed ${friendId.slice(0, 8)}:`, e);
      teardownPersistentPeer(friendId, "establish-failed");
      return null;
    }
  }, [user?.userId]);

  const teardownPersistentPeer = useCallback((friendId: string, reason: string) => {
    const map = persistentPeersRef.current;
    const session = map.get(friendId);
    if (!session) return;
    console.log(`[persistent-p2p] teardown ${friendId.slice(0, 8)} reason=${reason}`);
    session.state = "closed";
    flowRtcHandlersRef.current.delete(session.rtcHandler);
    try { session.channels.forEach(ch => ch.close()); } catch {}
    try { session.pc.close(); } catch {}
    map.delete(friendId);
  }, []);
  teardownPersistentPeerRef.current = teardownPersistentPeer;

  // Heartbeat — every 25s send a 1-byte ping on channel 0 of each open
  // session. Keeps NAT bindings alive (typical UDP NAT timeout is 30s)
  // and surfaces dead connections so we can tear them down before the
  // next send hits a black hole.
  useEffect(() => {
    if (!isPersistentP2PEnabled()) return;
    const tick = () => {
      const map = persistentPeersRef.current;
      const ping = new Uint8Array([0]);
      for (const [friendId, session] of map.entries()) {
        if (session.state !== "open") continue;
        const ch = session.channels[0];
        if (!ch || ch.readyState !== "open") {
          teardownPersistentPeer(friendId, "channel-closed");
          continue;
        }
        try { ch.send(ping); }
        catch (e) {
          console.warn(`[persistent-p2p] heartbeat threw for ${friendId.slice(0, 8)}:`, e);
          teardownPersistentPeer(friendId, "heartbeat-throw");
        }
      }
    };
    const id = window.setInterval(tick, 25_000);
    return () => clearInterval(id);
  }, [teardownPersistentPeer]);

  // Receive-side: when a `peer-warmup-incoming` lands, set up the
  // mirror PC. Joins the same room, awaits offer, sends answer. Channels
  // are received via ondatachannel and saved once all 4 are open.
  const acceptPeerWarmup = useCallback(async (fromUserId: string, roomId: string) => {
    if (!isPersistentP2PEnabled() || !user) return;
    const ws = flowWsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    const map = persistentPeersRef.current;
    const existing = map.get(fromUserId);
    if (existing && existing.state !== "closed" && existing.state !== "failed") return;

    // See note in establishPersistentPeer — both sides must populate the
    // TURN cache before constructing the PC, otherwise no `relay`
    // candidates get gathered and ICE check has no fallback when both
    // peers are NAT'd.
    await ensureFreshTurn();

    const pc = new RTCPeerConnection({ iceServers: getIceServersSync(), iceTransportPolicy: "all" });
    const session: PeerSession = {
      pc, channels: [], state: "establishing",
      establishedAt: 0, roomId, rtcHandler: () => {}, initiator: false,
    };
    map.set(fromUserId, session);
    console.log(`[persistent-p2p] accepting ← ${fromUserId.slice(0, 8)} room=${roomId}`);

    pc.onconnectionstatechange = () => {
      const s = pc.connectionState;
      console.log(`[persistent-p2p] ${fromUserId.slice(0, 8)} (recv) connectionState: ${s}`);
      if (s === "failed" || s === "closed") {
        teardownPersistentPeer(fromUserId, "connection-state-" + s);
      }
    };
    watchPersistentIce(pc, fromUserId, " (recv)");
    pc.onicegatheringstatechange = () => console.log(`[persistent-p2p] ${fromUserId.slice(0, 8)} (recv) iceGatheringState: ${pc.iceGatheringState}`);
    const pendingCandidates: RTCIceCandidateInit[] = [];
    let hasRemote = false;
    pc.onicecandidate = (e) => {
      if (e.candidate) {
        console.log(`[persistent-p2p] ${fromUserId.slice(0, 8)} (recv) sent ICE candidate type=${e.candidate.type}`);
        ws.send(JSON.stringify({ type: "ice-candidate", candidate: e.candidate.toJSON() }));
      }
    };

    const incomingChannels: RTCDataChannel[] = [];
    const channelOpenPromises: Promise<void>[] = [];
    pc.ondatachannel = (e) => {
      const ch = e.channel;
      ch.binaryType = "arraybuffer";
      // v0.8.0-push: "prestage" channel is ephemeral, opened by the
      // sender on-demand to push chunks for predictive prestaging. It
      // is NOT part of the 4-channel engine pool — route to its own
      // handler so it doesn't pollute persistentPeer.channels.
      if (ch.label === "prestage") {
        handlePrestageChannel(ch, fromUserId);
        return;
      }
      incomingChannels.push(ch);
      channelOpenPromises.push(
        ch.readyState === "open"
          ? Promise.resolve()
          : new Promise<void>(resolve => { ch.onopen = () => resolve(); })
      );
      if (incomingChannels.length === 4) session.channels = incomingChannels;
    };

    const rtcHandler = (msg: any) => {
      if (msg.type === "offer") {
        pc.setRemoteDescription(msg.sdp).then(async () => {
          hasRemote = true;
          pendingCandidates.forEach(c => pc.addIceCandidate(new RTCIceCandidate(c)).catch(() => {}));
          pendingCandidates.length = 0;
          const answer = await pc.createAnswer();
          await pc.setLocalDescription(answer);
          ws.send(JSON.stringify({ type: "answer", sdp: answer }));
        }).catch(() => {});
      } else if (msg.type === "ice-candidate" && msg.candidate) {
        if (hasRemote) pc.addIceCandidate(new RTCIceCandidate(msg.candidate)).catch(() => {});
        else pendingCandidates.push(msg.candidate);
      }
    };
    session.rtcHandler = rtcHandler;
    flowRtcHandlersRef.current.add(rtcHandler);
    ws.send(JSON.stringify({ type: "join-room", roomId, role: "receiver" }));

    try {
      await Promise.race([
        // Wait for at least 4 channels to all open. Sender opens 4
        // immediately; we collect them via ondatachannel.
        new Promise<void>((resolve, reject) => {
          const check = setInterval(() => {
            if (incomingChannels.length >= 4 && incomingChannels.every(c => c.readyState === "open")) {
              clearInterval(check); resolve();
            }
          }, 50);
          setTimeout(() => { clearInterval(check); reject(new Error("warmup-channels-timeout")); }, 8000);
        }),
      ]);
      session.state = "open";
      session.establishedAt = Date.now();
      console.log(`[persistent-p2p] OPEN (recv) ${fromUserId.slice(0, 8)} (${session.channels.length} channels)`);
    } catch (e) {
      console.warn(`[persistent-p2p] accept failed ${fromUserId.slice(0, 8)}:`, e);
      teardownPersistentPeer(fromUserId, "accept-failed");
    }
  }, [user?.userId]);

  // Keep friendsRef in sync so WS handler can access current friends without stale closure
  useEffect(() => { friendsRef.current = friends; }, [friends]);

  // Re-register on the signaling server when friends or discovery setting changes
  useEffect(() => {
    const ws = flowWsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN || !user) return;
    const acceptedIds = friendsRef.current.filter(f => f.status === "accepted").map(f => f.friendId);
    ws.send(JSON.stringify({ type: "register", userId: user.userId, username: user.username, tag: user.tag, friendIds: acceptedIds, token: localStorage.getItem("vorp_token") || undefined }));
  }, [friends]);

  // ---- Flow WebSocket (persistent presence + P2P signaling) ----
  useEffect(() => {
    if (!user) return;
    let ws: WebSocket | null = null;
    let reconnectTimer: number | undefined;
    let heartbeat: number | undefined;
    let dead = false;
    let retryAttempt = 0;
    let hasEverConnected = false;
    let lastRxAt = Date.now();
    let pongSeen = false;

    const clearHeartbeat = () => {
      if (heartbeat !== undefined) {
        clearInterval(heartbeat);
        heartbeat = undefined;
      }
    };

    const connect = () => {
      if (dead) return;
      const signalUrl = new URL(SIGNAL_URL);
      if (user?.userId) signalUrl.searchParams.set("uid", user.userId);
      ws = new WebSocket(signalUrl.toString());
      flowWsRef.current = ws;

      ws.onopen = () => {
        if (retryAttempt > 0) console.log("[WS] reconnected to", SIGNAL_URL);
        else console.log("[WS] connected to", SIGNAL_URL);
        hasEverConnected = true;
        retryAttempt = 0;
        setFlowWsConnected(true);
        const acceptedIds = friendsRef.current.filter(f => f.status === "accepted").map(f => f.friendId);
        ws?.send(JSON.stringify({ type: "register", userId: user.userId, username: user.username, tag: user.tag, friendIds: acceptedIds, token: localStorage.getItem("vorp_token") || undefined }));
      };

      ws.onmessage = (e) => {
        lastRxAt = Date.now();
        try {
          const msg = JSON.parse(e.data);
          if (msg?.type === "pong") { pongSeen = true; return; }
          // Route all messages to active RTC handlers first
          flowRtcHandlersRef.current.forEach(h => h(msg));
          // Handle flow-level messages
          switch (msg.type) {
            // nearby-users removed — no discovery
            case "presence-snapshot":
              // Snapshot is authoritative — clear any pending offline
              // timers and reset the live set.
              for (const t of pendingOfflineTimersRef.current.values()) clearTimeout(t);
              pendingOfflineTimersRef.current.clear();
              setOnlineFriendIds(new Set(Array.isArray(msg.friendIds) ? msg.friendIds : []));
              break;
            case "friend-online":
              if (typeof msg.userId === "string") {
                // Cancel any pending offline timer (debounce flapping).
                const pending = pendingOfflineTimersRef.current.get(msg.userId);
                if (pending) {
                  clearTimeout(pending);
                  pendingOfflineTimersRef.current.delete(msg.userId);
                }
                setOnlineFriendIds(prev => {
                  if (prev.has(msg.userId)) return prev;
                  const next = new Set(prev); next.add(msg.userId); return next;
                });
                // Persistent P2P: warm a channel to this friend so the
                // next send is instant. Deterministic initiator pick
                // (lexicographic comparison of userIds) prevents both
                // sides from racing to establish simultaneously.
                if (isPersistentP2PEnabled() && user && user.userId < msg.userId) {
                  establishPersistentPeer(msg.userId).catch(e => console.warn("[persistent-p2p] establish threw:", e));
                }
                // Local outbox: this friend just came online — deliver
                // anything we parked for them while they were away. Small
                // delay lets a warm channel finish negotiating first so
                // the drain rides the fast path. Best-effort.
                drainOutboxFor(msg.userId);
              }
              break;
            case "friend-offline":
              if (typeof msg.userId === "string") {
                // 5s grace period before actually marking offline. If a
                // friend-online arrives in that window, the timer is
                // cancelled. Smooths out reconnect-flap on shaky networks.
                const userId = msg.userId;
                const existing = pendingOfflineTimersRef.current.get(userId);
                if (existing) clearTimeout(existing);
                const t = window.setTimeout(() => {
                  pendingOfflineTimersRef.current.delete(userId);
                  setOnlineFriendIds(prev => {
                    if (!prev.has(userId)) return prev;
                    const next = new Set(prev); next.delete(userId); return next;
                  });
                  // Persistent P2P: drop the channel — keeping it open
                  // costs heartbeat traffic and the friend will need a
                  // fresh negotiation when they reappear anyway.
                  teardownPersistentPeer(userId, "friend-offline");
                }, 5000);
                pendingOfflineTimersRef.current.set(userId, t);
              }
              break;
            case "peer-warmup-incoming":
              // The other side wants a persistent P2P channel. We're
              // the receiver; spin up our PC, join their room, mirror
              // their offer/ICE flow.
              if (typeof msg.fromUserId === "string" && typeof msg.roomId === "string" && acceptedFriendById(msg.fromUserId)) {
                acceptPeerWarmup(msg.fromUserId, msg.roomId).catch(e =>
                  console.warn("[persistent-p2p] accept threw:", e)
                );
              }
              break;
            case "flow-request": {
              if (typeof msg.roomId !== "string" || !msg.roomId) break;
              const declineFlow = () => {
                try { ws?.send(JSON.stringify({ type: "flow-decline", toUserId: msg.senderId, roomId: msg.roomId })); } catch {}
              };
              // Only accepted friends may offer us anything. Everyone else
              // is declined silently (no toast, no notification).
              const fromFriend = acceptedFriendById(msg.senderId);
              if (!fromFriend) {
                console.warn("[WS] declined flow-request from non-friend", msg.senderId);
                declineFlow();
                break;
              }
              const senderName = fromFriend.username;
              console.log("[WS] incoming flow-request from", senderName, "→", msg.fileName, `(${msg.fileSize}b)`);
              // A terminal invite rides the flow channel with a marker
              // mimeType (the worker relays mimeType verbatim, so this needs
              // no backend change). Route it to the terminal panel — the
              // file-accept UI must never see it.
              if (msg.mimeType === TERM_MIME) {
                setTermInvite({ roomId: msg.roomId, senderId: fromFriend.friendId, senderName, title: typeof msg.fileName === "string" && msg.fileName ? msg.fileName.slice(0, 120) : "Shared terminal" });
                break;
              }
              // Live agent sessions are retired: decline so the sender
              // doesn't hang waiting on a screen that no longer exists.
              if (msg.mimeType === "application/x-vorp-live") {
                declineFlow();
                break;
              }
              const folder = msg.folderId
                ? { id: msg.folderId, name: msg.folderName, count: msg.folderCount, bytes: msg.folderBytes, index: msg.folderIndex }
                : undefined;
              const flow = { roomId: msg.roomId, senderId: fromFriend.friendId, senderName, fileName: msg.fileName, fileSize: msg.fileSize, mimeType: msg.mimeType, folder };
              // Open/advance the single folder window BEFORE auto-accept
              // kicks in, so it's the live surface for this file's progress.
              if (folder) noteFolderFileStart(flow);
              setIncomingFlow(flow);
              break;
            }
            case "force-update-check":
              // Server-driven update nudge — admin hits the signaling
              // /broadcast endpoint to push every online client to
              // immediately call check() on the Tauri updater. Without
              // this the updater only polls at launch + 3 s after mount,
              // so long-running tray instances can lag a new release by
              // days. Re-uses the existing runUpdateCheck so the user
              // sees the same "checking → ready → relaunch" sequence
              // they would from Settings → Software.
              console.log("[WS] force-update-check received");
              // Same rules as the hourly check: download now, install when it
              // won't interrupt (or right away if the version is required).
              (window as any).__vorpUpdateTick?.();
              break;
            case "queue-incoming-notify": {
              // Sender (typically via right-click → Send to Friend) just
              // started a queue upload to us. Tell the user in real time
              // and kick off retry loadQueue calls so the file lands
              // automatically as soon as the sender's upload completes
              // (status flips uploading → pending in DDB). The 20 s
              // background poll covers the slow case; these short-window
              // retries shave that latency for small/fast uploads.
              // Friends only; the name shown comes from our own list.
              const notifyFrom = acceptedFriendById(msg.fromUserId);
              if (!notifyFrom) break;
              const from = notifyFrom.username;
              const fname = msg.fileName || "a file";
              const size = typeof msg.fileSize === "number" && msg.fileSize > 0 ? formatSize(msg.fileSize) : null;
              const body = size ? `${fname} (${size})` : fname;
              notify(`${from} is sending you a file`, body);
              showToast(`${from} is sending you ${fname}`);
              // v0.7.26 spawned a chat-receive window here, but v0.7.26
              // and v0.7.27 both shipped with the window blank-on-load
              // for receive (still under investigation — likely a
              // WebView2 cache or Tauri WebviewUrl::App quirk). The
              // window then couldn't be dismissed because hide-to-tray
              // intercepted the close, leaving users stuck across
              // restarts every time the queue had a pending file.
              // v0.7.28 reverts to the v0.7.25 behaviour: toast +
              // system notify only. Will re-enable once the auto-spawn
              // path is proven on a clean WebView2 cache.
              // Three quick polls then let the 20 s interval take over.
              // 2 s catches sub-second uploads, 8 s covers a typical
              // 100 MB upload on residential pipes, 20 s is the safety
              // net before the background interval fires.
              setTimeout(() => loadQueue(), 2_000);
              setTimeout(() => loadQueue(), 8_000);
              setTimeout(() => loadQueue(), 20_000);
              break;
            }
            case "small-file-incoming": {
              // Bytes arrived via WS instead of S3. Decode + write straight
              // to disk through the existing Tauri recv_* sink, then mirror
              // the same UI events a queue receive fires (notify +
              // /transfers POST + history refresh) so the activity log
              // looks identical to the user.
              (async () => {
                // Friends only, name from our own list (see acceptedFriendById).
                const smallFrom = acceptedFriendById(msg.fromUserId);
                if (!smallFrom) { console.warn("[small-file-ws] dropped bytes from non-friend", msg.fromUserId); return; }
                const fromUserId = smallFrom.friendId;
                const fromUsername = smallFrom.username;
                const fileName = msg.fileName as string | undefined;
                const fileSize = typeof msg.fileSize === "number" ? msg.fileSize : 0;
                const dataB64 = msg.dataB64 as string | undefined;
                if (!fileName || !dataB64) return;
                const logId = startTransferLog({ direction: "receive", peer: fromUsername, fileName, fileSize, path: "small-file-ws", stage: "decoding small-file" });
                try {
                  const binStr = atob(dataB64);
                  const bytes = new Uint8Array(binStr.length);
                  for (let i = 0; i < binStr.length; i++) bytes[i] = binStr.charCodeAt(i);
                  let smallSavedPath = "";
                  if (IS_TAURI_EARLY) {
                    const sink = makeTauriRecvSink();
                    await sink.setup({ fileName, fileSize: fileSize || bytes.byteLength, totalChunks: 1, chunkSize: bytes.byteLength });
                    await sink.write(0, bytes.buffer);
                    await sink.close();
                    smallSavedPath = sink.savedPath;
                  }
                  try {
                    if (fromUserId) {
                      await api("/transfers", {
                        method: "POST",
                        body: JSON.stringify({
                          fileName,
                          fileSize: fileSize || bytes.byteLength,
                          receiverId: fromUserId,
                          direction: "received",
                        }),
                      });
                      loadHistory();
                    }
                  } catch {}
                  // A tiny folder archive can ride this fast-path too — unpack it.
                  const unpackedS = await unpackReceivedFolder(smallSavedPath, fileName);
                  if (unpackedS) {
                    notify("VORP", `Got ${unpackedS.folderName} (${unpackedS.fileCount} file${unpackedS.fileCount === 1 ? "" : "s"}) from ${fromUsername}`);
                  } else {
                    notify("VORP", `Got ${fileName} from ${fromUsername}`);
                    showToast(`Got ${fileName} from ${fromUsername}`);
                  }
                  transferDelivered(logId, { path: "small-file-ws" });
                  console.log(`[small-file-ws] received ${fileName} (${bytes.byteLength}B) from ${fromUsername}`);
                } catch (e) {
                  transferFailed(logId, "small-file-ws receive", e);
                  console.warn("[small-file-ws] receive failed:", e);
                }
              })();
              break;
            }
            case "small-file-delivered": {
              const cb = smallFilePendingRef.current.get(msg.msgId);
              if (cb) cb("delivered");
              break;
            }
            case "small-file-queued": {
              const cb = smallFilePendingRef.current.get(msg.msgId);
              if (cb) cb("queued");
              break;
            }
            case "small-file-failed": {
              const cb = smallFilePendingRef.current.get(msg.msgId);
              if (cb) cb("failed", msg.reason);
              break;
            }
            // ─── v0.8.0 P2P-direct prestage protocol ───────────────
            case "prestage-chunk-query": {
              // Sender wants to know which of these chunk hashes we
              // don't have yet. Look up against the local chunkstore
              // (which already dedups from prior receives) and send
              // back the misses. Doing this in an async IIFE so we
              // don't block the WS handler.
              (async () => {
                try {
                  const queryId = msg.queryId as string;
                  const toUserId = msg.fromUserId as string;
                  const chunkHashes = (msg.chunkHashes as string[]) || [];
                  if (!queryId || !toUserId || !acceptedFriendById(toUserId)) return;
                  const { invoke } = await import("@tauri-apps/api/core");
                  const present: boolean[] = await invoke("chunks_have", { hashes: chunkHashes });
                  const missing = chunkHashes.filter((_, i) => !present[i]);
                  console.log(`[prestage] chunk-query from ${toUserId.slice(0, 8)}: ${chunkHashes.length} hashes, ${missing.length} missing`);
                  // A sender whose prestage-ack never arrived asks with
                  // releaseHash: tell it whether we already saved that
                  // file, so it doesn't send us a second copy. If the
                  // assembly is still running, wait for it (bounded).
                  let assembled: boolean | undefined;
                  const releaseHash = typeof msg.releaseHash === "string" ? msg.releaseHash : "";
                  if (releaseHash) {
                    const state = prestageReleaseStateRef.current.get(`${toUserId}|${releaseHash}`);
                    assembled = state
                      ? await Promise.race([state, new Promise<boolean>(r => setTimeout(() => r(false), 20_000))])
                      : false;
                  }
                  flowWsRef.current?.send(JSON.stringify({
                    type: "prestage-chunks-needed",
                    toUserId,
                    queryId,
                    missing,
                    ...(assembled !== undefined ? { assembled } : {}),
                  }));
                } catch (e) {
                  console.warn("[prestage] chunk-query handler failed:", e);
                }
              })();
              break;
            }
            case "prestage-chunks-needed": {
              // The recipient's reply — resolve the pending query
              // promise so the sender knows what to push next. The
              // actual push isn't in the foundation slice; that's
              // the next slice's job.
              const queryId = msg.queryId as string;
              const missing = (msg.missing as string[]) || [];
              const cb = prestageQueryPendingRef.current.get(queryId);
              if (cb) cb(missing, typeof msg.assembled === "boolean" ? msg.assembled : undefined);
              break;
            }
            case "prestage-ack": {
              // Recipient finished (or failed) assembling a released file.
              const ackFrom = msg.fromUserId as string | undefined;
              const ackHash = msg.hash as string | undefined;
              if (!ackFrom || !ackHash) break;
              const cb = prestageAckPendingRef.current.get(`${ackFrom}|${ackHash}`);
              if (cb) cb(msg.ok === true, typeof msg.error === "string" ? msg.error : undefined);
              break;
            }
            case "mesh-chunk-query": {
              // A friend wants to know which of these chunks we hold.
              // Run chunks_have, send the bitmap back. Pure replay of
              // local state, no I/O beyond the in-memory chunkstore
              // index lookup.
              (async () => {
                try {
                  const queryId = msg.queryId as string;
                  const toUserId = msg.fromUserId as string;
                  const hashes = (msg.hashes as string[]) || [];
                  if (!queryId || !toUserId || !acceptedFriendById(toUserId)) return;
                  const { invoke } = await import("@tauri-apps/api/core");
                  const present: boolean[] = await invoke("chunks_have", { hashes });
                  const haves = present.filter(Boolean).length;
                  if (haves > 0) {
                    // Only log when interesting — most queries return
                    // 0/N which would be log noise.
                    console.log(`[mesh] query from ${toUserId.slice(0, 8)}: ${haves}/${hashes.length} present`);
                  }
                  flowWsRef.current?.send(JSON.stringify({
                    type: "mesh-chunk-have",
                    toUserId,
                    queryId,
                    present,
                  }));
                } catch (e) {
                  console.warn("[mesh] query handler failed:", e);
                }
              })();
              break;
            }
            case "mesh-chunk-have": {
              const queryId = msg.queryId as string;
              const present = (msg.present as boolean[]) || [];
              const cb = meshQueryPendingRef.current.get(queryId);
              if (cb) cb(present);
              break;
            }
            case "mesh-chunk-request": {
              // v0.8.3: a friend asked us to push chunks they're
              // missing. Open the prestage data channel back to them
              // (same wire format as predictor pushes), stream each
              // requested chunk from our local chunkstore. We can
              // only serve chunks we actually have — any we don't
              // are silently skipped (the asker will time out and
              // ask someone else, or fall back to the sender of the
              // original prestage).
              (async () => {
                try {
                  const requesterId = msg.fromUserId as string;
                  const hashes = (msg.hashes as string[]) || [];
                  if (!requesterId || hashes.length === 0 || !acceptedFriendById(requesterId)) return;
                  const warm = persistentPeersRef.current.get(requesterId);
                  if (!warm || warm.state !== "open") {
                    console.warn(`[mesh] can't serve ${requesterId.slice(0, 8)}: no warm channel`);
                    return;
                  }
                  const { invoke } = await import("@tauri-apps/api/core");
                  const present: boolean[] = await invoke("chunks_have", { hashes });
                  const servable = hashes.filter((_, i) => present[i]);
                  if (servable.length === 0) {
                    console.log(`[mesh] request from ${requesterId.slice(0, 8)}: nothing to serve`);
                    return;
                  }
                  console.log(`[mesh] serving ${servable.length}/${hashes.length} chunks → ${requesterId.slice(0, 8)}`);
                  const dc = warm.pc.createDataChannel("prestage", { ordered: true });
                  await new Promise<void>((resolve, reject) => {
                    const to = setTimeout(() => reject(new Error("dc open timeout")), 5000);
                    dc.onopen = () => { clearTimeout(to); resolve(); };
                    dc.onerror = (e) => { clearTimeout(to); reject(e as any); };
                  });
                  const FRAME = 16 * 1024;
                  const HIGH = 64 * 1024 * 1024;
                  for (const hash of servable) {
                    const resp: any = await invoke("chunk_get", { hash });
                    const bytes = resp instanceof Uint8Array ? resp : new Uint8Array(resp);
                    dc.send(JSON.stringify({ type: "chunk", hash, len: bytes.byteLength }));
                    for (let off = 0; off < bytes.byteLength; off += FRAME) {
                      while (dc.bufferedAmount > HIGH) {
                        await new Promise(r => setTimeout(r, 25));
                      }
                      dc.send(bytes.subarray(off, Math.min(off + FRAME, bytes.byteLength)));
                    }
                  }
                  while (dc.bufferedAmount > 0) {
                    await new Promise(r => setTimeout(r, 25));
                  }
                  dc.send(JSON.stringify({ type: "done" }));
                  setTimeout(() => { try { dc.close(); } catch {} }, 500);
                } catch (e) {
                  console.warn("[mesh] serve failed:", e);
                }
              })();
              break;
            }
            case "prestage-p2p-release": {
              // v0.8.0-release: sender clicked Send. Assemble the file
              // from our chunkstore using the manifest they gave us.
              // Every chunk in the manifest MUST already be in our
              // chunkstore (the push slice put it there earlier). If
              // assembly fails (chunk evicted by LRU, partial push),
              // log the failure — sender will fall back to the normal
              // send paths via its own timeout / retry.
              (async () => {
                const releaseFrom = acceptedFriendById(msg.fromUserId);
                if (!releaseFrom) { console.warn("[prestage] ignored release from non-friend", msg.fromUserId); return; }
                const fromUserId = releaseFrom.friendId;
                const fromUsername = releaseFrom.username;
                const fileName = msg.fileName as string | undefined;
                const fileSize = typeof msg.fileSize === "number" ? msg.fileSize : 0;
                const manifest = msg.manifest;
                if (!fileName || !manifest || !fromUserId) {
                  console.warn("[prestage] release missing fields");
                  return;
                }
                const logId = startTransferLog({
                  direction: "receive", peer: fromUsername, fileName, fileSize,
                  path: "prestage", stage: "assembling from chunkstore",
                });
                // Tell the sender how it went (prestage-ack) so it only
                // shows "Sent!" once the file is really saved here, and
                // remember the outcome in case the ack gets lost.
                const ackHash = typeof msg.hash === "string" ? msg.hash : "";
                const stateKey = `${fromUserId}|${ackHash}`;
                let settleState: (ok: boolean) => void = () => {};
                if (ackHash) {
                  const prev = prestageReleaseStateRef.current.get(stateKey);
                  if (prev && await prev.catch(() => false)) {
                    // Duplicate release of a file we already saved —
                    // just re-ack, don't write a second copy.
                    flowWsRef.current?.send(JSON.stringify({ type: "prestage-ack", toUserId: fromUserId, hash: ackHash, ok: true }));
                    transferDelivered(logId, { path: "prestage" });
                    return;
                  }
                  prestageReleaseStateRef.current.set(stateKey, new Promise<boolean>(r => { settleState = r; }));
                  // Keep the map small: forget entries after 10 minutes.
                  setTimeout(() => { prestageReleaseStateRef.current.delete(stateKey); }, 10 * 60_000);
                }
                let acked = false;
                const sendAck = (ok: boolean, error?: string) => {
                  if (acked) return;
                  acked = true;
                  settleState(ok);
                  if (!ackHash) return;
                  try {
                    flowWsRef.current?.send(JSON.stringify({
                      type: "prestage-ack", toUserId: fromUserId, hash: ackHash, ok,
                      ...(error ? { error: error.slice(0, 200) } : {}),
                    }));
                  } catch {}
                };
                try {
                  const { invoke } = await import("@tauri-apps/api/core");
                  // v0.8.3: pre-flight check — which chunks are we
                  // actually holding right now? If any are missing
                  // (LRU eviction, partial earlier push), try to mesh-
                  // fetch them from other online friends before
                  // failing assembly. Common case (everything's
                  // present): mesh-query is skipped entirely.
                  const enc = msg.enc?.key && msg.enc?.noncePrefix && Array.isArray(msg.enc?.sealedManifest?.chunks)
                    ? msg.enc
                    : null;
                  const allHashes: string[] = enc
                    ? enc.sealedManifest.chunks.map((c: any) => c.ctHash)
                    : manifest.chunks.map((c: any) => c.hash);
                  const present: boolean[] = await invoke("chunks_have", { hashes: allHashes });
                  const missing = allHashes.filter((_, i) => !present[i]);
                  // v0.8.4: compute delta-savings BEFORE mesh fetch so
                  // the stat reflects the AI win, not the recovery
                  // mechanism. "97% of this file was already on the
                  // recipient because we'd been continuously syncing."
                  const statChunks: any[] = enc ? enc.sealedManifest.chunks : manifest.chunks;
                  const bytesDeduped = statChunks
                    .filter((_, i) => present[i])
                    .reduce((s, c) => s + (c.ptLen ?? c.len ?? 0), 0);
                  const dedupRate = manifest.fileSize > 0 ? bytesDeduped / manifest.fileSize : 0;
                  if (missing.length > 0) {
                    console.log(`[prestage] ${missing.length}/${allHashes.length} chunks missing locally — trying mesh`);
                    try {
                      const friendIds = acceptedFriendIdsRef.current.filter(f => f !== fromUserId);
                      if (friendIds.length > 0) {
                        const have = await meshQueryChunks(friendIds, missing);
                        // For each missing chunk, find first peer that
                        // has it; group by peer so we send one request
                        // per friend.
                        const requestPerFriend = new Map<string, string[]>();
                        for (let i = 0; i < missing.length; i++) {
                          const hash = missing[i];
                          for (const [fid, bits] of have) {
                            if (bits[i]) {
                              if (!requestPerFriend.has(fid)) requestPerFriend.set(fid, []);
                              requestPerFriend.get(fid)!.push(hash);
                              break;
                            }
                          }
                        }
                        // Send mesh-chunk-request to each helping
                        // peer. They'll open prestage data channels
                        // and push the chunks; the inbound handler
                        // already calls chunk_put.
                        for (const [fid, hashes] of requestPerFriend) {
                          flowWsRef.current?.send(JSON.stringify({
                            type: "mesh-chunk-request",
                            toUserId: fid,
                            hashes,
                          }));
                          console.log(`[mesh] requested ${hashes.length} chunks from ${fid.slice(0, 8)}`);
                        }
                        // Wait for chunks to land. Poll chunks_have
                        // every 250 ms with an overall 10 s ceiling.
                        const WAIT_MS = 10_000;
                        const POLL_MS = 250;
                        const started = Date.now();
                        while (Date.now() - started < WAIT_MS) {
                          await new Promise(r => setTimeout(r, POLL_MS));
                          const recheck: boolean[] = await invoke("chunks_have", { hashes: missing });
                          if (recheck.every(b => b)) break;
                        }
                      }
                    } catch (e) {
                      console.warn("[mesh] fetch attempt failed (assembly will retry as-is):", e);
                    }
                  }

                  // unique_dest_in_vorp is enforced by chunk_assemble's
                  // caller. We pass a name; collisions become "name (2)"
                  // etc. via the helper that backs save_received_file.
                  let savedPath: string;
                  if (enc) {
                    savedPath = await invoke("p2p_unseal_assemble", {
                      manifest: enc.sealedManifest,
                      keyB64: enc.key,
                      noncePrefixB64: enc.noncePrefix,
                    });
                  } else {
                    const outDir = (await invoke<string>("get_receive_folder").catch(() => "")) as string;
                    const outPath = outDir ? `${outDir.replace(/[\\/]$/, "")}/${fileName}` : fileName;
                    savedPath = await invoke("chunk_assemble", { manifest, outPath });
                  }
                  sendAck(true);
                  try {
                    await api("/transfers", {
                      method: "POST",
                      body: JSON.stringify({
                        fileName, fileSize,
                        receiverId: fromUserId,
                        direction: "received",
                      }),
                    });
                    loadHistory();
                  } catch {}
                  transferDelivered(logId, {
                    path: "prestage",
                    bytesDeduped,
                    dedupRate,
                  });
                  // Marketable line: "98% already synchronized, only
                  // 87 MB transferred." Shows the AI Collaboration
                  // Graph win in real numbers. Always logged when the
                  // dedup is non-trivial (>20% saved).
                  const pct = (dedupRate * 100).toFixed(1);
                  const savedHuman = formatSize(bytesDeduped);
                  const newHuman = formatSize(Math.max(0, (manifest.fileSize || 0) - bytesDeduped));
                  const summary = dedupRate >= 0.2
                    ? `Got ${fileName} from ${fromUsername} — ${pct}% already synced, ${newHuman} new`
                    : `Got ${fileName} from ${fromUsername}`;
                  notify("VORP", summary);
                  showToast(summary);
                  console.log(`[prestage] assembled ${fileName} from ${manifest.chunks?.length ?? 0} chunks → ${savedPath} (deduped ${savedHuman} of ${formatSize(manifest.fileSize || 0)})`);
                } catch (e) {
                  sendAck(false, String((e as any)?.message ?? e));
                  transferFailed(logId, "prestage assembly", e);
                  console.warn(`[prestage] assembly failed for ${fileName}:`, e);
                }
              })();
              break;
            }
            // These three are also delivered for sendFileToFriend's own
            // cold-P2P rooms (handled by its per-room rtc handlers above).
            // Only treat them as the picker-flow's outcome when the room
            // matches — otherwise any friend send flipped the flow card to
            // "declined"/"error", or (with a file picked) a foreign
            // flow-accepted kicked off a second WebRTC send.
            case "flow-accepted":
              if (msg.roomId && msg.roomId === flowStateRef.current.roomId) setFlowAcceptedRoomId(msg.roomId);
              break;
            case "flow-declined":
              if (!msg.roomId || msg.roomId === flowStateRef.current.roomId) setFlowState({ phase: "declined" });
              break;
            case "flow-cancelled":
              // Only clear the request that was actually cancelled — a
              // stale cancel (e.g. the queued-fallback flow-cancel from an
              // earlier send) must not wipe a newer pending request.
              setIncomingFlow(prev => (!prev || !msg.roomId || prev.roomId === msg.roomId) ? null : prev);
              // A shared-terminal invite the host took back (they ended, or re-invited).
              if (msg.roomId) setTermInvite(prev => (prev && prev.roomId === msg.roomId ? null : prev));
              break;
            case "flow-error":
              if (!msg.roomId || msg.roomId === flowStateRef.current.roomId) setFlowState({ phase: "error" });
              break;
            case "evicted":
              // Another VORP instance signed in with the same userId
              // and the server kicked us. Stop reconnecting — otherwise
              // we'd flap-fight forever, blocking flow-accepted from
              // ever reaching either side.
              console.warn("[Flow WS] evicted — another instance is signed in with this account");
              dead = true;
              break;
          }
        } catch {}
      };

      // Heartbeat every 8s to prevent Render proxy from closing idle connections.
      // Tracked at the outer scope so cleanup can kill it even if onclose never fires.
      clearHeartbeat();
      const thisWs = ws;
      lastRxAt = Date.now();
      const sendPing = () => {
        if (thisWs.readyState !== WebSocket.OPEN) return;
        // Dead-socket watchdog: once the server has shown it answers pings
        // with a pong, 20 s of total silence means the socket is dead even
        // if the browser still says OPEN (sleep, Wi-Fi switch). Gated on
        // pongSeen so an older server that never replies isn't flapped.
        if (pongSeen && Date.now() - lastRxAt > 20_000) {
          console.warn("[Flow WS] no traffic for 20s, reconnecting");
          forceReconnect(thisWs);
          return;
        }
        try { thisWs.send(JSON.stringify({ type: "ping" })); } catch {}
      };
      sendPing();
      heartbeat = window.setInterval(sendPing, 8_000);

      ws.onclose = (e) => {
        // Only log normal closures / first disconnect — avoid reconnect-loop spam.
        if (hasEverConnected) console.log("[Flow WS] closed", e.code, e.reason);
        clearHeartbeat();
        // onclose fires asynchronously AFTER effect cleanup. If a new
        // effect run (re-login / account switch) already installed a
        // fresh socket, don't null its ref or flip its state to
        // disconnected — that left the new session with no signaling.
        if (flowWsRef.current !== null && flowWsRef.current !== thisWs) return;
        flowWsRef.current = null;
        setFlowWsConnected(false);
        // Presence is meaningless while we're disconnected — clear it so
        // a stale "online" dot doesn't sit there until reconnect. Also
        // cancel any pending offline timers to avoid late-firing.
        for (const t of pendingOfflineTimersRef.current.values()) clearTimeout(t);
        pendingOfflineTimersRef.current.clear();
        setOnlineFriendIds(new Set());
        if (dead) return;
        // Exponential backoff: 3s → 6s → 12s → 24s → 48s → cap 60s.
        const delay = Math.min(60000, 3000 * Math.pow(2, retryAttempt));
        retryAttempt += 1;
        reconnectTimer = window.setTimeout(connect, delay);
      };
      ws.onerror = () => {
        // Only surface the first failure in a streak. onclose will fire right
        // after and handle the retry, so don't double-log here.
        if (hasEverConnected || retryAttempt === 0) {
          console.warn("[Flow WS] connection failed");
        }
        ws?.close();
      };
    };

    // Run the close path now (don't wait for a dead TCP's close handshake)
    // and detach the old socket so its late events can't touch state.
    const forceReconnect = (sock: WebSocket) => {
      const onclose = sock.onclose;
      sock.onclose = null; sock.onmessage = null; sock.onerror = null;
      try { sock.close(); } catch {}
      retryAttempt = 0;
      if (typeof onclose === "function") onclose.call(sock, new CloseEvent("close", { code: 4000, reason: "watchdog" }));
    };
    // Network came back / machine woke: skip the backoff and reconnect now.
    const reconnectNow = (why: string) => {
      if (dead) return;
      if (ws && ws.readyState === WebSocket.OPEN) {
        // Possibly a zombie after sleep: ping now; the watchdog handles it.
        try { ws.send(JSON.stringify({ type: "ping" })); } catch {}
        return;
      }
      if (ws && ws.readyState === WebSocket.CONNECTING) return;
      console.log("[Flow WS] reconnecting now:", why);
      if (reconnectTimer !== undefined) { clearTimeout(reconnectTimer); reconnectTimer = undefined; }
      retryAttempt = 0;
      connect();
    };
    const onOnline = () => reconnectNow("online");
    let hiddenAt = document.hidden ? Date.now() : 0;
    const onVisibility = () => {
      if (document.hidden) { hiddenAt = Date.now(); return; }
      const away = hiddenAt ? Date.now() - hiddenAt : 0;
      hiddenAt = 0;
      if (away > 60_000) reconnectNow("visible after " + Math.round(away / 1000) + "s");
    };
    // Sleep detector: timers stop while the machine sleeps, so a big gap
    // between ticks means we just woke. After a real sleep the socket is
    // almost certainly dead, so replace it rather than trust readyState.
    let lastTick = Date.now();
    const wakeTimer = window.setInterval(() => {
      const now = Date.now();
      const gap = now - lastTick;
      lastTick = now;
      if (gap > 90_000 && !dead) {
        console.log("[Flow WS] woke from sleep (" + Math.round(gap / 1000) + "s gap)");
        if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) forceReconnect(ws);
        else reconnectNow("wake");
        prefetchTurnServers(API_URL).catch(() => {});
      }
    }, 15_000);
    // TURN creds expire after 1 h; keep them fresh for incoming sessions.
    const turnTimer = window.setInterval(() => { prefetchTurnServers(API_URL).catch(() => {}); }, 50 * 60_000);
    window.addEventListener("online", onOnline);
    document.addEventListener("visibilitychange", onVisibility);

    connect();
    return () => {
      dead = true;
      clearHeartbeat();
      clearInterval(wakeTimer);
      clearInterval(turnTimer);
      window.removeEventListener("online", onOnline);
      document.removeEventListener("visibilitychange", onVisibility);
      if (reconnectTimer !== undefined) clearTimeout(reconnectTimer);
      ws?.close();
      flowWsRef.current = null;
    };
  }, [user?.userId]);

  // Presence ping — supplementary HTTP heartbeat (the live signal is the WS
  // connection itself; friend-online/offline come over WS). Every 120 s was
  // a wasted server write per idle user; 30 min keeps last-seen roughly
  // right without the write load.
  const PRESENCE_PING_MS = 30 * 60_000;
  useEffect(() => {
    if (!user) return;
    const ping = () => api("/presence/ping", { method: "POST" }).catch(() => {});
    ping();
    const interval = setInterval(ping, PRESENCE_PING_MS);
    return () => clearInterval(interval);
  }, [user?.userId]);

  // Re-register when the accepted-friends list changes so the signaling
  // server keeps a fresh reverse-index and starts pushing presence events
  // for newly added friends. Re-registering on the same WS is a no-op for
  // eviction (existing.ws === ws), so this is safe to fire repeatedly.
  const acceptedFriendIdsKey = friends
    .filter(f => f.status === "accepted")
    .map(f => f.friendId)
    .sort()
    .join(",");
  useEffect(() => {
    if (!user) return;
    const ws = flowWsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    const acceptedIds = acceptedFriendIdsKey ? acceptedFriendIdsKey.split(",") : [];
    ws.send(JSON.stringify({ type: "register", userId: user.userId, username: user.username, tag: user.tag, friendIds: acceptedIds, token: localStorage.getItem("vorp_token") || undefined }));
  }, [acceptedFriendIdsKey, user?.userId, flowWsConnected]);

  // Geolocation + nearby polling removed — no more discovery.
  // P2P transfers now happen through the friends list.

  // React to flow-accepted (sender starts WebRTC)
  useEffect(() => {
    if (!flowAcceptedRoomId || !flowPickedFile) return;
    const roomId = flowAcceptedRoomId;
    const file = flowPickedFile;
    setFlowAcceptedRoomId(null);

    (async () => {
      setFlowState(prev => ({ ...prev, phase: "connecting" }));
      const ws = flowWsRef.current;
      if (!ws || ws.readyState !== WebSocket.OPEN) { setFlowState({ phase: "error" }); return; }

      // v0.7.29: direct + relay (see sendFileToFriend P2P send block).
      await ensureFreshTurn();
      const pc = new RTCPeerConnection({ iceServers: getIceServersSync(), iceTransportPolicy: "all" });
      reportIceType(pc, "send");
      flowPcRef.current = pc;
      const pendingCandidates: RTCIceCandidateInit[] = [];
      let hasRemote = false;

      pc.onicecandidate = (e) => {
        if (e.candidate) flowWsRef.current?.send(JSON.stringify({ type: "ice-candidate", candidate: e.candidate.toJSON() }));
      };

      const rtcHandler = (msg: any) => {
        if (msg.type === "answer") {
          pc.setRemoteDescription(msg.sdp).then(() => {
            hasRemote = true;
            pendingCandidates.forEach(c => pc.addIceCandidate(new RTCIceCandidate(c)).catch(() => {}));
            pendingCandidates.length = 0;
          }).catch(() => {});
        } else if (msg.type === "ice-candidate" && msg.candidate) {
          if (hasRemote) { pc.addIceCandidate(new RTCIceCandidate(msg.candidate)).catch(() => {}); }
          else { pendingCandidates.push(msg.candidate); }
        }
      };
      flowRtcHandlersRef.current.add(rtcHandler);

      // Open 4 data channels so the core engine's per-channel congestion
      // controllers and FEC striping can actually run in parallel — the
      // engine.ts math-spec headline design.
      const CHANNEL_COUNT = 4;
      const channels: RTCDataChannel[] = [];
      for (let i = 0; i < CHANNEL_COUNT; i++) {
        const ch = pc.createDataChannel(`vorp-${i}`, { ordered: false, maxRetransmits: 0 });
        ch.binaryType = "arraybuffer";
        channels.push(ch);
      }

      try {
        ws.send(JSON.stringify({ type: "create-room", roomId }));

        // Wait for peer-joined
        {
          let joinH: ((msg: any) => void) | null = null;
          let joinT: ReturnType<typeof setTimeout> | undefined;
          try {
            await Promise.race([
              new Promise<void>((resolve, reject) => {
                joinH = (msg: any) => {
                  if (msg.type === "peer-joined") resolve();
                  else if (isRoomError(msg, roomId, ["Room already exists"])) reject(new Error(msg.message));
                };
                flowRtcHandlersRef.current.add(joinH);
              }),
              new Promise<never>((_, r) => { joinT = setTimeout(() => r(new Error("Timeout")), 30000); }),
            ]);
          } finally {
            if (joinH) flowRtcHandlersRef.current.delete(joinH);
            if (joinT) clearTimeout(joinT);
          }
        }

        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        ws.send(JSON.stringify({ type: "offer", sdp: offer }));

        // Wait for ALL channels to open (not just one) before handing them
        // to the sender engine. Like sendFileToFriend: if they don't open
        // within 10 s, retry ONCE forcing the TURN relay (ICE restart on the
        // same room) before giving up.
        const allOpen = Promise.all(channels.map(ch =>
          ch.readyState === "open"
            ? Promise.resolve()
            : new Promise<void>(resolve => { ch.onopen = () => resolve(); })
        ));
        const waitOpen = (ms: number) => {
          let t: ReturnType<typeof setTimeout> | undefined;
          return Promise.race([
            allOpen.then(() => true),
            new Promise<boolean>(r => { t = setTimeout(() => r(false), ms); }),
          ]).finally(() => { if (t) clearTimeout(t); });
        };
        let opened = await waitOpen(10000);
        if (!opened && pc.signalingState !== "closed" && hasTurnRelay()) {
          try {
            await ensureFreshTurn();
            pc.setConfiguration({ iceServers: getIceServersSync(), iceTransportPolicy: "relay" });
            const offer2 = await pc.createOffer({ iceRestart: true });
            await pc.setLocalDescription(offer2);
            ws.send(JSON.stringify({ type: "offer", sdp: offer2 }));
            opened = await waitOpen(20000);
          } catch (e) {
            console.warn("[P2P flow send] relay retry failed:", e);
          }
        } else if (!opened) {
          opened = await waitOpen(20000);
        }
        if (!opened) throw new Error("Timeout");

        setFlowState(prev => ({ ...prev, phase: "transferring" }));
        track("send_initiated", { source: "flow", size: file.size, mime: file.type });
        const flowPct = throttlePct(pct => setFlowState(prev => ({ ...prev, progress: pct })));
        await sendFile({ file, channels, onProgress: p => flowPct(p.percent) });
        setFlowState(prev => ({ ...prev, phase: "done" }));
        track("send_completed", { source: "flow", size: file.size });
        // Record for activity history (sender POV). flowState.friendId is
        // the recipient we just sent to.
        try {
          const recipientId = flowState.friendId;
          await api("/transfers", {
            method: "POST",
            body: JSON.stringify({
              fileName: file.name,
              fileSize: file.size,
              receiverId: recipientId,
              direction: "sent",
            }),
          });
          loadHistory();
        } catch {}
      } catch (err) {
        setFlowState({ phase: "error" });
        track("send_failed", { source: "flow", error: String((err as any)?.message || err) });
      } finally {
        flowRtcHandlersRef.current.delete(rtcHandler);
        pc.close(); flowPcRef.current = null;
      }
    })();
  }, [flowAcceptedRoomId]);

  // ---- Flow handlers ----
  const handleFlowSend = (friendId: string, friendName: string) => {
    if (!flowPickedFile || !user) return;
    const roomId = crypto.randomUUID();
    setFlowState({ phase: "requesting", friendId, friendName, fileName: flowPickedFile.name, roomId });
    const ws = flowWsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) { setFlowState({ phase: "error" }); return; }
    ws.send(JSON.stringify({
      type: "flow-request", toUserId: friendId, roomId,
      senderId: user.userId, senderName: user.username,
      fileName: flowPickedFile.name, fileSize: flowPickedFile.size,
      mimeType: flowPickedFile.type || "application/octet-stream",
    }));
  };

  const handleFlowCancel = () => {
    if (!flowState.roomId || !flowState.friendId) { setFlowState({ phase: "idle" }); return; }
    flowWsRef.current?.send(JSON.stringify({ type: "flow-cancel", toUserId: flowState.friendId, roomId: flowState.roomId }));
    setFlowState({ phase: "idle" });
    flowPcRef.current?.close(); flowPcRef.current = null;
  };

  // ── Folder-receive session helpers ──────────────────────────────
  // A folder send is N independent file transfers sharing a folderId.
  // These fold them into one live window + one notification.
  const leafName = (p: string) => { const s = p.split("/"); return s[s.length - 1] || p; };

  // Reset the inactivity watchdog. If the sender stalls (e.g. its last
  // file errored, so no completion arrives), the window self-closes
  // instead of hanging on "file 4 of 5".
  const bumpFolderWatchdog = () => {
    if (folderRecvWatchdog.current) clearTimeout(folderRecvWatchdog.current);
    folderRecvWatchdog.current = setTimeout(() => {
      setFolderRecv(prev => {
        if (!prev) return null;
        // Finalize whatever arrived; show "done" briefly then clear.
        if (prev.filesDone > 0) {
          notify("VORP", `Got ${prev.folderName} (${prev.filesDone} file${prev.filesDone === 1 ? "" : "s"}) from ${prev.senderName}`);
        }
        setTimeout(() => setFolderRecv(cur => (cur && cur.folderId === prev.folderId ? null : cur)), 2500);
        return { ...prev, phase: "done" };
      });
    }, 60000);
  };

  // A new folder file's flow-request landed. Start the session on the
  // first file of a folderId; for later files just point "current" at
  // the new file (completed bytes already live in bytesDone).
  const noteFolderFileStart = (flow: NonNullable<typeof incomingFlow>) => {
    const f = flow.folder!;
    bumpFolderWatchdog();
    setFolderRecv(prev => {
      if (prev && prev.folderId === f.id) {
        return { ...prev, currentFile: leafName(flow.fileName), currentBytes: flow.fileSize || 0, currentPct: 0, roomId: flow.roomId, phase: "receiving" };
      }
      // New folder session — reset the completed-room dedup set.
      folderDoneRooms.current = new Set();
      return {
        folderId: f.id, folderName: f.name,
        senderId: flow.senderId, senderName: flow.senderName,
        totalFiles: f.count, totalBytes: f.bytes,
        filesDone: 0, bytesDone: 0,
        currentFile: leafName(flow.fileName), currentBytes: flow.fileSize || 0, currentPct: 0,
        phase: "receiving", roomId: flow.roomId,
      };
    });
  };

  const noteFolderProgress = (roomId: string, pct: number) => {
    setFolderRecv(prev => (prev && prev.roomId === roomId ? { ...prev, currentPct: pct } : prev));
    bumpFolderWatchdog();
  };

  // Queue-path entry point. The S3 relay (offline recipient, or files
  // streamed >100 MB) downloads folder files in PARALLEL with no live
  // per-byte progress, so it can't drive currentFile the way the P2P
  // path does — it just needs the session to EXIST with the right
  // totals, then calls noteFolderFileDone() as each file lands. Single-
  // window model: if a session is already open (even for another
  // folder), keep it rather than clobbering.
  const ensureFolderRecvSession = (m: { id: string; name: string; count: number; bytes: number; senderId: string; senderName: string }) => {
    bumpFolderWatchdog();
    setFolderRecv(prev => {
      if (prev) return prev;
      folderDoneRooms.current = new Set();
      return {
        folderId: m.id, folderName: m.name,
        senderId: m.senderId, senderName: m.senderName,
        totalFiles: m.count, totalBytes: m.bytes,
        filesDone: 0, bytesDone: 0,
        currentFile: "", currentBytes: 0, currentPct: 0,
        phase: "receiving", roomId: "",
      };
    });
  };

  // A folder file finished. Roll its bytes into the completed total and
  // finish the session when every file has arrived. Matched on folderId
  // (not the current roomId) and deduped by roomId, so it stays correct
  // even if the NEXT file's flow-request races in before this file's
  // completion settles — sender ships files back to back.
  const noteFolderFileDone = (roomId: string, folderId: string, fileBytes: number) => {
    if (folderDoneRooms.current.has(roomId)) return;
    folderDoneRooms.current.add(roomId);
    bumpFolderWatchdog();
    setFolderRecv(prev => {
      if (!prev || prev.folderId !== folderId) return prev;
      const filesDone = prev.filesDone + 1;
      const bytesDone = prev.bytesDone + fileBytes;
      const allDone = filesDone >= prev.totalFiles;
      // Only zero the live contribution if THIS file is still the one in
      // flight; if the next file already started, leave its partial be.
      const clearCurrent = prev.roomId === roomId;
      if (allDone) {
        if (folderRecvWatchdog.current) clearTimeout(folderRecvWatchdog.current);
        notify("VORP", `Got ${prev.folderName} (${filesDone} file${filesDone === 1 ? "" : "s"}) from ${prev.senderName}`);
        setTimeout(() => setFolderRecv(cur => (cur && cur.folderId === prev.folderId ? null : cur)), 2800);
      }
      return {
        ...prev, filesDone, bytesDone,
        currentBytes: clearCurrent ? 0 : prev.currentBytes,
        currentPct: clearCurrent ? 0 : prev.currentPct,
        phase: allDone ? "done" : "receiving",
      };
    });
  };

  // A folder arrives as ONE packed `.vorpfolder` archive (see Rust
  // folder_archive). When such a file lands, unpack it into ~/VORP/<folder>/
  // and delete the archive, so the user sees the folder tree, not a blob.
  // Returns the friendly folder name + file count for the notification, or
  // null if this wasn't an archive / unpack failed (caller falls back to
  // treating it as a normal file).
  const FOLDER_ARCHIVE_EXT = ".vorpfolder";
  const isFolderArchive = (name: string) => name.toLowerCase().endsWith(FOLDER_ARCHIVE_EXT);
  const unpackReceivedFolder = async (archivePath: string, receivedName: string): Promise<{ folderName: string; fileCount: number } | null> => {
    if (!IS_TAURI_EARLY || !archivePath || !isFolderArchive(receivedName)) return null;
    const folderName = receivedName.slice(0, -FOLDER_ARCHIVE_EXT.length) || "folder";
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      const res = await invoke<{ destDir: string; fileCount: number }>("unpack_folder", { archivePath, folderName });
      // The archive was a transport wrapper, not a real download — remove it.
      try { await invoke("remove_temp_archive", { path: archivePath }); } catch {}
      return { folderName, fileCount: res.fileCount };
    } catch (e) {
      console.warn("[folder] unpack failed:", e);
      return null;
    }
  };

  const handleFlowAccept = async () => {
    if (!incomingFlow || !user) return;
    const { roomId, senderId, senderName, fileName, fileSize, mimeType, folder } = incomingFlow;
    // Defense in depth: the friendship may have ended between offer and accept.
    if (!acceptedFriendById(senderId)) {
      try { flowWsRef.current?.send(JSON.stringify({ type: "flow-decline", toUserId: senderId, roomId })); } catch {}
      setIncomingFlow(null);
      return;
    }
    const logId = startTransferLog({ direction: "receive", peer: senderName, fileName, fileSize: fileSize || 0, path: "cold-p2p", stage: "accepting" });
    setIncomingFlow(null);
    // friendId/friendName: the sender — kept on flowState so a toast
    // Decline arriving mid-receive knows whom to notify.
    setFlowState({ phase: "connecting", fileName, roomId, friendId: senderId, friendName: senderName });
    const ws = flowWsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) { transferFailed(logId, "signaling not connected", "WS not open"); setFlowState({ phase: "error" }); return; }

    ws.send(JSON.stringify({ type: "flow-accept", toUserId: senderId, roomId }));

    // v0.7.29: direct + relay (see sendFileToFriend P2P send block).
    await ensureFreshTurn();
    const pc = new RTCPeerConnection({ iceServers: getIceServersSync(), iceTransportPolicy: "all" });
    reportIceType(pc, "receive");
    pc.oniceconnectionstatechange = () => console.log("[P2P recv] iceConnectionState:", pc.iceConnectionState);
    pc.onicegatheringstatechange = () => console.log("[P2P recv] iceGatheringState:", pc.iceGatheringState);
    pc.onconnectionstatechange = () => console.log("[P2P recv] connectionState:", pc.connectionState);
    flowPcRef.current = pc;
    const pendingCandidates: RTCIceCandidateInit[] = [];
    let hasRemote = false;

    pc.onicecandidate = (e) => {
      if (e.candidate) flowWsRef.current?.send(JSON.stringify({ type: "ice-candidate", candidate: e.candidate.toJSON() }));
    };

    const rtcHandler = (msg: any) => {
      if (msg.type === "offer") {
        pc.setRemoteDescription(msg.sdp).then(async () => {
          hasRemote = true;
          pendingCandidates.forEach(c => pc.addIceCandidate(new RTCIceCandidate(c)).catch(() => {}));
          pendingCandidates.length = 0;
          const answer = await pc.createAnswer();
          await pc.setLocalDescription(answer);
          flowWsRef.current?.send(JSON.stringify({ type: "answer", sdp: answer }));
        }).catch(() => {});
      } else if (msg.type === "ice-candidate" && msg.candidate) {
        if (hasRemote) { pc.addIceCandidate(new RTCIceCandidate(msg.candidate)).catch(() => {}); }
        else { pendingCandidates.push(msg.candidate); }
      }
    };
    flowRtcHandlersRef.current.add(rtcHandler);

    try {
      // Join room with retry (sender may not have created it yet). Each
      // attempt is raced against ~3 s and the socket closing, so a dead
      // signaling connection fails fast instead of hanging forever.
      let joined = false;
      for (let i = 0; i < 10 && !joined; i++) {
        if (i > 0) await new Promise(r => setTimeout(r, 400));
        if (ws.readyState !== WebSocket.OPEN) throw new Error("signaling connection closed");
        let h: ((msg: any) => void) | null = null;
        let t: ReturnType<typeof setTimeout> | undefined;
        let onClose: (() => void) | null = null;
        try {
          joined = await new Promise<boolean>((resolve, reject) => {
            h = (msg: any) => {
              if (msg.type === "room-joined" && (!msg.roomId || msg.roomId === roomId)) resolve(true);
              else if (isRoomError(msg, roomId, ["Room not found"])) resolve(false);
            };
            onClose = () => reject(new Error("signaling connection closed"));
            ws.addEventListener("close", onClose);
            flowRtcHandlersRef.current.add(h);
            t = setTimeout(() => resolve(false), 3000);
            ws.send(JSON.stringify({ type: "join-room", roomId }));
          });
        } finally {
          if (h) flowRtcHandlersRef.current.delete(h);
          if (t) clearTimeout(t);
          if (onClose) ws.removeEventListener("close", onClose);
        }
      }
      if (!joined) throw new Error("Could not join room");

      // Collect all 4 data channels from the sender. Wait until we see all
      // of them AND they're all in `open` state so the receive engine can
      // run parallel workers.
      const channels: RTCDataChannel[] = [];
      const CHANNEL_COUNT = 4;
      const allChannels = new Promise<RTCDataChannel[]>(resolve => {
        pc.ondatachannel = e => {
          e.channel.binaryType = "arraybuffer";
          channels.push(e.channel);
          if (channels.length === CHANNEL_COUNT) resolve(channels);
        };
      });
      await Promise.race([
        allChannels,
        new Promise<never>((_, r) => setTimeout(() => r(new Error("Timeout waiting for channels")), 30000)),
      ]);
      await Promise.all(channels.map(ch =>
        ch.readyState === "open"
          ? Promise.resolve()
          : new Promise<void>(resolve => { ch.addEventListener("open", () => resolve(), { once: true }); })
      ));

      setFlowState(prev => ({ ...prev, phase: "transferring" }));
      updateTransferLog(logId, { stage: "transferring (cold-p2p)" });
      track("receive_initiated", { source: "flow" });

      // In Tauri: stream chunks straight to disk via the Rust-backed sink
      // — the file never lives in JS memory, so size is bounded only by
      // disk space + the sender's pipe. In a browser fallback there's no
      // disk to write to, so use the legacy in-memory receiveFile path.
      let receivedSize = 0;
      let receivedName = "";
      let receivedPath = "";
      const recvPct = throttlePct(pct => { setFlowState(prev => ({ ...prev, progress: pct })); if (folder) noteFolderProgress(roomId, pct); });
      if (IS_TAURI_EARLY) {
        const sink = makeTauriRecvSink();
        // Route by first-byte: 0x10 (delta MANIFEST) → deltaReceive +
        // chunkstore-driven assembly; anything else → the legacy engine.
        // First message is re-fired into the engine handler if we fall
        // through, so no bytes are lost on the path-dependent peer.
        const { receiveWithRouting, getReceiveFolder } = await import("./deltaStore");
        const receiveFolder = await getReceiveFolder().catch(() => "");
        // Stall watchdog: if a transfer opens the file but then goes
        // silent (the dead-connection case that produced the v0.8.9
        // orphan files), abort and delete the partial instead of leaving
        // a husk in ~/VORP forever. The engine emits progress every
        // ~200ms while alive, so 30s of total silence means it's dead;
        // a slow-but-live link keeps resetting the timer.
        const STALL_MS = 30_000;
        let stallTimer: ReturnType<typeof setTimeout> | null = null;
        let onStall: (e: Error) => void = () => {};
        const stallPromise = new Promise<never>((_, reject) => { onStall = reject; });
        const armStall = () => {
          if (stallTimer) clearTimeout(stallTimer);
          stallTimer = setTimeout(() => onStall(new Error("receive stalled (no data for 30s)")), STALL_MS);
        };
        armStall();
        let r: Awaited<ReturnType<typeof receiveWithRouting>>;
        // A receive counts as a real transfer too: this blocks the auto-update
        // relaunch mid-receive and keeps the computer from sleeping.
        const endRealRecv = markRealTransferStart(senderId);
        void holdAwake(true);
        try {
          r = await Promise.race([
            receiveWithRouting({
              channels,
              sink,
              receiveFolder,
              onProgress: p => { armStall(); recvPct(p.percent); },
            }),
            stallPromise,
          ]);
        } catch (e) {
          await sink.abort();
          throw e;
        } finally {
          if (stallTimer) clearTimeout(stallTimer);
          endRealRecv();
          void holdAwake(false);
        }
        updateTransferLog(logId, { stage: `receive done (${r.mode})` });
        receivedSize = r.fileSize;
        receivedName = r.fileName;
        receivedPath = r.savedPath || sink.savedPath || "";
      } else {
        const { data, meta } = await receiveFile({
          channels,
          onProgress: p => recvPct(p.percent),
        });
        receivedSize = data.byteLength;
        receivedName = meta.name;
      }
      track("receive_completed", { source: "flow", size: receivedSize });
      // Record for activity history (receiver POV). senderId is the user
      // who sent us the file; we store it as receiverId on our own record
      // (it's the "other party" from our perspective).
      try {
        await api("/transfers", {
          method: "POST",
          body: JSON.stringify({
            fileName: receivedName,
            fileSize: receivedSize,
            receiverId: senderId,
            direction: "received",
          }),
        });
        loadHistory();
      } catch {}

      transferDelivered(logId, { path: "cold-p2p", peer: senderName });
      // Packed folder (new sender): one transfer → unpack into a tree.
      const unpacked = await unpackReceivedFolder(receivedPath, receivedName);
      if (unpacked) {
        setFlowState({ phase: "done", fileName: unpacked.folderName });
        notify("VORP", `Got ${unpacked.folderName} (${unpacked.fileCount} file${unpacked.fileCount === 1 ? "" : "s"}) from ${senderName}`);
      } else if (folder) {
        // Legacy per-file folder send (old sender): roll into the single
        // folder window and stay quiet — one notification fires when the
        // batch finishes. New senders pack, so this path is back-compat.
        noteFolderFileDone(roomId, folder.id, fileSize || 0);
        setFlowState({ phase: "idle" });
      } else {
        setFlowState({ phase: "done", fileName: receivedName });
        // Windows toast on receive completion — backgrounded VORP otherwise
        // leaves the user with no signal that the file landed.
        notify("VORP", `Got ${receivedName} from ${senderName}`);
      }
    } catch (err) {
      if (flowDeclinedRoomRef.current === roomId) {
        // The user pressed Decline on the toast mid-receive — this is a
        // cancel, not a failure. Partial data was already discarded by
        // sink.abort() above; clear the card instead of showing an error.
        flowDeclinedRoomRef.current = null;
        transferFailed(logId, "declined by user mid-receive", "user declined");
        setFlowState({ phase: "idle" });
      } else {
        transferFailed(logId, "cold-p2p receive", err);
        setFlowState({ phase: "error" });
        track("receive_failed", { source: "flow", error: String((err as any)?.message || err) });
      }
    } finally {
      flowRtcHandlersRef.current.delete(rtcHandler);
      pc.close(); flowPcRef.current = null;
    }
  };

  const handleFlowDecline = () => {
    if (!incomingFlow) return;
    flowWsRef.current?.send(JSON.stringify({ type: "flow-decline", toUserId: incomingFlow.senderId, roomId: incomingFlow.roomId }));
    setIncomingFlow(null);
  };

  // Auto-accept incoming Flow requests — no modal, the user's consent is
  // implicit by being "nearby" / on their friend list. Progress surfaces in
  // the bottom-right panel instead.
  const handleFlowAcceptRef = useRef(handleFlowAccept);
  useEffect(() => { handleFlowAcceptRef.current = handleFlowAccept; });
  useEffect(() => {
    if (incomingFlow) handleFlowAcceptRef.current();
  }, [incomingFlow?.roomId]);

  // Native OS notification on incoming flow-request. Fires regardless of
  // whether the receive popup spawn succeeds — so the user always knows
  // someone is sending, even if the app is hidden to tray. On Windows
  // we ALSO fire an interactive toast with Accept / Decline buttons
  // (see toast.rs). The toast is a UX upgrade; the simple notify above
  // is the always-on fallback in case the WinRT call fails or the user
  // has the focus-assist set to suppress action toasts.
  useEffect(() => {
    if (!incomingFlow) return;
    // Folder send: one heads-up on the FIRST file only, then silence —
    // the live folder window carries the rest. Without this gate the
    // user got one toast + notification per file (the original
    // complaint). index 0 is the first file the sender ships.
    if (incomingFlow.folder) {
      if (incomingFlow.folder.index === 0) {
        const n = incomingFlow.folder.count;
        notify("VORP", `${incomingFlow.senderName} is sending you ${incomingFlow.folder.name} (${n} file${n === 1 ? "" : "s"})`);
      }
      return;
    }
    notify("VORP", `${incomingFlow.senderName} is sending you ${prettyTransferName(incomingFlow.fileName)}`);
    if (!IS_TAURI) return;
    const senderFriend = friends.find(f => f.friendId === incomingFlow.senderId);
    const avatarUrl = senderFriend?.profilePicUrl || null;
    (window as any).__TAURI_INTERNALS__?.invoke("show_incoming_file_toast_cmd", {
      senderName: incomingFlow.senderName,
      fileName: incomingFlow.fileName,
      transferId: incomingFlow.roomId,
      avatarUrl,
    }).catch((e: any) => console.warn("[toast] interactive toast failed:", e));
  }, [incomingFlow?.roomId]);

  // Toast Accept / Decline button dispatch. Rust emits `toast-action`
  // with { verb, transferId } when the user clicks one of the buttons
  // on the interactive Windows toast. We map the verb to the existing
  // accept/decline flows. transferId is the roomId set when the flow-
  // request landed — bail if the user accepted via the in-app modal
  // already and there's no matching pending request.
  // Re-attach when incomingFlow changes so the listener closure sees
  // the live request instead of a stale snapshot.
  useEffect(() => {
    if (!IS_TAURI) return;
    let off: (() => void) | null = null;
    let offDisposed = false; // listen() resolves async; don't leak if cleaned up first
    import("@tauri-apps/api/event").then(({ listen }) => {
      listen<{ verb: string; transferId: string }>("toast-action", (e) => {
        const { verb, transferId } = e.payload;
        if (incomingFlow && incomingFlow.roomId === transferId) {
          if (verb === "accept") handleFlowAcceptRef.current();
          else if (verb === "decline") handleFlowDecline();
          return;
        }
        // Auto-accept fires the instant a request lands, so by the time
        // a human clicks the toast the request is usually already an
        // ACTIVE receive and incomingFlow is null. Decline used to be a
        // silent no-op here — the file kept downloading and the sender
        // saw "Sent!". Declining the active receive now cancels it
        // locally AND notifies the sender, which treats it as terminal
        // (no S3 fallback).
        if (verb === "decline") {
          const fs = flowStateRef.current;
          if (fs.roomId === transferId && fs.friendId &&
              (fs.phase === "connecting" || fs.phase === "transferring")) {
            flowDeclinedRoomRef.current = transferId;
            try {
              flowWsRef.current?.send(JSON.stringify({ type: "flow-decline", toUserId: fs.friendId, roomId: transferId }));
            } catch {}
            try { flowPcRef.current?.close(); } catch {}
            // Clear the card now — the receive promise settles via its
            // stall watchdog, which can take seconds.
            setFlowState({ phase: "idle" });
          }
        }
      }).then(unl => { if (offDisposed) unl(); else off = unl; });
    });
    return () => { offDisposed = true; if (off) off(); };
  }, [incomingFlow?.roomId]);

  // ---- Receive popup ---------------------------------------------------
  // Disabled in v0.3.13. The standalone Tauri WebviewWindow opened with
  // url "/popup-receive?…" — that path doesn't resolve to a static file
  // in the Tauri bundle, so the popup loaded nothing and stayed on
  // screen as an alwaysOnTop empty rectangle ("blank notification that
  // won't go away"). Closing it required killing the process.
  // Receivers are notified via:
  //   1. System notify() (Windows toast) — fires the moment incomingFlow
  //      is set, regardless of main-window visibility.
  //   2. In-app top-bar incoming card (rendered when incomingFlow is truthy).
  // Re-enable once the popup URL is reworked to use a hash route on the
  // existing app.html entry instead of a phantom /popup-receive path.
  const receivePopupActiveRef = useRef(false);

  // Relay flow progress to the popup window
  useEffect(() => {
    if (!IS_TAURI || !receivePopupActiveRef.current) return;
    // Only relay the receive side: if flowState has a fileName from incoming
    // transfer (set at line where handleFlowAccept fires), mirror progress.
    import("@tauri-apps/api/event").then(({ emit }) => {
      if (flowState.phase === "connecting" || flowState.phase === "transferring") {
        emit("popup:progress", { phase: flowState.phase, progress: flowState.progress || 0 });
      } else if (flowState.phase === "done") {
        emit("popup:progress", { phase: "done", progress: 100 });
        // Popup will auto-close itself 5s after receiving "done"
        receivePopupActiveRef.current = false;
      } else if (flowState.phase === "error" || flowState.phase === "declined") {
        emit("popup:progress", { phase: "error" });
        receivePopupActiveRef.current = false;
      }
    });
  }, [flowState.phase, flowState.progress]);

  // Listen for popup click → bring main window to focus
  useEffect(() => {
    if (!IS_TAURI) return;
    let off: (() => void) | null = null;
    let offDisposed = false; // listen() resolves async; don't leak if cleaned up first
    import("@tauri-apps/api/event").then(({ listen }) => {
      listen("popup:focus-main", async () => {
        try {
          const { getCurrentWindow } = await import("@tauri-apps/api/window");
          const w = getCurrentWindow();
          await w.show();
          await w.unminimize();
          await w.setFocus();
        } catch {}
      }).then(u => { if (offDisposed) u(); else off = u; });
    });
    return () => { offDisposed = true; if (off) off(); };
  }, []);

  // ---- Background (disabled for now) ----
  // bgEl removed

  // Hidden file inputs
  const fileInputs = (
    <>
      <input ref={fileInputRef} type="file" style={{ display: "none" }} onChange={handleFileChange} />
      <input ref={vaultInputRef} type="file" multiple style={{ display: "none" }} onChange={handleVaultFileChange} />
      <input ref={flowFileInputRef} type="file" style={{ display: "none" }} onChange={e => { const f = e.target.files?.[0]; if (f) setFlowPickedFile(f); e.target.value = ""; }} />
    </>
  );

  const cropModal = cropSrc && (
    <div className="crop-overlay" onClick={() => setCropSrc(null)}>
      <div className="crop-modal" onClick={e => e.stopPropagation()}>
        <h3 style={{ fontSize: 16, fontWeight: 700, letterSpacing: 1, textTransform: "uppercase", marginBottom: 16, textAlign: "center" }}>CROP PROFILE PICTURE</h3>
        <div
          className="crop-area"
          onMouseDown={(e) => { setCropDragging(true); setCropDragStart({ x: e.clientX - cropOffset.x, y: e.clientY - cropOffset.y }); }}
          onMouseMove={(e) => { if (cropDragging) setCropOffset({ x: e.clientX - cropDragStart.x, y: e.clientY - cropDragStart.y }); }}
          onMouseUp={() => setCropDragging(false)}
          onMouseLeave={() => setCropDragging(false)}
        >
          <img
            ref={(el) => { cropImgRef.current = el; }}
            src={cropSrc}
            alt="Crop preview"
            draggable={false}
            onLoad={(e) => {
              const img = e.currentTarget;
              const cs = Math.max(CROP_SIZE / img.naturalWidth, CROP_SIZE / img.naturalHeight);
              setCropImgDisplaySize({ w: Math.round(img.naturalWidth * cs), h: Math.round(img.naturalHeight * cs) });
            }}
            style={{
              position: "absolute",
              left: "50%", top: "50%",
              transform: `translate(calc(-50% + ${cropOffset.x}px), calc(-50% + ${cropOffset.y}px)) scale(${cropScale})`,
              width: cropImgDisplaySize.w,
              height: cropImgDisplaySize.h,
              maxWidth: "none", maxHeight: "none",
              display: "block",
              userSelect: "none",
              pointerEvents: "none",
            }}
          />
          <div className="crop-circle-outline" />
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 12, marginTop: 16 }}>
          <span style={{ fontSize: 12, color: "var(--text-dim)" }}>Zoom</span>
          <input type="range" min="1" max="3" step="0.05" value={cropScale} onChange={e => setCropScale(parseFloat(e.target.value))} style={{ flex: 1 }} />
        </div>
        <div style={{ display: "flex", gap: 12, marginTop: 20 }}>
          <button className="btn btn-ghost" onClick={() => setCropSrc(null)} style={{ flex: 1 }}>Cancel</button>
          <button className="btn btn-primary" onClick={handleCropConfirm} style={{ flex: 1 }}>Save</button>
        </div>
      </div>
      <canvas ref={cropCanvasRef} style={{ display: "none" }} />
    </div>
  );

  // =============================================
  // SPLASH OVERLAY (renders on top, fades out smoothly)
  // =============================================

  // Tauri splash screen
  // After 8 s on splash, show a "taking longer than usual" hint so the
  // user knows VORP isn't dead. The safety timeouts on auth + data
  // preload already prevent infinite hangs, but a 10–15 s wait on a slow
  // network feels broken without any visible signal that work is in
  // progress.
  const [splashSlow, setSplashSlow] = useState(false);
  useEffect(() => {
    if (!IS_TAURI || splashDone) return;
    const t = setTimeout(() => setSplashSlow(true), 8000);
    return () => clearTimeout(t);
  }, [splashDone]);

  const splashEl = IS_TAURI && !splashDone && (
    <div style={{
      position: "fixed", inset: 0, zIndex: 9999999,
      background: "#161618",
      opacity: splashFading ? 0 : 1,
      pointerEvents: splashFading ? "none" as const : "auto" as const,
      display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center",
      gap: 0,
      transition: "opacity 600ms ease",
    }}>
      <img src="/logo-splash.png" alt="VORP" style={{ width: 120, height: "auto", userSelect: "none", pointerEvents: "none" }} draggable={false} />
      {splashSlow && (
        <div style={{
          position: "absolute", bottom: 32, left: 0, right: 0,
          textAlign: "center", fontSize: 11,
          color: "rgba(255,255,255,0.45)",
          animation: "vorpOnboardIn 320ms ease both",
        }}>
          Taking longer than usual — check your network if this hangs.
        </div>
      )}
    </div>
  );

  // On Tauri: hold on splash until splashDone regardless of auth state — prevents tree-switch flicker
  // ---- Public share page (/s/:code) ----

  // Splash is rendered as an overlay inside the tree (see {splashEl} below)
  // so we never early-return just the splash — that causes a flash on unmount.
  if (!authChecked && !IS_TAURI_EARLY) {
    return null;
  }

  // =============================================
  // LOGGED IN — DASHBOARD
  // =============================================
  if (user && authChecked) {

    // ---- TOTP modals (shared between Profile + Settings) ----
    // Position-fixed full-screen overlays. Declared once here so both
    // views can drop them in without duplicating the JSX or stacking
    // two copies of the same modal on top of each other.
    const totpModalsJsx = (
      <>
        {passkeyOffer && (
          <div style={{ position: "fixed", inset: 0, zIndex: 10002, background: "rgba(0,0,0,0.55)", display: "flex", alignItems: "center", justifyContent: "center", padding: 16 }}
               onClick={() => setPasskeyOffer(false)}>
            <div style={{ background: "rgba(22,22,22,0.99)", border: "1px solid rgba(255,255,255,0.08)", borderRadius: 12, padding: 24, maxWidth: 360, width: "100%", color: "var(--text)" }}
                 onClick={e => e.stopPropagation()}>
              <h3 style={{ margin: "0 0 10px", fontSize: 16 }}>Save a passkey?</h3>
              <div style={{ fontSize: 12, color: "var(--text-dim)", lineHeight: 1.5, marginBottom: 18 }}>
                Use Face ID, Touch ID, Windows Hello, or your password manager to sign in next time — no password needed. You can also save it to your phone.
              </div>
              <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
                <button className="btn btn-ghost" onClick={() => { setPasskeyOffer(false); localStorage.setItem("vorp_passkey_dismissed", "1"); }} style={{ padding: "6px 14px", fontSize: 12 }}>Not now</button>
                <button className="btn btn-primary" onClick={openPasskeyEnroll} style={{ padding: "6px 14px", fontSize: 12 }}>Save passkey</button>
              </div>
              {passkeyMsg && <p style={{ fontSize: 11, color: "var(--text-dim)", margin: "12px 0 0" }}>{passkeyMsg}</p>}
            </div>
          </div>
        )}
        {totpEnroll && (
          <div style={{ position: "fixed", inset: 0, zIndex: 10002, background: "rgba(0,0,0,0.6)", display: "flex", alignItems: "center", justifyContent: "center", padding: 16 }}
               onClick={() => totpEnroll.step === "backup" ? null : setTotpEnroll(null)}>
            <div style={{ background: "rgba(22,22,22,0.99)", border: "1px solid rgba(255,255,255,0.08)", borderRadius: 12, padding: 24, maxWidth: 360, width: "100%", color: "var(--text)" }}
                 onClick={e => e.stopPropagation()}>
              {totpEnroll.step === "qr" ? (
                <>
                  <h3 style={{ margin: "0 0 12px", fontSize: 16 }}>Set up 2FA</h3>
                  <div style={{ fontSize: 12, color: "var(--text-dim)", lineHeight: 1.5, marginBottom: 14 }}>
                    Scan this QR with your authenticator app (Google Authenticator, Authy, 1Password, Bitwarden) and enter the 6-digit code it shows you.
                  </div>
                  {totpEnroll.qrDataUrl && (
                    <div style={{ display: "flex", justifyContent: "center", marginBottom: 12 }}>
                      <img src={totpEnroll.qrDataUrl} alt="2FA QR" width={220} height={220} style={{ borderRadius: 6 }} />
                    </div>
                  )}
                  <div style={{ fontSize: 11, color: "var(--text-dim)", marginBottom: 4 }}>Or enter this secret manually:</div>
                  <div style={{ fontFamily: "monospace", fontSize: 12, background: "rgba(255,255,255,0.04)", padding: "6px 8px", borderRadius: 4, marginBottom: 14, wordBreak: "break-all" }}>{totpEnroll.secret}</div>
                  <input
                    className="input"
                    type="text"
                    inputMode="numeric"
                    pattern="[0-9]*"
                    maxLength={6}
                    placeholder="123456"
                    value={totpEnrollCode}
                    onChange={e => setTotpEnrollCode(e.target.value.replace(/\D/g, "").slice(0, 6))}
                    autoFocus
                    onKeyDown={e => { if (e.key === "Enter") handleConfirmTotp(); }}
                    style={{ width: "100%", padding: "10px 14px", fontSize: 16, textAlign: "center", letterSpacing: 8, fontFamily: "inherit", marginBottom: 8 }}
                  />
                  {totpMsg && <p style={{ fontSize: 11, color: "var(--danger)", margin: "0 0 8px" }}>{totpMsg}</p>}
                  <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
                    <button className="btn btn-ghost" onClick={() => { setTotpEnroll(null); setTotpEnrollCode(""); setTotpMsg(""); }} style={{ padding: "6px 14px", fontSize: 12 }}>Cancel</button>
                    <button className="btn btn-primary" onClick={handleConfirmTotp} style={{ padding: "6px 14px", fontSize: 12 }}>Confirm</button>
                  </div>
                </>
              ) : (
                <>
                  <h3 style={{ margin: "0 0 12px", fontSize: 16 }}>Save your backup codes</h3>
                  <div style={{ fontSize: 12, color: "var(--text-dim)", lineHeight: 1.5, marginBottom: 14 }}>
                    You can use a backup code to sign in if you ever lose access to your authenticator app. Each code works only once. Save them somewhere safe — they won't be shown again.
                  </div>
                  <div style={{ background: "rgba(255,255,255,0.04)", borderRadius: 6, padding: 12, fontFamily: "monospace", fontSize: 13, lineHeight: 1.8, marginBottom: 14 }}>
                    {(totpEnroll.backupCodes || []).map(c => <div key={c}>{c}</div>)}
                  </div>
                  <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
                    <button className="btn btn-ghost" onClick={() => navigator.clipboard?.writeText((totpEnroll.backupCodes || []).join("\n"))} style={{ padding: "6px 14px", fontSize: 12 }}>Copy</button>
                    <button className="btn btn-primary" onClick={() => { setTotpEnroll(null); setTotpEnrollCode(""); setTotpMsg(""); }} style={{ padding: "6px 14px", fontSize: 12 }}>I've saved these</button>
                  </div>
                </>
              )}
            </div>
          </div>
        )}
        {totpDisableOpen && (
          <div style={{ position: "fixed", inset: 0, zIndex: 10002, background: "rgba(0,0,0,0.6)", display: "flex", alignItems: "center", justifyContent: "center", padding: 16 }}
               onClick={() => { setTotpDisableOpen(false); setTotpDisableCode(""); setTotpMsg(""); }}>
            <div style={{ background: "rgba(22,22,22,0.99)", border: "1px solid rgba(255,255,255,0.08)", borderRadius: 12, padding: 24, maxWidth: 340, width: "100%", color: "var(--text)" }}
                 onClick={e => e.stopPropagation()}>
              <h3 style={{ margin: "0 0 12px", fontSize: 16 }}>Disable 2FA</h3>
              <div style={{ fontSize: 12, color: "var(--text-dim)", lineHeight: 1.5, marginBottom: 14 }}>
                Enter a code from your authenticator app to confirm. You can also use any unused backup code.
              </div>
              <input
                className="input"
                type="text"
                placeholder="123456 or backup code"
                value={totpDisableCode}
                onChange={e => setTotpDisableCode(e.target.value.toUpperCase().slice(0, 12))}
                autoFocus
                onKeyDown={e => { if (e.key === "Enter") handleDisableTotp(); }}
                style={{ width: "100%", padding: "10px 14px", fontSize: 14, textAlign: "center", fontFamily: "inherit", marginBottom: 8 }}
              />
              {totpMsg && <p style={{ fontSize: 11, color: "var(--danger)", margin: "0 0 8px" }}>{totpMsg}</p>}
              <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
                <button className="btn btn-ghost" onClick={() => { setTotpDisableOpen(false); setTotpDisableCode(""); setTotpMsg(""); }} style={{ padding: "6px 14px", fontSize: 12 }}>Cancel</button>
                <button className="btn btn-primary" onClick={handleDisableTotp} style={{ padding: "6px 14px", fontSize: 12 }}>Disable 2FA</button>
              </div>
            </div>
          </div>
        )}
      </>
    );

    // ---- Render view content ----
    const renderViewContent = () => {

    // ---- SEND ----
    if (view === "send") {
      const acceptedFriends = friends.filter(f => f.status === "accepted");


      const filteredFriends = acceptedFriends.filter(f => !sendFriendSearch || f.username.toLowerCase().includes(sendFriendSearch.toLowerCase()));
      const displayFriends = filteredFriends.slice(0, sendFriendSearch ? 20 : 6);

      return (
          <main className="main send-flow">
            <div className="send-flow-col">
              <div className="section-header">SEND</div>
              {sendStatus === "uploading" ? (
                <div className="progress-section fade-in" style={{ width: "100%", display: "flex", flexDirection: "column", alignItems: "center", gap: 22, padding: "12px 0 16px" }}>
                  {/* Dotted ring shared with the contact send flow so
                      uploading and sending feel like the same motion. */}
                  <div style={{ width: 180, height: 180, position: "relative", flexShrink: 0 }}>
                    <svg width="180" height="180" style={{ position: "absolute", top: 0, left: 0 }}>
                      {Array.from({ length: 36 }).map((_, i) => {
                        const angleDeg = 90 + (i * 360 / 36);
                        const angleRad = angleDeg * Math.PI / 180;
                        const cx = 90 + 88 * Math.cos(angleRad);
                        const cy = 90 + 88 * Math.sin(angleRad);
                        const lit = i < (sendProgress * 36 / 100);
                        return <circle key={i} cx={cx} cy={cy} r={1.6} fill={lit ? "#fff" : "rgba(255,255,255,0.22)"} style={{ transition: "fill 0.15s ease" }} />;
                      })}
                    </svg>
                    <div style={{
                      position: "absolute", top: 12, left: 12,
                      width: 156, height: 156, borderRadius: "50%",
                      display: "flex", alignItems: "center", justifyContent: "center",
                      background: "rgba(255,255,255,0.04)",
                      color: "rgba(255,255,255,0.7)",
                    }}>
                      <div style={{ transform: "scale(2)" }}>{Icons.file}</div>
                    </div>
                  </div>
                  <div style={{ textAlign: "center", maxWidth: 320 }}>
                    <div style={{ fontSize: 14, color: "#fff", fontWeight: 500, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{sendFileName || selectedFile?.name}</div>
                    <div style={{ fontSize: 12, color: "rgba(255,255,255,0.55)", marginTop: 4, letterSpacing: 0.2 }}>{sendProgress}%</div>
                  </div>
                </div>
              ) : sendStatus === "error" ? (
                <div className="glass-panel fade-in" style={{ textAlign: "center" }}>
                  <p style={{ color: "var(--danger)", marginBottom: 16 }}>{sendError}</p>
                  <button className="btn btn-ghost" onClick={() => setSendStatus("idle")}>TRY AGAIN</button>
                </div>
              ) : !selectedFile ? (
                <div
                  className={`dropzone fade-in${sendDragOver ? " drag-over" : ""}`}
                  onClick={handlePickFile}
                  onDragOver={e => { e.preventDefault(); setSendDragOver(true); }}
                  onDragEnter={e => { e.preventDefault(); setSendDragOver(true); }}
                  onDragLeave={() => setSendDragOver(false)}
                  onDrop={e => { e.preventDefault(); setSendDragOver(false); const f = e.dataTransfer.files?.[0]; if (f) { setSelectedFile(f); setSelectedFilePath(null); setSendFileName(f.name); setSendNote(""); } }}
                >
                  <div className="dropzone-icon">
                    <svg width="24" height="24" viewBox="0 0 24 24" fill="none"><path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/><path d="M17 8l-5-5-5 5M12 3v12" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/></svg>
                  </div>
                  <div className="dropzone-text">{sendDragOver ? "Drop to send" : "Select a file to send"}</div>
                  <div className="dropzone-hint">Any file type, any size</div>
                </div>
              ) : (
                <div className="presend fade-in">
                  <div className="presend-preview">
                    {selectedFile.type.startsWith("image/") ? (
                      <img src={URL.createObjectURL(selectedFile)} alt="" className="presend-thumb" />
                    ) : (
                      <div className="presend-icon">
                        <svg width="28" height="28" viewBox="0 0 24 24" fill="none"><path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8l-6-6z" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/><path d="M14 2v6h6" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/></svg>
                        <span className="presend-ext">{selectedFile.name.split(".").pop()?.toUpperCase() || ""}</span>
                      </div>
                    )}
                  </div>
                  <input
                    className="presend-filename"
                    value={sendFileName}
                    onChange={e => setSendFileName(e.target.value)}
                    spellCheck={false}
                  />
                  <div className="presend-meta">{formatSize(selectedFile.size)}</div>
                  <input
                    className="presend-note"
                    placeholder="Add a message (optional)"
                    value={sendNote}
                    onChange={e => setSendNote(e.target.value)}
                    maxLength={200}
                  />
                  {/* Code sending removed entirely (product is P2P-to-friends
                      + offline queue only). Pick the recipient from the
                      SEND TO FRIEND list below; there is no code option. */}
                  <div className="presend-actions">
                    <button className="btn btn-ghost" onClick={handlePickFile}>CHANGE FILE</button>
                  </div>
                  <div className="presend-hint" style={{ fontSize: 11, color: "rgba(255,255,255,0.4)", textAlign: "center", marginTop: 8 }}>
                    Pick a friend below to send.
                  </div>
                </div>
              )}

              {/* Search + Send to Friend */}
              <div className="send-friends-section">
                <div className="section-header" style={{ fontSize: 11 }}>SEND TO FRIEND</div>
                <input
                  className="send-friend-search"
                  placeholder="Search friends"
                  value={sendFriendSearch}
                  onChange={e => setSendFriendSearch(e.target.value)}
                />
                {acceptedFriends.length === 0 ? (
                  <div className="empty-state" style={{ fontSize: 12, padding: "12px 0" }}>No connections yet. Add people from the Connections tab.</div>
                ) : displayFriends.length === 0 ? (
                  <div className="empty-state" style={{ fontSize: 12, padding: "12px 0" }}>No matches</div>
                ) : (
                  <div className="send-friend-list">
                    {displayFriends.map((f) => (
                      <div key={f.friendId} className="send-friend-item" onClick={() => handleSendToFriend(f.friendId)}>
                        <Avatar url={f.profilePicUrl} name={f.username} size="sm" />
                        <span className="send-friend-name">{f.username}</span>
                        <span className="send-friend-arrow">{Icons.send}</span>
                      </div>
                    ))}
                    {!sendFriendSearch && filteredFriends.length > 6 && (
                      <div className="send-friend-more">{filteredFriends.length - 6} more</div>
                    )}
                  </div>
                )}
                {friendMsg && <p style={{ fontSize: 12, color: "var(--text-muted)", marginTop: 6, textAlign: "center" }}>{friendMsg}</p>}
              </div>
            </div>
          </main>
      );
    }

    // ---- RECEIVE (Fluent) ----
    // ---- FRIENDS ----
    if (view === "friends" || view === "connections") {
      const accepted = friends.filter(f => f.status === "accepted");
      const incoming = friends.filter(f => f.status === "incoming");
      const outgoing = friends.filter(f => f.status === "outgoing");

      return (
        <main className="main flat-view">
            <div className="flat-col">
              <div style={{ display: "flex", gap: 8 }}>
                <input className="input" placeholder="Search username" value={searchQuery} onChange={(e) => setSearchQuery(e.target.value)} onKeyDown={(e) => e.key === "Enter" && handleSearch()} />
                <button className="btn btn-primary" onClick={handleSearch} style={{ padding: "12px 16px" }}>{Icons.search}</button>
              </div>
              {friendMsg && <p style={{ fontSize: 12, color: "var(--text-muted)", marginTop: 8, textAlign: "center" }}>{friendMsg}</p>}
              {searchResults.length > 0 && (
                <div style={{ marginTop: 12, display: "flex", flexDirection: "column", gap: 2 }}>
                  {searchResults.map((r) => (
                    <div key={r.userId} className="flat-row">
                      <span className="flat-row-name">{r.username}</span>
                      <button className="btn btn-ghost" onClick={() => handleFriendRequest(r.username, r.userId)} style={{ fontSize: 10 }}>ADD</button>
                    </div>
                  ))}
                </div>
              )}
              <div style={{ marginTop: 20 }}>
                <div className="flat-list" style={{ marginBottom: 12 }}>
                  <div className="flat-row" style={{ cursor: "pointer" }} onClick={() => showToast("Send to Phone (coming soon)")}>
                    <div style={{ display: "flex", alignItems: "center", gap: 10, minWidth: 0 }}>
                      <div style={{ display: "flex", alignItems: "center", justifyContent: "center", width: 38, height: 38, borderRadius: "50%", background: "var(--accent)", color: "#fff", flexShrink: 0 }}>{Icons.phone}</div>
                      <div style={{ display: "flex", flexDirection: "column", minWidth: 0 }}>
                        <span className="flat-row-name">iPhone</span>
                        <span style={{ fontSize: 11, color: "var(--text-dim)" }}>Your phone</span>
                      </div>
                    </div>
                    <span style={{ fontSize: 10, color: "var(--text-dim)", textTransform: "uppercase", letterSpacing: "0.05em", border: "1px solid var(--border, rgba(255,255,255,0.12))", borderRadius: 999, padding: "3px 8px" }}>Soon</span>
                  </div>
                </div>
                {outboxItems.length > 0 && (
                  <div style={{ marginBottom: 16 }}>
                    <div className="section-header">Waiting to send ({outboxItems.length})</div>
                    <div className="flat-list">
                      {outboxItems.map((it) => (
                        <div key={it.id} className="flat-row">
                          <div style={{ display: "flex", alignItems: "center", gap: 10, minWidth: 0 }}>
                            <div style={{ display: "flex", alignItems: "center", justifyContent: "center", width: 32, height: 32, borderRadius: 8, background: it.failedReason ? "rgba(239,68,68,0.15)" : "var(--surface-2, rgba(255,255,255,0.05))", color: it.failedReason ? "var(--danger)" : "var(--text-muted)", flexShrink: 0 }}>{Icons.file}</div>
                            <div style={{ display: "flex", flexDirection: "column", minWidth: 0 }}>
                              <span className="flat-row-name" style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{it.fileName}</span>
                              <span style={{ fontSize: 10, color: it.failedReason ? "var(--danger)" : "var(--text-dim)" }}>
                                {it.failedReason
                                  ? `Couldn't send — ${it.failedReason}`
                                  : `To ${it.recipientUsername} · ${formatSize(it.fileSize)} · delivers when they're online`}
                              </span>
                            </div>
                          </div>
                          <button className="btn btn-ghost" onClick={() => cancelOutboxItem(it.id)} style={{ padding: "6px 8px", fontSize: 10, color: "var(--text-muted)" }} title="Cancel">{Icons.x}</button>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
                <div className="section-header">Connections ({accepted.length})</div>
                {accepted.length === 0 ? (
                  <InviteFriendCard username={user?.username || ""} />
                ) : (
                  <div className="flat-list">
                  {accepted.map((f) => (
                    <div key={f.friendId} className="flat-row">
                      <div style={{ display: "flex", alignItems: "center", gap: 10, cursor: "pointer" }} onClick={() => handleViewProfile(f.friendId)}>
                        <Avatar url={f.profilePicUrl} name={f.username} size="sm" />
                        <span className="flat-row-name">{f.username}</span>
                      </div>
                      <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                        <button className="btn btn-primary" onClick={() => handleSendToFriend(f.friendId)} style={{ padding: "6px 12px", fontSize: 10 }}>Send file</button>
                        <button className="btn btn-ghost" onClick={() => handleRemoveFriend(f.friendId)} style={{ padding: "6px 8px", fontSize: 10, color: "var(--text-muted)" }}>{Icons.x}</button>
                      </div>
                    </div>
                  ))}
                  </div>
                )}
              </div>
              {outgoing.length > 0 && (
                <div style={{ marginTop: 20 }}>
                  <div className="section-header">OUTGOING REQUESTS ({outgoing.length})</div>
                  <div className="flat-list">
                  {outgoing.map((f) => (
                    <div key={f.friendId} className="flat-row">
                      <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                        <Avatar url={f.profilePicUrl} name={f.username} size="sm" />
                        <span className="flat-row-name">{f.username}</span>
                      </div>
                      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                        <span style={{ fontSize: 11, color: "var(--text-dim)" }}>Pending</span>
                        <button className="btn btn-ghost" onClick={() => handleRemoveFriend(f.friendId)} style={{ padding: "6px 8px", fontSize: 10, color: "var(--danger)" }}>{Icons.x}</button>
                      </div>
                    </div>
                  ))}
                  </div>
                </div>
              )}
              {incoming.length > 0 && (
                <div style={{ marginTop: 20 }}>
                  <div className="section-header">INCOMING REQUESTS ({incoming.length})</div>
                  <div className="flat-list">
                  {incoming.map((f) => (
                    <div key={f.friendId} className="flat-row">
                      <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                        <Avatar url={f.profilePicUrl} name={f.username} size="sm" />
                        <span className="flat-row-name">{f.username}</span>
                      </div>
                      <div style={{ display: "flex", gap: 6 }}>
                        <button className="btn btn-primary" onClick={() => handleAcceptFriend(f.friendId)} style={{ padding: "6px 12px", fontSize: 10 }}>Accept</button>
                        <button className="btn btn-ghost" onClick={() => handleRemoveFriend(f.friendId)} style={{ padding: "6px 12px", fontSize: 10 }}>DENY</button>
                      </div>
                    </div>
                  ))}
                  </div>
                </div>
              )}
            </div>
          </main>
      );
    }

    // ---- INBOX ----
    if (view === "inbox") {
      return (
        <main className="main flat-view">
            <div className="flat-col">
              <div className="section-header">INCOMING FILES ({queueItems.length})</div>
              {queueItems.length === 0 ? (
                <div style={{ display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", padding: "64px 0", gap: 10, textAlign: "center" }}>
                  <div style={{ fontSize: 14, fontWeight: 600 }}>No incoming files yet</div>
                  <div style={{ fontSize: 12, color: "var(--text-dim)", lineHeight: 1.6 }}>When someone sends you a file, it shows up here.</div>
                  <button className="btn btn-ghost" onClick={() => setView("connections")} style={{ marginTop: 8, fontSize: 12 }}>Add a connection</button>
                </div>
              ) : (
                <div className="flat-list">
                {queueItems.map((item) => (
                  <div key={item.queueId} className="inbox-item">
                    <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
                      <div className="inbox-file-icon">{Icons.file}</div>
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <div className="inbox-file-name">{item.fileName}</div>
                        <div className="inbox-file-meta">
                          {formatSize(item.fileSize)} · from {item.senderUsername || "unknown"} · {timeAgo(item.createdAt)}
                        </div>
                      </div>
                    </div>
                    <div className="inbox-actions">
                      <button className="btn btn-primary" onClick={() => handleQueueAccept(item.queueId)} style={{ padding: "6px 14px", fontSize: 11 }}>Accept</button>
                      <button className="btn btn-ghost" onClick={() => handleQueueSaveToVault(item.queueId)} style={{ padding: "6px 10px", fontSize: 11 }}>{Icons.vault}</button>
                      <button className="btn btn-ghost" onClick={() => handleQueueDecline(item.queueId)} style={{ padding: "6px 10px", fontSize: 11, color: "var(--danger)" }}>Decline</button>
                    </div>
                  </div>
                ))}
                </div>
              )}
              <button className="btn btn-ghost" onClick={loadQueue} style={{ marginTop: 8, width: "100%" }}>Refresh</button>
            </div>
          </main>
      );
    }

    // ---- Shared file helpers (used by vault + dashboard) ----
    const getFileCategory = (name: string, mime: string): "image" | "video" | "audio" | "document" | "other" => {
      if (mime.startsWith("image/") || /\.(png|jpe?g|gif|webp|svg|bmp|ico)$/i.test(name)) return "image";
      if (mime.startsWith("video/") || /\.(mp4|mov|avi|mkv|webm)$/i.test(name)) return "video";
      if (mime.startsWith("audio/") || /\.(mp3|wav|ogg|flac|aac)$/i.test(name)) return "audio";
      if (/\.(pdf|docx?|xlsx?|pptx?|txt|csv|json|xml|html|md)$/i.test(name)) return "document";
      return "other";
    };
    const getFileIcon = (name: string, mime: string) => {
      const cat = getFileCategory(name, mime);
      if (cat === "image") return <svg width="24" height="24" viewBox="0 0 24 24" fill="none"><rect x="3" y="3" width="18" height="18" rx="2" stroke="currentColor" strokeWidth="1.5"/><circle cx="8.5" cy="8.5" r="1.5" fill="currentColor"/><path d="M21 15l-5-5L5 21" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/></svg>;
      if (cat === "video") return <svg width="24" height="24" viewBox="0 0 24 24" fill="none"><rect x="2" y="4" width="15" height="16" rx="2" stroke="currentColor" strokeWidth="1.5"/><path d="M17 9l5-3v12l-5-3V9z" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/></svg>;
      if (cat === "audio") return <svg width="24" height="24" viewBox="0 0 24 24" fill="none"><path d="M9 18V5l12-2v13" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/><circle cx="6" cy="18" r="3" stroke="currentColor" strokeWidth="1.5"/><circle cx="18" cy="16" r="3" stroke="currentColor" strokeWidth="1.5"/></svg>;
      if (cat === "document") return <svg width="24" height="24" viewBox="0 0 24 24" fill="none"><path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8l-6-6z" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/><path d="M14 2v6h6M16 13H8M16 17H8M10 9H8" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/></svg>;
      return Icons.file;
    };
    const getFileExt = (name: string) => { const parts = name.split("."); return parts.length > 1 ? parts.pop()!.toUpperCase() : ""; };

    // ---- VAULT ----
    if (view === "vault") {

      const folderIcon = <svg width="24" height="24" viewBox="0 0 24 24" fill="none"><path d="M22 19a2 2 0 01-2 2H4a2 2 0 01-2-2V5a2 2 0 012-2h5l2 3h9a2 2 0 012 2v11z" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/></svg>;

      // Filter to current folder, then apply search/filter/sort
      const inCurrentFolder = storageFiles.filter(f => (f.parentFolder || "") === currentFolder);
      const folders = inCurrentFolder.filter(f => f.isFolder);
      const files = inCurrentFolder.filter(f => !f.isFolder);

      const filteredFiles = files
        .filter(f => vaultFilter === "all" || getFileCategory(f.name, f.mimeType) === vaultFilter)
        .filter(f => !vaultSearch || f.name.toLowerCase().includes(vaultSearch.toLowerCase()))
        .sort((a, b) => {
          if (vaultSort === "newest") return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
          if (vaultSort === "oldest") return new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime();
          if (vaultSort === "largest") return b.size - a.size;
          if (vaultSort === "smallest") return a.size - b.size;
          return a.name.localeCompare(b.name);
        });

      const filteredFolders = folders
        .filter(f => !vaultSearch || f.name.toLowerCase().includes(vaultSearch.toLowerCase()))
        .sort((a, b) => a.name.localeCompare(b.name));

      const filtered = [...filteredFolders, ...filteredFiles];

      return (
        <main className="main"
          onPointerDown={onVaultGridPointerDown}
          style={{ flexDirection: "column", gap: 0, padding: "16px 32px", margin: "0 -32px", touchAction: "pan-y" }}>
            <div style={{ width: "100%", padding: "0 8px" }}>
              {/* Vault header */}
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 12 }}>
                <div>
                  <div className="section-header" style={{ margin: 0 }}>VORP FOLDER</div>
                  <div style={{ fontSize: 11, color: "var(--text-dim)", marginTop: 2 }}>{formatSize(storageTotalUsed)} / {formatSize(storageLimit)} used</div>
                </div>
                <div style={{ display: "flex", gap: 6 }}>
                  <button className="btn btn-ghost" onClick={() => setCreatingFolder(true)} style={{ padding: "8px 12px", fontSize: 11, display: "flex", alignItems: "center", gap: 5 }}>
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none"><path d="M22 19a2 2 0 01-2 2H4a2 2 0 01-2-2V5a2 2 0 012-2h5l2 3h9a2 2 0 012 2v11z" stroke="currentColor" strokeWidth="1.5"/><path d="M12 11v6M9 14h6" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/></svg>
                    NEW FOLDER
                  </button>
                  <button className="btn btn-primary" onClick={handleVaultUpload} style={{ padding: "8px 16px", fontSize: 11, display: "flex", alignItems: "center", gap: 6 }}>{Icons.send} UPLOAD</button>
                </div>
              </div>

              {/* Breadcrumbs */}
              {folderPath.length > 0 && (
                <div style={{ display: "flex", alignItems: "center", gap: 4, marginBottom: 12, fontSize: 12, flexWrap: "wrap" }}>
                  <button className="btn btn-ghost" onClick={() => navigateToBreadcrumb(-1)} style={{ padding: "4px 8px", fontSize: 11, color: "var(--accent)" }}>VORP FOLDER</button>
                  {folderPath.map((fp, i) => (
                    <span key={fp.id} style={{ display: "flex", alignItems: "center", gap: 4 }}>
                      <span style={{ color: "var(--text-dim)" }}>/</span>
                      <button
                        className="btn btn-ghost"
                        onClick={() => navigateToBreadcrumb(i)}
                        style={{ padding: "4px 8px", fontSize: 11, color: i === folderPath.length - 1 ? "var(--text)" : "var(--accent)", fontWeight: i === folderPath.length - 1 ? 600 : 400 }}
                      >{fp.name}</button>
                    </span>
                  ))}
                </div>
              )}
              {/* Create folder inline */}
              {creatingFolder && (
                <div style={{ display: "flex", gap: 8, marginBottom: 12, alignItems: "center" }}>
                  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" style={{ color: "var(--accent)", flexShrink: 0 }}><path d="M22 19a2 2 0 01-2 2H4a2 2 0 01-2-2V5a2 2 0 012-2h5l2 3h9a2 2 0 012 2v11z" stroke="currentColor" strokeWidth="1.5"/></svg>
                  <input
                    className="input"
                    placeholder="Folder name..."
                    value={newFolderName}
                    onChange={e => setNewFolderName(e.target.value)}
                    onKeyDown={e => { if (e.key === "Enter") handleCreateFolder(); if (e.key === "Escape") { setCreatingFolder(false); setNewFolderName(""); } }}
                    style={{ flex: 1, padding: "6px 10px", fontSize: 12 }}
                    autoFocus
                  />
                  <button className="btn btn-primary" onClick={handleCreateFolder} style={{ padding: "6px 14px", fontSize: 11 }}>Create</button>
                  <button className="btn btn-ghost" onClick={() => { setCreatingFolder(false); setNewFolderName(""); }} style={{ padding: "6px 8px", fontSize: 11 }}>{Icons.x}</button>
                </div>
              )}

              {/* Back button when inside a folder */}
              {currentFolder && (
                <button className="btn btn-ghost" onClick={navigateUp} style={{ padding: "6px 10px", fontSize: 11, display: "flex", alignItems: "center", gap: 5, marginBottom: 8 }}>
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none"><path d="M19 12H5M12 19l-7-7 7-7" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/></svg>
                  BACK
                </button>
              )}

              {/* Search + filter bar */}
              <div style={{ display: "flex", gap: 8, marginBottom: 12, flexWrap: "wrap" }}>
                <div style={{ flex: 1, minWidth: 180, position: "relative" }}>
                  <input className="input" placeholder="Search files..." value={vaultSearch} onChange={e => setVaultSearch(e.target.value)} style={{ width: "100%", paddingLeft: 32 }} />
                  <span style={{ position: "absolute", left: 10, top: "50%", transform: "translateY(-50%)", color: "var(--text-dim)", pointerEvents: "none" }}>{Icons.search}</span>
                </div>
                <select className="input" value={vaultFilter} onChange={e => setVaultFilter(e.target.value as any)} style={{ width: "auto", minWidth: 100 }}>
                  <option value="all">All Types</option>
                  <option value="image">Images</option>
                  <option value="video">Videos</option>
                  <option value="audio">Audio</option>
                  <option value="document">Documents</option>
                  <option value="other">Other</option>
                </select>
                <select className="input" value={vaultSort} onChange={e => setVaultSort(e.target.value as any)} style={{ width: "auto", minWidth: 100 }}>
                  <option value="newest">Newest</option>
                  <option value="oldest">Oldest</option>
                  <option value="largest">Largest</option>
                  <option value="smallest">Smallest</option>
                  <option value="name">Name</option>
                </select>
                <div style={{ display: "flex", gap: 2 }}>
                  <button className={`btn btn-ghost${vaultSelectMode ? " active" : ""}`} onClick={() => { setVaultSelectMode(!vaultSelectMode); if (vaultSelectMode) setVaultSelected(new Set()); }} style={{ padding: "6px 8px" }} title="Toggle select mode">
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none"><path d="M9 11l3 3L22 4" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/><path d="M21 12v7a2 2 0 01-2 2H5a2 2 0 01-2-2V5a2 2 0 012-2h11" stroke="currentColor" strokeWidth="1.5"/></svg>
                  </button>
                  <button className={`btn btn-ghost${vaultViewMode === "grid" ? " active" : ""}`} onClick={() => setVaultViewMode("grid")} style={{ padding: "6px 8px" }} title="Grid view">
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none"><rect x="3" y="3" width="7" height="7" rx="1" stroke="currentColor" strokeWidth="1.5"/><rect x="14" y="3" width="7" height="7" rx="1" stroke="currentColor" strokeWidth="1.5"/><rect x="3" y="14" width="7" height="7" rx="1" stroke="currentColor" strokeWidth="1.5"/><rect x="14" y="14" width="7" height="7" rx="1" stroke="currentColor" strokeWidth="1.5"/></svg>
                  </button>
                  <button className={`btn btn-ghost${vaultViewMode === "list" ? " active" : ""}`} onClick={() => setVaultViewMode("list")} style={{ padding: "6px 8px" }} title="List view">
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none"><path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/></svg>
                  </button>
                </div>
              </div>

              {/* Storage bar */}
              <div style={{ marginBottom: 16 }}>
                <div style={{ height: 4, borderRadius: 2, background: "var(--glass-border)", overflow: "hidden" }}>
                  <div style={{ height: "100%", borderRadius: 2, background: "var(--accent)", width: `${storageLimit ? Math.min((storageTotalUsed / storageLimit) * 100, 100) : 0}%`, transition: "width 0.3s" }} />
                </div>
              </div>

              {/* File grid/list — marquee interaction area */}
              {filtered.length === 0 ? (
                <div style={{ display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", padding: "64px 0", gap: 10, textAlign: "center", minHeight: 200 }}>
                  {storageFiles.length === 0 && !currentFolder ? (
                    <>
                      <div style={{ fontSize: 14, fontWeight: 600 }}>Your encrypted storage</div>
                      <div style={{ fontSize: 12, color: "var(--text-dim)", lineHeight: 1.6 }}>Accepted files can be saved here automatically.</div>
                      <button className="btn btn-ghost" onClick={() => setView("settings")} style={{ marginTop: 8, fontSize: 12 }}>Open settings</button>
                    </>
                  ) : currentFolder ? (
                    <div style={{ fontSize: 13, color: "var(--text-dim)" }}>This folder is empty.</div>
                  ) : (
                    <div style={{ fontSize: 13, color: "var(--text-dim)" }}>No files match your search.</div>
                  )}
                </div>
              ) : (
                <div
                  ref={vaultGridRef}
                  className={vaultViewMode === "grid" ? "vault-grid" : "vault-list-container"}
                  style={{ position: "relative" }}
                >
                  {filtered.map((f, idx) => {
                    const selected = vaultSelected.has(f.fileId);
                    const isDragging = vaultDragging.includes(f.fileId);
                    if (vaultViewMode === "grid") {
                      return (
                        <div key={f.fileId}
                          data-vault-id={f.fileId}
                          {...(f.isFolder ? { "data-vault-folder-id": f.fileId } : {})}
                          className={`vault-card${selected ? " selected" : ""}${isDragging ? " dragging" : ""}${vaultDropTarget === f.fileId ? " drag-over" : ""}`}
                          onClick={e => { if (!vaultInteraction.current.moved) handleVaultItemClick(e, f.fileId, idx, filtered); }}
                          onDoubleClick={() => !f.isFolder && handleVaultPreview(f.fileId, f.name)}
                          onContextMenu={e => handleVaultContextMenu(e, f.fileId)}
                          style={{ cursor: isDragging ? "grabbing" : "pointer" }}
                        >
                          {/* Checkbox — always hoverable, visible when selected or in select mode */}
                          <label className={`vault-card-select${selected || vaultSelectMode ? " vault-card-select-visible" : ""}`} onClick={e => { e.stopPropagation(); toggleVaultSelect(f.fileId); }}>
                            <input type="checkbox" checked={selected} onChange={() => {}} />
                          </label>
                          {/* 3-dot menu */}
                          <div className="vault-card-menu-wrap">
                            <button className="vault-card-menu-btn" onClick={(e) => {
                              e.stopPropagation();
                              if (vaultMenuOpen === f.fileId) { setVaultMenuOpen(null); return; }
                              const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
                              const flip = rect.bottom + 220 > window.innerHeight;
                              setVaultMenuPos({ x: rect.right, y: flip ? rect.top : rect.bottom, flip });
                              setVaultMenuOpen(f.fileId);
                            }}>
                              <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><circle cx="12" cy="5" r="1.5"/><circle cx="12" cy="12" r="1.5"/><circle cx="12" cy="19" r="1.5"/></svg>
                            </button>
                          </div>
                          <div className="vault-card-preview">
                            <div className="vault-card-icon" style={f.isFolder ? { color: "var(--accent)" } : undefined}>{f.isFolder ? folderIcon : getFileIcon(f.name, f.mimeType)}</div>
                            {!f.isFolder && getFileExt(f.name) && <span className="vault-card-ext">{getFileExt(f.name)}</span>}
                          </div>
                          <div className="vault-card-info">
                            {renamingFile === f.fileId ? (
                              <div style={{ display: "flex", gap: 4 }}>
                                <input className="input" value={renameValue} onChange={e => setRenameValue(e.target.value)} onKeyDown={e => { if (e.key === "Enter") handleVaultRename(f.fileId); e.stopPropagation(); }} onClick={e => e.stopPropagation()} style={{ padding: "2px 6px", fontSize: 11, flex: 1 }} autoFocus />
                                <button className="btn btn-ghost" onClick={(e) => { e.stopPropagation(); handleVaultRename(f.fileId); }} style={{ padding: "2px 6px", fontSize: 9 }}>OK</button>
                              </div>
                            ) : (
                              <>
                                <div className="vault-card-name" title={f.name}>{f.name}</div>
                                <div className="vault-card-meta">{f.isFolder ? `${storageFiles.filter(sf => sf.parentFolder === f.fileId).length} items` : `${formatSize(f.size)} · ${timeAgo(f.createdAt)}`}</div>
                              </>
                            )}
                          </div>
                        </div>
                      );
                    }
                    // List view
                    return (
                      <div key={f.fileId}
                        data-vault-id={f.fileId}
                        {...(f.isFolder ? { "data-vault-folder-id": f.fileId } : {})}
                        className={`vault-list-row${selected ? " selected" : ""}${isDragging ? " dragging" : ""}${vaultDropTarget === f.fileId ? " drag-over" : ""}`}
                        style={{ cursor: "pointer" }}
                        onClick={e => { if (!vaultInteraction.current.moved) handleVaultItemClick(e, f.fileId, idx, filtered); }}
                        onDoubleClick={() => !f.isFolder && handleVaultPreview(f.fileId, f.name)}
                        onContextMenu={e => handleVaultContextMenu(e, f.fileId)}
                      >
                        <label className={`vault-list-select${selected || vaultSelectMode ? " vault-list-select-visible" : ""}`} onClick={e => { e.stopPropagation(); toggleVaultSelect(f.fileId); }}>
                          <input type="checkbox" checked={selected} onChange={() => {}} />
                        </label>
                        <div style={{ display: "flex", alignItems: "center", gap: 12, flex: 1, minWidth: 0 }}>
                          <div style={{ color: f.isFolder ? "var(--accent)" : "var(--text-dim)", flexShrink: 0 }}>{f.isFolder ? folderIcon : getFileIcon(f.name, f.mimeType)}</div>
                          <div style={{ flex: 1, minWidth: 0 }}>
                            {renamingFile === f.fileId ? (
                              <div style={{ display: "flex", gap: 6 }}>
                                <input className="input" value={renameValue} onChange={e => setRenameValue(e.target.value)} onKeyDown={e => e.key === "Enter" && handleVaultRename(f.fileId)} style={{ padding: "4px 8px", fontSize: 12 }} autoFocus />
                                <button className="btn btn-ghost" onClick={() => handleVaultRename(f.fileId)} style={{ padding: "4px 8px", fontSize: 10 }}>Save</button>
                                <button className="btn btn-ghost" onClick={() => setRenamingFile(null)} style={{ padding: "4px 8px", fontSize: 10 }}>{Icons.x}</button>
                              </div>
                            ) : (
                              <>
                                <div className="file-name" style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{f.name}</div>
                                <div style={{ fontSize: 11, color: "var(--text-dim)" }}>{f.isFolder ? `${storageFiles.filter(sf => sf.parentFolder === f.fileId).length} items` : `${formatSize(f.size)} · ${timeAgo(f.createdAt)}`}</div>
                              </>
                            )}
                          </div>
                        </div>
                        {renamingFile !== f.fileId && (
                          <div style={{ display: "flex", gap: 6 }}>
                            {f.isFolder ? (
                              <button className="btn btn-ghost" onClick={(e) => { e.stopPropagation(); navigateToFolder(f.fileId, f.name); }} style={{ padding: "6px 10px", fontSize: 10 }}>Open</button>
                            ) : (
                              <>
                                {isPreviewable(f.name) && (
                                  <button className="btn btn-ghost" onClick={(e) => { e.stopPropagation(); handleVaultPreview(f.fileId, f.name); }} style={{ padding: "6px 8px" }} title="Preview">
                                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" stroke="currentColor" strokeWidth="1.5"/><circle cx="12" cy="12" r="3" stroke="currentColor" strokeWidth="1.5"/></svg>
                                  </button>
                                )}
                                <button className="btn btn-ghost" onClick={(e) => { e.stopPropagation(); handleVaultDownload(f.fileId); }} style={{ padding: "6px 10px" }}>{Icons.download}</button>
                              </>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })}

                  {/* Marquee selection box */}
                  {marqueeRect && (
                    <div className="vault-marquee" style={{
                      left: Math.min(marqueeRect.x, marqueeRect.x + marqueeRect.w),
                      top: Math.min(marqueeRect.y, marqueeRect.y + marqueeRect.h),
                      width: Math.abs(marqueeRect.w),
                      height: Math.abs(marqueeRect.h),
                    }} />
                  )}
                </div>
              )}
              {/* end file grid/list */}

              {/* Context menu — rendered via portal to avoid clipping */}
              {vaultContextMenu && vaultSelected.size > 0 && createPortal((() => {
                const selArr = Array.from(vaultSelected);
                const allFolders = selArr.every(id => storageFiles.find(sf => sf.fileId === id)?.isFolder);
                const hasFiles = selArr.some(id => { const f = storageFiles.find(sf => sf.fileId === id); return f && !f.isFolder; });
                const singleFile = vaultSelected.size === 1 ? storageFiles.find(sf => sf.fileId === selArr[0]) : null;
                const hasMoveTargets = folders.filter(fo => !vaultSelected.has(fo.fileId)).length > 0 || !!currentFolder;
                const hasSendTargets = !allFolders && (friends.filter(fr => fr.status === "accepted").length > 0);
                const IcoPreview = <svg width="14" height="14" viewBox="0 0 24 24" fill="none" style={{ opacity: 0.7, flexShrink: 0 }}><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" stroke="currentColor" strokeWidth="1.5"/><circle cx="12" cy="12" r="3" stroke="currentColor" strokeWidth="1.5"/></svg>;
                const IcoRename = <svg width="14" height="14" viewBox="0 0 24 24" fill="none" style={{ opacity: 0.7, flexShrink: 0 }}><path d="M11 4H4a2 2 0 00-2 2v14a2 2 0 002 2h14a2 2 0 002-2v-7" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/><path d="M18.5 2.5a2.121 2.121 0 013 3L12 15l-4 1 1-4 9.5-9.5z" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/></svg>;
                const IcoDownload = <svg width="14" height="14" viewBox="0 0 24 24" fill="none" style={{ opacity: 0.7, flexShrink: 0 }}><path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4M7 10l5 5 5-5M12 15V3" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/></svg>;
                const IcoMove = <svg width="14" height="14" viewBox="0 0 24 24" fill="none" style={{ opacity: 0.7, flexShrink: 0 }}><path d="M3 7a2 2 0 012-2h4l2 2h8a2 2 0 012 2v8a2 2 0 01-2 2H5a2 2 0 01-2-2V7z" stroke="currentColor" strokeWidth="1.5"/></svg>;
                const IcoTrash = <svg width="14" height="14" viewBox="0 0 24 24" fill="none" style={{ opacity: 0.7, flexShrink: 0 }}><polyline points="3 6 5 6 21 6" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/><path d="M19 6l-1 14a2 2 0 01-2 2H8a2 2 0 01-2-2L5 6M10 11v6M14 11v6M9 6V4a1 1 0 011-1h4a1 1 0 011 1v2" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/></svg>;
                const IcoSend = <svg width="14" height="14" viewBox="0 0 24 24" fill="none" style={{ opacity: 0.7, flexShrink: 0 }}><line x1="22" y1="2" x2="11" y2="13" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/><polygon points="22 2 15 22 11 13 2 9 22 2" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/></svg>;
                const Divider = () => <div style={{ height: 1, background: "rgba(255,255,255,0.06)", margin: "4px 4px" }} />;
                const Item = ({ icon, label, onClick: oc, danger }: { icon: React.ReactNode; label: string; onClick: () => void; danger?: boolean }) => (
                  <button
                    style={{ display: "flex", alignItems: "center", gap: icon ? 10 : 0, width: "100%", height: 34, padding: icon ? "0 10px" : "0 10px 0 34px", background: "none", border: "none", borderRadius: 3, color: danger ? "#f87171" : "rgba(255,255,255,0.85)", fontSize: 13, fontFamily: "inherit", cursor: "pointer", textAlign: "left", transition: "background 80ms" }}
                    onMouseEnter={e => (e.currentTarget.style.background = danger ? "rgba(248,113,113,0.08)" : "rgba(255,255,255,0.06)")}
                    onMouseLeave={e => (e.currentTarget.style.background = "none")}
                    onMouseDown={e => (e.currentTarget.style.background = danger ? "rgba(248,113,113,0.12)" : "rgba(255,255,255,0.1)")}
                    onClick={oc}
                  >{icon}{label}</button>
                );
                const SubLabel = ({ children }: { children: string }) => (
                  <div style={{ fontSize: 10, fontWeight: 600, letterSpacing: "0.08em", color: "rgba(255,255,255,0.3)", textTransform: "uppercase", padding: "6px 10px 2px" }}>{children}</div>
                );
                return (
                  <div
                    className="vcm-portal"
                    style={{ position: "fixed", left: vaultContextMenu.x, top: Math.max(8, vaultContextMenu.y), zIndex: 999999, minWidth: 200, padding: 6, borderRadius: 10, background: "#0f0f11", border: "1px solid rgba(255,255,255,0.06)", boxShadow: "0 4px 16px rgba(0,0,0,0.4)", maxHeight: "calc(100vh - 24px)", overflowY: "auto" }}
                    onPointerDown={e => e.stopPropagation()}
                  >
                    {/* Group 1: file actions */}
                    {singleFile && !singleFile.isFolder && isPreviewable(singleFile.name) && (
                      <Item icon={IcoPreview} label="Preview" onClick={() => { handleVaultPreview(singleFile.fileId, singleFile.name); setVaultContextMenu(null); }} />
                    )}
                    {vaultSelected.size === 1 && (
                      <Item icon={IcoRename} label="Rename" onClick={() => { setRenamingFile(selArr[0]); setRenameValue((storageFiles.find(sf => sf.fileId === selArr[0])?.name || "").replace(/\.[^/.]+$/, "")); setVaultContextMenu(null); }} />
                    )}
                    {hasFiles && (
                      <Item icon={IcoDownload} label={vaultSelected.size > 1 ? `Download (${vaultSelected.size})` : "Download"} onClick={() => { handleVaultBulkDownload(); setVaultContextMenu(null); }} />
                    )}

                    {/* Group 2: move */}
                    {hasMoveTargets && (
                      <>
                        <Divider />
                        <SubLabel>Move to</SubLabel>
                        {currentFolder && <Item icon={IcoMove} label="Root" onClick={() => { handleVaultBulkMove(""); setVaultContextMenu(null); }} />}
                        {folders.filter(fo => !vaultSelected.has(fo.fileId)).map(fo => (
                          <Item key={fo.fileId} icon={IcoMove} label={fo.name} onClick={() => { handleVaultBulkMove(fo.fileId); setVaultContextMenu(null); }} />
                        ))}
                      </>
                    )}

                    {/* Group 3: send */}
                    {hasSendTargets && (
                      <>
                        <Divider />
                        {friends.filter(fr => fr.status === "accepted").length > 0 && (
                          <>
                            <SubLabel>Send to friend</SubLabel>
                            {friends.filter(fr => fr.status === "accepted").slice(0, 5).map(fr => (
                              <Item key={fr.friendId} icon={null} label={fr.username} onClick={() => { handleVaultBulkSendFriend(fr.friendId); setVaultContextMenu(null); }} />
                            ))}
                          </>
                        )}
                      </>
                    )}

                    {/* Delete */}
                    <Divider />
                    <Item icon={IcoTrash} label={vaultSelected.size > 1 ? `Delete (${vaultSelected.size})` : "Delete"} onClick={() => { handleVaultBulkDelete(); setVaultContextMenu(null); }} danger />
                  </div>
                );
              })(), document.body)}

              {/* Floating action bar */}
              {vaultSelected.size > 0 && (() => {
                const selArr = Array.from(vaultSelected);
                const allFolders = selArr.every(id => storageFiles.find(sf => sf.fileId === id)?.isFolder);
                const hasFiles = selArr.some(id => { const f = storageFiles.find(sf => sf.fileId === id); return f && !f.isFolder; });
                return (
                <div className="vault-fab">
                  <span className="vault-fab-count">{vaultSelected.size} selected</span>
                  <div className="vault-fab-actions">
                    {hasFiles && <button onClick={handleVaultBulkDownload} title="Download">{Icons.download}</button>}
                    <button onClick={() => {
                      const f = storageFiles.find(sf => sf.fileId === Array.from(vaultSelected)[0]);
                      if (vaultSelected.size === 1 && f) { setRenamingFile(f.fileId); setRenameValue(f.name.replace(/\.[^/.]+$/, "")); }
                    }} title="Rename" disabled={vaultSelected.size !== 1}>{Icons.rename}</button>
                    {/* Move dropdown */}
                    <div className="vault-fab-dropdown-wrap">
                      <button onClick={() => setVaultMenuOpen(vaultMenuOpen === "__move__" ? null : "__move__")} title="Move">
                        <svg width="16" height="16" viewBox="0 0 24 24" fill="none"><path d="M22 19a2 2 0 01-2 2H4a2 2 0 01-2-2V5a2 2 0 012-2h5l2 3h9a2 2 0 012 2v11z" stroke="currentColor" strokeWidth="1.5"/><path d="M12 11v6M9 14h6" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/></svg>
                      </button>
                      {vaultMenuOpen === "__move__" && (
                        <div className="vault-fab-dropdown">
                          {currentFolder && <button onClick={() => { handleVaultBulkMove(""); setVaultMenuOpen(null); }}>Root</button>}
                          {folders.filter(fo => !vaultSelected.has(fo.fileId)).map(fo => (
                            <button key={fo.fileId} onClick={() => { handleVaultBulkMove(fo.fileId); setVaultMenuOpen(null); }}>{fo.name}</button>
                          ))}
                          {folders.filter(fo => !vaultSelected.has(fo.fileId)).length === 0 && !currentFolder && <span style={{ padding: "6px 10px", fontSize: 11, color: "var(--text-dim)" }}>No folders</span>}
                        </div>
                      )}
                    </div>
                    {/* Send dropdown (only for files, not folders) */}
                    {hasFiles && <div className="vault-fab-dropdown-wrap">
                      <button onClick={() => setVaultMenuOpen(vaultMenuOpen === "__send__" ? null : "__send__")} title="Send">
                        {Icons.send}
                      </button>
                      {vaultMenuOpen === "__send__" && (
                        <div className="vault-fab-dropdown">
                          {friends.filter(fr => fr.status === "accepted").length > 0 && (
                            <>
                              <span className="vault-menu-sub-label">Connections</span>
                              {friends.filter(fr => fr.status === "accepted").slice(0, 5).map(fr => (
                                <button key={fr.friendId} onClick={() => { handleVaultBulkSendFriend(fr.friendId); setVaultMenuOpen(null); }}>{fr.username}</button>
                              ))}
                            </>
                          )}
                          {friends.filter(fr => fr.status === "accepted").length === 0 && <span style={{ padding: "6px 10px", fontSize: 11, color: "var(--text-dim)" }}>No connections</span>}
                        </div>
                      )}
                    </div>}
                    {/* Select mode 3-dot menu: create folder from selection (only if files selected) */}
                    {hasFiles && <div className="vault-fab-dropdown-wrap">
                      <button onClick={() => setVaultMenuOpen(vaultMenuOpen === "__bulk3dot__" ? null : "__bulk3dot__")} title="More">
                        <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><circle cx="12" cy="5" r="1.5"/><circle cx="12" cy="12" r="1.5"/><circle cx="12" cy="19" r="1.5"/></svg>
                      </button>
                      {vaultMenuOpen === "__bulk3dot__" && (
                        <div className="vault-fab-dropdown">
                          <button onClick={async () => {
                            const name = prompt("Folder name:");
                            if (!name?.trim()) return;
                            try {
                              const res = await api("/storage/folder", { method: "POST", body: JSON.stringify({ name: name.trim(), parentFolder: currentFolder }) });
                              const data = await res.json();
                              if (data.folderId) { await handleVaultBulkMove(data.folderId); }
                              loadStorage();
                            } catch {}
                            setVaultMenuOpen(null);
                          }}>
                            <svg width="14" height="14" viewBox="0 0 24 24" fill="none"><path d="M22 19a2 2 0 01-2 2H4a2 2 0 01-2-2V5a2 2 0 012-2h5l2 3h9a2 2 0 012 2v11z" stroke="currentColor" strokeWidth="1.5"/><path d="M12 11v6M9 14h6" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/></svg>
                            Create folder from selection
                          </button>
                        </div>
                      )}
                    </div>}
                    <button onClick={handleVaultBulkDelete} title="Delete" style={{ color: "var(--danger)" }}>{Icons.trash}</button>
                    <button onClick={() => { setVaultSelected(new Set()); setVaultSelectMode(false); }} title="Clear selection">{Icons.x}</button>
                  </div>
                </div>
                );
              })()}
            </div>

          {/* Portal dropdown for 3-dot card menu */}
          {vaultMenuOpen && vaultMenuOpen !== "__move__" && (() => {
            const mf = storageFiles.find(sf => sf.fileId === vaultMenuOpen);
            if (!mf) return null;
            const menuFolders = folders.filter(fo => fo.fileId !== mf.fileId);
            return (
              <div
                className="vault-portal-menu"
                style={{
                  position: "fixed",
                  right: `calc(100vw - ${vaultMenuPos.x}px)`,
                  ...(vaultMenuPos.flip
                    ? { bottom: `calc(100vh - ${vaultMenuPos.y}px)` }
                    : { top: vaultMenuPos.y + 4 }),
                  zIndex: 9999,
                }}
                onPointerDown={e => e.stopPropagation()}
                onClick={e => e.stopPropagation()}
              >
                {!mf.isFolder && <button onClick={() => { handleVaultDownload(mf.fileId); setVaultMenuOpen(null); }}>{Icons.download} Download</button>}
                {!mf.isFolder && isPreviewable(mf.name) && (
                  <button onClick={() => { handleVaultPreview(mf.fileId, mf.name); setVaultMenuOpen(null); }}>
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" stroke="currentColor" strokeWidth="1.5"/><circle cx="12" cy="12" r="3" stroke="currentColor" strokeWidth="1.5"/></svg>
                    Preview
                  </button>
                )}
                <button onClick={() => { setRenamingFile(mf.fileId); setRenameValue(mf.name.replace(/\.[^/.]+$/, "")); setVaultMenuOpen(null); }}>{Icons.rename} Rename</button>
                {menuFolders.length > 0 && (
                  <div className="vault-menu-sub">
                    <span className="vault-menu-sub-label">Move to folder</span>
                    {currentFolder && <button onClick={() => { handleMoveToFolder(mf.fileId, ""); setVaultMenuOpen(null); }}>Root</button>}
                    {menuFolders.map(fo => (
                      <button key={fo.fileId} onClick={() => { handleMoveToFolder(mf.fileId, fo.fileId); setVaultMenuOpen(null); }}>{fo.name}</button>
                    ))}
                  </div>
                )}
                <div className="vault-menu-divider" />
                <button onClick={() => { handleVaultDelete(mf.fileId); setVaultMenuOpen(null); }} className="danger">{Icons.trash} Delete</button>
              </div>
            );
          })()}
          </main>
      );
    }

    // ---- HISTORY ----
    if (view === "history") {
      return (
        <main className="main" style={{ flexDirection: "column", gap: 16, padding: "16px 0" }}>
            <div style={{ maxWidth: 480, width: "100%", margin: "0 auto" }}>
              <div className="section-header">TRANSFER HISTORY</div>
              {transfers.length === 0 ? (
                <div className="empty-state">No transfers yet.</div>
              ) : (
                transfers.map((t) => (
                  <div key={t.transferId} className="friend-row" style={{ marginBottom: 8 }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 12, flex: 1, minWidth: 0 }}>
                      <div className="file-icon">{Icons.file}</div>
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <div className="file-name" style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{t.fileName}</div>
                        <div style={{ fontSize: 11, color: "var(--text-dim)" }}>{formatSize(t.fileSize)} · {timeAgo(t.createdAt)}</div>
                      </div>
                    </div>
                  </div>
                ))
              )}
            </div>
          </main>
      );
    }

    // ---- FLOW ----
    // Flow view removed — P2P sends happen from the friends list now.

    // ---- SETTINGS ----
    // ---- PROFILE ----
    if (view === "profile") {
      return (
        <main className="main" style={{ flexDirection: "column", padding: "20px 0", overflowY: "auto" }}>
          <div className="profile-page">

            {/* Identity card */}
            <div className="profile-identity">
              <div className="profile-pic-large" style={{ position: "relative" }}>
                <div className="profile-pic-large-placeholder">
                  <BeamFace size={120} name={user.username.toLowerCase()} />
                </div>
              </div>
              <h2 className="profile-name">{user.username}</h2>
              <div className="profile-email">{user.email}</div>
              {profileMsg && <p style={{ fontSize: 11, color: "var(--text-dim)", marginTop: 6 }}>{profileMsg}</p>}
            </div>

            {/* Bio */}
            <div className="profile-section">
              <div className="profile-section-header">
                <span>BIO</span>
                {!editingBio && (
                  <button className="btn btn-ghost" onClick={() => setEditingBio(true)} style={{ padding: 4 }} title="Edit bio">
                    <svg width="13" height="13" viewBox="0 0 24 24" fill="none"><path d="M17 3a2.83 2.83 0 114 4L7.5 20.5 2 22l1.5-5.5L17 3z" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/></svg>
                  </button>
                )}
              </div>
              {editingBio ? (
                <>
                  <textarea
                    className="input"
                    placeholder="Tell others about yourself..."
                    value={profileBio}
                    onChange={e => setProfileBio(e.target.value.slice(0, 200))}
                    rows={3}
                    autoFocus
                    style={{ resize: "none", fontFamily: "inherit" }}
                  />
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginTop: 8 }}>
                    <span style={{ fontSize: 11, color: "var(--text-dim)" }}>{profileBio.length}/200</span>
                    <div style={{ display: "flex", gap: 8 }}>
                      <button className="btn btn-ghost" onClick={() => { setEditingBio(false); setProfileBio(user.bio || ""); }} style={{ padding: "6px 14px", fontSize: 11 }}>Cancel</button>
                      <button className="btn btn-primary" onClick={() => { handleUpdateBio(); setEditingBio(false); }} style={{ padding: "6px 14px", fontSize: 11 }}>Save</button>
                    </div>
                  </div>
                </>
              ) : (
                <div style={{ fontSize: 13, color: profileBio ? "var(--text)" : "var(--text-dim)", lineHeight: 1.6 }}>
                  {profileBio || "No bio yet. Click the pencil to add one."}
                </div>
              )}
            </div>

            {/* Account info */}
            <div className="profile-section">
              <div className="profile-section-header"><span>ACCOUNT</span></div>
              <div className="profile-info-rows">
                <div className="profile-info-row" style={{ flexDirection: editingUsername ? "column" : "row", alignItems: editingUsername ? "stretch" : "center", gap: editingUsername ? 8 : undefined }}>
                  <span>Username</span>
                  {editingUsername ? (
                    <div style={{ display: "flex", gap: 6, width: "100%" }}>
                      <input
                        className="input"
                        placeholder="new username"
                        value={newUsername}
                        onChange={e => setNewUsername(e.target.value.toLowerCase().replace(/[^a-z0-9_]/g, "").slice(0, 20))}
                        autoFocus
                        style={{ flex: 1, fontFamily: "inherit", fontSize: 12, padding: "6px 10px" }}
                        onKeyDown={e => { if (e.key === "Enter") handleChangeUsername(); if (e.key === "Escape") { setEditingUsername(false); setNewUsername(""); setProfileMsg(""); } }}
                      />
                      <button className="btn btn-ghost" onClick={() => { setEditingUsername(false); setNewUsername(""); setProfileMsg(""); }} style={{ padding: "6px 12px", fontSize: 11 }}>Cancel</button>
                      <button className="btn btn-primary" onClick={handleChangeUsername} style={{ padding: "6px 12px", fontSize: 11 }}>Save</button>
                    </div>
                  ) : (
                    <span style={{ display: "flex", alignItems: "center", gap: 10 }}>
                      <span>{user.username}</span>
                      <button
                        className="btn btn-ghost"
                        onClick={() => { setNewUsername(user.username); setEditingUsername(true); setProfileMsg(""); }}
                        title="Change username (once per 14 days)"
                        style={{ padding: "3px 10px", fontSize: 11, fontWeight: 500 }}
                      >
                        Change
                      </button>
                    </span>
                  )}
                </div>
                <div className="profile-info-row">
                  <span>Transfer Usage</span>
                  <span>{formatSize(user.usageBytes)}{user.usageLimitBytes > 0 ? ` / ${formatSize(user.usageLimitBytes)}` : " (Unlimited)"}</span>
                </div>
              </div>
            </div>

            {/* Security: TOTP 2FA. Off by default; once enabled, a
                 password sign-in needs an authenticator code in
                 addition. Email-OTP sign-in bypasses (email is
                 already factor 2). */}
            <div className="profile-section">
              <div className="profile-section-header"><span>SECURITY</span></div>
              <div className="profile-info-rows">
                <div className="profile-info-row" style={{ alignItems: "center" }}>
                  <span>Two-factor authentication</span>
                  <span style={{ display: "flex", alignItems: "center", gap: 10 }}>
                    <strong style={{ color: totpStatus?.enabled ? "var(--success)" : "var(--text-dim)" }}>
                      {totpStatus === null ? "…" : totpStatus.enabled ? "ON" : "OFF"}
                    </strong>
                    {totpStatus?.enabled ? (
                      <button className="btn btn-ghost" onClick={() => { setTotpDisableOpen(true); setTotpMsg(""); setTotpDisableCode(""); }} style={{ padding: "4px 10px", fontSize: 11 }}>Disable</button>
                    ) : (
                      <button className="btn btn-primary" onClick={handleStartTotpEnroll} style={{ padding: "4px 10px", fontSize: 11 }}>Enable</button>
                    )}
                  </span>
                </div>
                {totpStatus?.enabled && (
                  <div className="profile-info-row">
                    <span>Backup codes left</span>
                    <span>{totpStatus.backupCodesRemaining}</span>
                  </div>
                )}
                {totpMsg && <div className="profile-info-row" style={{ color: "var(--text-dim)", fontSize: 11 }}>{totpMsg}</div>}
              </div>
            </div>

          </div>

          {totpModalsJsx}
        </main>
      );
    }

    if (view === "settings") {
      const acceptedFriends = friends.filter(f => f.status === "accepted");
      const toggleQuickSend = (friendId: string) => {
        const updated = quickSendIds.includes(friendId)
          ? quickSendIds.filter(id => id !== friendId)
          : quickSendIds.length < 5 ? [...quickSendIds, friendId] : quickSendIds;
        setQuickSendIds(updated);
        localStorage.setItem("vorp_quick_send", JSON.stringify(updated));
        // Update Windows right-click menu with new friends list
        if (IS_TAURI) {
          const friendData = updated
            .map(id => acceptedFriends.find(f => f.friendId === id))
            .filter(Boolean)
            .map(f => ({ id: f!.friendId, name: f!.username }));
          (window as any).__TAURI_INTERNALS__?.invoke("update_quick_send", { friends: friendData })
            .catch((e: any) => console.error("Quick send registry update failed:", e));
        }
      };

      // ---- Preferences subview (animations + sounds) ----
      if (settingsSubview === "preferences") {
        return (
          <main className="main flat-view">
            <div className="flat-col">
              <button className="settings-back-btn" onClick={() => setSettingsSubview("")}>
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none"><path d="M19 12H5M12 19l-7-7 7-7" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/></svg>
                Settings
              </button>
              <div className="settings-section" style={{ marginTop: 16 }}>
                <div className="settings-section-title">ANIMATIONS &amp; SOUNDS</div>
                <div className="settings-section-desc">Turn off if motion or sound feels distracting.</div>
                <div className="flat-list" style={{ marginTop: 12 }}>
                  <div className="flat-list-item" style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: "12px 0" }}>
                    <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                      <span style={{ fontSize: 13 }}>Avatar reactions</span>
                      <span style={{ fontSize: 11, color: "var(--text-dim)" }}>Eyes, mouth and head follow your cursor on a contact's profile.</span>
                    </div>
                    <ToggleSwitch checked={prefAvatarReactions} onChange={setPrefAvatarReactions} aria-label="Avatar reactions" />
                  </div>
                  <div className="flat-list-item" style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: "12px 0" }}>
                    <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                      <span style={{ fontSize: 13 }}>Other animations</span>
                      <span style={{ fontSize: 11, color: "var(--text-dim)" }}>View transitions, hovers, and fades throughout the app.</span>
                    </div>
                    <ToggleSwitch checked={prefOtherAnimations} onChange={setPrefOtherAnimations} aria-label="Other animations" />
                  </div>
                  <div className="flat-list-item" style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: "12px 0" }}>
                    <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                      <span style={{ fontSize: 13 }}>Sounds</span>
                      <span style={{ fontSize: 11, color: "var(--text-dim)" }}>Play a chime on incoming files and notifications.</span>
                    </div>
                    <ToggleSwitch checked={prefSounds} onChange={setPrefSounds} aria-label="Sounds" />
                  </div>
                </div>
              </div>
            </div>
          </main>
        );
      }

      // ---- Blocklist subview ----
      if (settingsSubview === "blocklist") {
        return (
          <main className="main flat-view">
            <div className="flat-col">
              <button className="btn btn-ghost" style={{ alignSelf: "flex-start", marginBottom: 8, fontSize: 11 }} onClick={() => setSettingsSubview("")}>
                ← Settings
              </button>
              <div className="settings-section">
                <div className="settings-section-title">BLOCKED USERS</div>
                <div className="settings-section-desc">Blocked users cannot send you files or see you on Flow.</div>
                {blockedUsers.length === 0 ? (
                  <p style={{ fontSize: 12, color: "var(--text-muted)", marginTop: 12 }}>No blocked users.</p>
                ) : (
                  <div className="flat-list" style={{ marginTop: 12 }}>
                    {blockedUsers.map(u => (
                      <div key={u.userId} className="flat-list-item" style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
                        <span style={{ display: "flex", alignItems: "center", gap: 10, minWidth: 0 }}>
                          <Avatar name={u.username} size="sm" />
                          <span style={{ fontSize: 13, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{u.username}</span>
                        </span>
                        <button className="btn btn-ghost" style={{ fontSize: 11, padding: "3px 10px", color: "var(--accent)" }} onClick={() => handleUnblockUser(u.userId)}>Unblock</button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          </main>
        );
      }

      // ---- Quick Send picker subview ----
      if (settingsSubview === "quicksend") {
        return (
          <main className="main flat-view">
            <div className="flat-col">
              <button className="settings-back-btn" onClick={() => setSettingsSubview("")}>
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none"><path d="M19 12H5M12 19l-7-7 7-7" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/></svg>
                Settings
              </button>
              <div className="settings-section" style={{ marginTop: 16 }}>
                <div className="settings-section-title">QUICK SEND CONTACTS</div>
                <div className="settings-section-desc">Choose up to 5 contacts for your dashboard. Changes apply instantly.</div>
                {acceptedFriends.length === 0 ? (
                  <div className="flat-empty">No connections yet. Add people from the Connections tab.</div>
                ) : (
                  <div className="flat-list">
                    {acceptedFriends.map(f => {
                      const sel = quickSendIds.includes(f.friendId);
                      const atLimit = !sel && quickSendIds.length >= 5;
                      return (
                        <label key={f.friendId} className={`settings-toggle flat-row${atLimit ? " settings-toggle-disabled" : ""}`} style={{ cursor: atLimit ? "not-allowed" : "pointer" }}>
                          <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                            <Avatar url={f.profilePicUrl} name={f.username} size="sm" />
                            <span style={{ fontSize: 13, fontWeight: 600 }}>{f.username}</span>
                          </div>
                          <input type="checkbox" checked={sel} onChange={() => toggleQuickSend(f.friendId)} disabled={atLimit} />
                          <span className="toggle-slider" />
                        </label>
                      );
                    })}
                  </div>
                )}
                <div style={{ fontSize: 11, color: "var(--text-dim)", marginTop: 8 }}>{quickSendIds.length}/5 selected</div>
              </div>
            </div>
          </main>
        );
      }

      // ---- Main settings view ----
      const quickSendNames = quickSendIds
        .map(id => acceptedFriends.find(f => f.friendId === id))
        .filter(Boolean)
        .map(f => f!.username);

      return (
        <main className="main flat-view">
            <div className="flat-col">

              {/* TRANSFERS */}
              <div className="settings-section" style={{ order: 3 }}>
                <div className="settings-section-title">TRANSFERS</div>
                <div className="flat-list">
                  <div className="flat-row" style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
                    <span style={{ fontSize: 13 }}>Auto-save downloads to your VORP folder</span>
                    <ToggleSwitch
                      checked={autoSaveToVault}
                      onChange={(next) => {
                        setAutoSaveToVault(next);
                        localStorage.setItem("vorp_auto_save_vault", next ? "true" : "false");
                      }}
                      aria-label="Auto-save downloads to your VORP folder"
                    />
                  </div>
                </div>
              </div>

              {/* SOFTWARE */}
              <div className="settings-section" style={{ order: 7 }}>
                <div className="settings-section-title">SOFTWARE</div>
                <div className="flat-list">
                  <div className="flat-row" style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
                    <div style={{ minWidth: 0 }}>
                      <div style={{ fontSize: 13 }}>VORP {appVersion ? `v${appVersion}` : ""}</div>
                      <div style={{ fontSize: 11, color: "var(--text-dim)", marginTop: 2 }}>
                        {updateStatus === "idle" && "Click to check for updates"}
                        {updateStatus === "checking" && "Checking…"}
                        {updateStatus === "up-to-date" && "You're on the latest version"}
                        {updateStatus === "downloading" && `Downloading v${updateVersion}…`}
                        {updateStatus === "ready" && "Installed. Restarting…"}
                        {updateStatus === "error" && (updateError || "Update failed")}
                      </div>
                    </div>
                    <button
                      onClick={runUpdateCheck}
                      disabled={updateStatus === "checking" || updateStatus === "downloading" || updateStatus === "ready"}
                      style={{
                        padding: "8px 14px", fontSize: 12, fontWeight: 500,
                        background: "rgba(255,255,255,0.06)",
                        color: "#fff", border: "1px solid rgba(255,255,255,0.1)",
                        borderRadius: 8, cursor: updateStatus === "idle" || updateStatus === "up-to-date" || updateStatus === "error" ? "pointer" : "not-allowed",
                        opacity: updateStatus === "checking" || updateStatus === "downloading" ? 0.6 : 1,
                        whiteSpace: "nowrap",
                      }}
                    >
                      {updateStatus === "checking" ? "Checking…"
                        : updateStatus === "downloading" ? "Downloading…"
                        : updateStatus === "ready" ? "Restarting…"
                        : "Check for updates"}
                    </button>
                  </div>
                  <button
                    className="flat-row"
                    onClick={() => { setChangelogOpen(true); fetchChangelog(); }}
                    style={{ width: "100%", textAlign: "left", display: "flex", alignItems: "center", justifyContent: "space-between", cursor: "pointer", color: "var(--text)" }}
                  >
                    <span style={{ fontSize: 13 }}>What's new</span>
                    <span style={{ opacity: 0.4 }}>›</span>
                  </button>
                </div>
              </div>

              <div>
                <div className="settings-section-title">CONNECT YOUR CLAUDE</div>
                <div className="flat-list">
                  <div className="flat-row" style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
                    <div style={{ minWidth: 0 }}>
                      <div style={{ fontSize: 13 }}>VORP plugin for Claude</div>
                      <div style={{ fontSize: 11, color: "var(--text-dim)", marginTop: 2 }}>
                        {pluginMsg || "Give Claude the power to send files to your friends. Install, then paste the copied commands into Claude Code. Works with Claude Desktop, Cursor, and other AI apps too."}
                      </div>
                    </div>
                    <div style={{ display: "flex", gap: 8, flexShrink: 0 }}>
                      <button
                        onClick={async () => {
                          try {
                            const { invoke } = await import("@tauri-apps/api/core");
                            const p = await invoke<string>("bridge_install_plugin");
                            await invoke("write_clipboard", { text: `/plugin marketplace add ${p}\n/plugin install vorp@vorp` });
                            setPluginMsg("Installed, and the two connect commands are on your clipboard. Paste them into Claude Code, one at a time.");
                            track("bridge_plugin_installed");
                          } catch (e: any) {
                            setPluginMsg(`Install failed: ${e?.message || e}`);
                          }
                        }}
                        style={{
                          padding: "8px 14px", fontSize: 12, fontWeight: 600,
                          background: "var(--accent)",
                          color: "#000", border: "1px solid rgba(255,255,255,0.1)",
                          borderRadius: 8, cursor: "pointer", whiteSpace: "nowrap",
                        }}
                      >
                        Install plugin
                      </button>
                      <button
                        onClick={async () => {
                          try {
                            const { invoke } = await import("@tauri-apps/api/core");
                            const p = await invoke<string>("bridge_install_plugin");
                            await invoke("write_clipboard", { text: `/plugin marketplace add ${p}\n/plugin install vorp@vorp` });
                            setPluginMsg("Connect commands copied. Paste them into Claude Code, one at a time.");
                          } catch (e: any) {
                            setPluginMsg(`Copy failed: ${e?.message || e}`);
                          }
                        }}
                        style={{
                          padding: "8px 14px", fontSize: 12, fontWeight: 500,
                          background: "rgba(255,255,255,0.06)",
                          color: "#fff", border: "1px solid rgba(255,255,255,0.1)",
                          borderRadius: 8, cursor: "pointer", whiteSpace: "nowrap",
                        }}
                      >
                        Copy commands
                      </button>
                    </div>
                  </div>
                </div>
              </div>

              {/* QUICK SEND settings entry removed — the file-explorer
                 right-click menu now auto-tracks your top 5 most-recent
                 contacts. No manual selection needed. */}

              {/* ACTIVITY */}
              <div className="settings-section" style={{ order: 6 }}>
                <div className="settings-section-title">ACTIVITY</div>
                <div className="flat-list">
                  <button
                    className="flat-row settings-nav-row"
                    onClick={() => { setView("activity"); loadHistory(); }}
                    style={{ width: "100%", textAlign: "left", display: "flex", alignItems: "center", justifyContent: "space-between" }}
                  >
                    <div>
                      <div style={{ fontSize: 13 }}>Recent transfers</div>
                      <div style={{ fontSize: 11, color: "var(--text-dim)", marginTop: 2 }}>
                        Last 30 days · sent and received
                      </div>
                    </div>
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none"><path d="M9 18l6-6-6-6" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/></svg>
                  </button>
                </div>
              </div>

              {/* FEEDBACK */}
              <div className="settings-section" style={{ order: 11 }}>
                <div className="settings-section-title">SUPPORT</div>
                <div className="flat-list">
                  <button
                    className="flat-row settings-nav-row"
                    onClick={async () => {
                      const url = "https://projectvorp.com/feedback";
                      try {
                        if (IS_TAURI_EARLY) {
                          const { open } = await import("@tauri-apps/plugin-shell");
                          await open(url);
                        } else {
                          window.open(url, "_blank", "noopener");
                        }
                      } catch (err) {
                        console.error("[feedback] failed to open:", err);
                      }
                    }}
                    style={{ width: "100%", textAlign: "left", display: "flex", alignItems: "center", justifyContent: "space-between" }}
                  >
                    <div>
                      <div style={{ fontSize: 13 }}>Report a bug · Send feedback</div>
                      <div style={{ fontSize: 11, color: "var(--text-dim)", marginTop: 2 }}>
                        Opens projectvorp.com/feedback in your browser
                      </div>
                    </div>
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none"><path d="M7 17L17 7M17 7H8M17 7v9" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/></svg>
                  </button>
                </div>
              </div>

              {/* DEVELOPER — gated. Devs get transfer logs + tools; everyone
                 else sees a request-access link to the web form. */}
              <div className="settings-section" style={{ order: 12 }}>
                <div className="settings-section-title">DEVELOPER</div>
                {user.developer ? (
                  <div className="flat-list">
                    <div className="flat-row" style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
                      <span style={{ fontSize: 13 }}>Developer mode</span>
                      <span style={{ fontSize: 12, color: "#34d399", fontWeight: 600 }}>ON</span>
                    </div>
                    {IS_TAURI && (
                      <button
                        className="flat-row settings-nav-row"
                        onClick={() => setTransferLogOpen(true)}
                        style={{ width: "100%", textAlign: "left", display: "flex", alignItems: "center", justifyContent: "space-between" }}
                      >
                        <div>
                          <div style={{ fontSize: 13 }}>Transfer log</div>
                          <div style={{ fontSize: 11, color: "var(--text-dim)", marginTop: 2 }}>
                            See what happened to each send and receive, and copy it if something failed
                          </div>
                        </div>
                        <svg width="16" height="16" viewBox="0 0 24 24" fill="none"><path d="M9 18l6-6-6-6" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/></svg>
                      </button>
                    )}
                    <button
                      className="flat-row settings-nav-row"
                      onClick={() => setPredictorMetricsOpen(true)}
                      style={{ width: "100%", textAlign: "left", display: "flex", alignItems: "center", justifyContent: "space-between" }}
                    >
                      <div>
                        <div style={{ fontSize: 13 }}>Predictor metrics</div>
                        <div style={{ fontSize: 11, color: "var(--text-dim)", marginTop: 2 }}>
                          Does eager pre-staging actually help? Armed-vs-held latency, waste, and recipient accuracy
                        </div>
                      </div>
                      <svg width="16" height="16" viewBox="0 0 24 24" fill="none"><path d="M9 18l6-6-6-6" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/></svg>
                    </button>
                  </div>
                ) : (
                  <div className="flat-list">
                    <button
                      className="flat-row settings-nav-row"
                      onClick={async () => {
                        const url = "https://projectvorp.com/api/auth/dev-apply";
                        try {
                          if (IS_TAURI_EARLY) { const { open } = await import("@tauri-apps/plugin-shell"); await open(url); }
                          else window.open(url, "_blank", "noopener");
                        } catch (err) { console.error("[dev-apply] open failed:", err); }
                      }}
                      style={{ width: "100%", textAlign: "left", display: "flex", alignItems: "center", justifyContent: "space-between" }}
                    >
                      <div>
                        <div style={{ fontSize: 13 }}>Request developer access</div>
                        <div style={{ fontSize: 11, color: "var(--text-dim)", marginTop: 2 }}>
                          Unlocks transfer logs and advanced tools, for approved accounts
                        </div>
                      </div>
                      <svg width="16" height="16" viewBox="0 0 24 24" fill="none"><path d="M7 17L17 7M17 7H8M17 7v9" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/></svg>
                    </button>
                  </div>
                )}
              </div>

              {/* DESKTOP APP */}
              {IS_TAURI && (
                <div className="settings-section" style={{ order: 4 }}>
                  <div className="settings-section-title">DESKTOP APP</div>
                  <div className="flat-list">
                    {/* Open VORP folder — moved here from the
                       removed top-right icon row. */}
                    <button
                      className="flat-row settings-nav-row"
                      onClick={async () => {
                        try {
                          const { invoke } = await import("@tauri-apps/api/core");
                          await invoke("open_vorp_folder");
                        } catch (err: any) {
                          // v0.8.6: surface the failure to the user
                          // instead of silently logging. User reported
                          // "folder icon doesn't open anything" with
                          // no visible feedback — at minimum a toast.
                          console.error("[open_vorp_folder]", err);
                          showToast(`Couldn't open VORP folder: ${err?.message || String(err)}`);
                        }
                      }}
                      style={{ width: "100%", textAlign: "left", display: "flex", alignItems: "center", justifyContent: "space-between" }}
                    >
                      <div>
                        <div style={{ fontSize: 13 }}>Open VORP folder</div>
                        <div style={{ fontSize: 11, color: "var(--text-dim)", marginTop: 2 }}>
                          Show your VORP folder in File Explorer
                        </div>
                      </div>
                      <svg width="16" height="16" viewBox="0 0 24 24" fill="none"><path d="M9 18l6-6-6-6" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/></svg>
                    </button>
                  </div>
                </div>
              )}

              {/* RECEIVE FOLDER — moved out of the Animations & sounds
                 subview (it never belonged there) into its own top-level
                 section next to the other folder/desktop settings. */}
              {IS_TAURI_EARLY && (
                <div className="settings-section" style={{ order: 3 }}>
                  <div className="settings-section-title">RECEIVE FOLDER</div>
                  <div className="settings-section-desc">
                    Where received files land on disk. Defaults to a folder named VORP in your home directory. Pick somewhere else (e.g. your Downloads folder) to skip having a dedicated VORP folder.
                  </div>
                  <div style={{ marginTop: 12, display: "flex", flexDirection: "column", gap: 8 }}>
                    <div style={{
                      fontSize: 12,
                      padding: "8px 10px",
                      background: "rgba(255,255,255,0.04)",
                      border: "1px solid rgba(255,255,255,0.08)",
                      borderRadius: 6,
                      color: "var(--text)",
                      wordBreak: "break-all",
                    }}>
                      {receiveFolderPath || "Loading…"}
                    </div>
                    <div style={{ display: "flex", gap: 8 }}>
                      <button
                        className="btn btn-ghost"
                        style={{ fontSize: 12 }}
                        onClick={async () => {
                          try {
                            const [{ open }, { invoke }] = await Promise.all([
                              import("@tauri-apps/plugin-dialog"),
                              import("@tauri-apps/api/core"),
                            ]);
                            const picked = await open({ directory: true, multiple: false, defaultPath: receiveFolderPath });
                            if (!picked || typeof picked !== "string") return;
                            const effective = await invoke<string>("set_receive_folder", { path: picked });
                            setReceiveFolderPath(effective);
                            setReceiveFolderMsg(`Saved. New files will land in ${effective}.`);
                            setTimeout(() => setReceiveFolderMsg(""), 4000);
                          } catch (e: any) {
                            setReceiveFolderMsg(`Failed: ${e?.message || String(e)}`);
                            setTimeout(() => setReceiveFolderMsg(""), 4000);
                          }
                        }}
                      >
                        Change folder…
                      </button>
                      <button
                        className="btn btn-ghost"
                        style={{ fontSize: 12 }}
                        onClick={async () => {
                          try {
                            const { invoke } = await import("@tauri-apps/api/core");
                            const effective = await invoke<string>("set_receive_folder", { path: "" });
                            setReceiveFolderPath(effective);
                            setReceiveFolderMsg(`Reset to default.`);
                            setTimeout(() => setReceiveFolderMsg(""), 4000);
                          } catch (e: any) {
                            setReceiveFolderMsg(`Failed: ${e?.message || String(e)}`);
                            setTimeout(() => setReceiveFolderMsg(""), 4000);
                          }
                        }}
                      >
                        Reset to default
                      </button>
                    </div>
                    {receiveFolderMsg && (
                      <div style={{ fontSize: 11, color: "var(--text-dim)" }}>{receiveFolderMsg}</div>
                    )}
                  </div>
                </div>
              )}

              {/* SECURITY (password change) — sits right next to
                  ACCOUNT because users think of them as the same
                  thing (account credentials). 2FA enable lives in
                  ACCOUNT; this is just the password rotation form. */}
              <div className="settings-section" style={{ order: 2 }}>
                <div className="settings-section-title">SECURITY</div>
                <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                  <input className="input" type="password" placeholder="Current password" value={currentPw} onChange={(e) => setCurrentPw(e.target.value)} />
                  <input className="input" type="password" placeholder="New password" value={newPw} onChange={(e) => setNewPw(e.target.value)} />
                  <button className="btn btn-primary" onClick={handleChangePassword} disabled={!currentPw || !newPw}>CHANGE PASSWORD</button>
                </div>
              </div>

              {settingsMsg && <p style={{ fontSize: 12, color: "var(--text-muted)", textAlign: "center", marginTop: 8, order: 12 }}>{settingsMsg}</p>}

              {/* ACCOUNT — the page lives here because Settings is
                  where users actually look for username + 2FA. The
                  same controls render on the Profile page; both
                  surface the same handlers + modals.
                  order:1 puts this above TRANSFERS — Account is the
                  highest-frequency place users look for username +
                  email + 2FA, so it gets top spot. */}
              <div className="settings-section" style={{ order: 1 }}>
                <div className="settings-section-title">ACCOUNT</div>
                <div className="profile-info-rows">
                  <div className="profile-info-row" style={{ flexDirection: editingUsername ? "column" : "row", alignItems: editingUsername ? "stretch" : "center", gap: editingUsername ? 8 : undefined }}>
                    <span>Username</span>
                    {editingUsername ? (
                      <div style={{ display: "flex", gap: 6, width: "100%" }}>
                        <input
                          className="input"
                          placeholder="new username"
                          value={newUsername}
                          onChange={e => setNewUsername(e.target.value.toLowerCase().replace(/[^a-z0-9_]/g, "").slice(0, 20))}
                          autoFocus
                          style={{ flex: 1, fontFamily: "inherit", fontSize: 12, padding: "6px 10px" }}
                          onKeyDown={e => { if (e.key === "Enter") handleChangeUsername(); if (e.key === "Escape") { setEditingUsername(false); setNewUsername(""); setProfileMsg(""); } }}
                        />
                        <button className="btn btn-ghost" onClick={() => { setEditingUsername(false); setNewUsername(""); setProfileMsg(""); }} style={{ padding: "6px 12px", fontSize: 11 }}>Cancel</button>
                        <button className="btn btn-primary" onClick={handleChangeUsername} style={{ padding: "6px 12px", fontSize: 11 }}>Save</button>
                      </div>
                    ) : (
                      <span style={{ display: "flex", alignItems: "center", gap: 10 }}>
                        <span>{user.username}</span>
                        <button
                          className="btn btn-ghost"
                          onClick={() => { setNewUsername(user.username); setEditingUsername(true); setProfileMsg(""); }}
                          title="Change username (once per 14 days)"
                          style={{ padding: "3px 10px", fontSize: 11, fontWeight: 500 }}
                        >
                          Change
                        </button>
                      </span>
                    )}
                  </div>
                  <div className="profile-info-row"><span>Email</span><span>{user.email}</span></div>
                  <div className="profile-info-row" style={{ alignItems: "center" }}>
                    <span>Two-factor authentication</span>
                    <span style={{ display: "flex", alignItems: "center", gap: 10 }}>
                      <strong style={{ color: totpStatus?.enabled ? "var(--success)" : "var(--text-dim)" }}>
                        {totpStatus === null ? "…" : totpStatus.enabled ? "ON" : "OFF"}
                      </strong>
                      {totpStatus?.enabled ? (
                        <button className="btn btn-ghost" onClick={() => { setTotpDisableOpen(true); setTotpMsg(""); setTotpDisableCode(""); }} style={{ padding: "4px 10px", fontSize: 11 }}>Disable</button>
                      ) : (
                        <button className="btn btn-primary" onClick={handleStartTotpEnroll} style={{ padding: "4px 10px", fontSize: 11 }}>Enable</button>
                      )}
                    </span>
                  </div>
                  {totpStatus?.enabled && (
                    <div className="profile-info-row"><span>Backup codes left</span><span>{totpStatus.backupCodesRemaining}</span></div>
                  )}
                  {profileMsg && <div className="profile-info-row" style={{ color: "var(--text-dim)", fontSize: 11 }}>{profileMsg}</div>}
                  {totpMsg && <div className="profile-info-row" style={{ color: "var(--text-dim)", fontSize: 11 }}>{totpMsg}</div>}
                </div>
              </div>

              <div className="settings-section" style={{ order: 5 }}>
                <div className="settings-section-title">PREFERENCES</div>
                <div className="flat-list">
                  <button className="flat-list-item btn-ghost" style={{ display: "flex", justifyContent: "space-between", alignItems: "center", width: "100%", background: "none", border: "none", cursor: "pointer", padding: "10px 0", color: "var(--text)" }} onClick={() => setSettingsSubview("preferences")}>
                    <span style={{ fontSize: 13 }}>Animations &amp; sounds</span>
                    <span style={{ opacity: 0.4 }}>›</span>
                  </button>
                </div>
              </div>

              <div className="settings-section" style={{ order: 8 }}>
                <div className="settings-section-title">PRIVACY</div>
                <div className="flat-list">
                  <button className="flat-list-item btn-ghost" style={{ display: "flex", justifyContent: "space-between", alignItems: "center", width: "100%", background: "none", border: "none", cursor: "pointer", padding: "10px 0", color: "var(--text)" }} onClick={() => setSettingsSubview("blocklist")}>
                    <span style={{ fontSize: 13 }}>Blocked Users {blockedUsers.length > 0 && <span style={{ opacity: 0.5, fontSize: 11 }}>({blockedUsers.length})</span>}</span>
                    <span style={{ opacity: 0.4 }}>›</span>
                  </button>
                </div>
              </div>

              <button className="btn btn-ghost" onClick={handleLogout} style={{ width: "100%", color: "#ef4444", marginTop: 8, order: 13 }}>LOGOUT</button>
            </div>
            {totpModalsJsx}
          </main>
      );
    }

    // ---- HOME DASHBOARD ----
    return (
      <>
        <main className="main dash-main" style={{ maxWidth: "none", padding: "4px 0" }}>
          {/* ---- Two column layout ---- */}
          <div className="dash-2col">
            {/* Welcome card — shown until user has at least 1 friend or 1 file */}
            {firstRunStep >= 0 && friends.filter(f => f.status === "accepted").length === 0 && storageFiles.length === 0 && (
              <div style={{ gridColumn: "1 / -1", background: "var(--surface-04)", border: "1px solid var(--glass-border)", borderRadius: 16, padding: "28px 32px", marginBottom: 8, position: "relative" }}>
                <button onClick={() => { setFirstRunStep(-1); localStorage.setItem("vorp_first_run_done", "1"); }} style={{ position: "absolute", top: 12, right: 16, background: "none", border: "none", color: "var(--text-dim)", cursor: "pointer", fontSize: 16 }}>✕</button>
                <div style={{ fontSize: 18, fontWeight: 700, color: "var(--text)", marginBottom: 8 }}>Welcome to VORP</div>
                <div style={{ fontSize: 13, color: "var(--text-muted)", lineHeight: 1.7, marginBottom: 20, maxWidth: 480 }}>
                  VORP lets you send files directly to people — no upload, no waiting. Here's how to get started:
                </div>
                <div style={{ display: "flex", gap: 12, flexWrap: "wrap" }}>
                  <button className="btn btn-primary" onClick={() => setView("friends")} style={{ padding: "10px 20px", fontSize: 12, display: "flex", alignItems: "center", gap: 8 }}>
                    {Icons.friends} Add a friend
                  </button>
                  <button className="btn btn-ghost" onClick={() => setView("send")} style={{ padding: "10px 20px", fontSize: 12, display: "flex", alignItems: "center", gap: 8 }}>
                    {Icons.send} Send a file
                  </button>
                  <button className="btn btn-ghost" onClick={handleVaultUpload} style={{ padding: "10px 20px", fontSize: 12, display: "flex", alignItems: "center", gap: 8 }}>
                    {Icons.vault} Upload to your VORP folder
                  </button>
                </div>
              </div>
            )}

            {/* LEFT COLUMN */}
            <div className="dash-col-left">
              {/* Quick Actions */}
              <div className="dash-section" style={{ background: "none", border: "none", padding: 0 }}>
                <div className="dash-panel-header"><span>Quick actions</span></div>
                <div className="dash-action-grid">
                  <button className="dash-action-card dash-action-primary" onClick={() => setView("send")}>
                    {Icons.send}
                    <span>Send</span>
                  </button>
                  <button className="dash-action-card" onClick={() => { setView("activity"); loadHistory(); }}>
                    <svg width="18" height="18" viewBox="0 0 24 24" fill="none"><path d="M3 12h4l2.5 7 5-14 2.5 7H21" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"/></svg>
                    <span>Activity</span>
                  </button>
                  <button className="dash-action-card" onClick={handleVaultUpload}>
                    <svg width="18" height="18" viewBox="0 0 24 24" fill="none"><path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/><path d="M17 8l-5-5-5 5M12 3v12" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/></svg>
                    <span>Upload</span>
                  </button>
                  <button className="dash-action-card" onClick={() => setView("friends")}>
                    <svg width="18" height="18" viewBox="0 0 24 24" fill="none"><path d="M22 2L11 13" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/><path d="M22 2L15 22l-4-9-9-4 20-7z" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/></svg>
                    <span>Send to Friend</span>
                  </button>
                </div>
              </div>

              {/* Inbox */}
              <div className="dash-section">
                <div className="dash-panel-header">
                  <span>Incoming {queueItems.length > 0 && <span className="dash-badge">{queueItems.length}</span>}</span>
                  {queueItems.length > 0 && <button className="dash-link-btn" onClick={() => setView("inbox")}>View all</button>}
                </div>
                {queueItems.length === 0 ? (
                  <div className="dash-empty">Nothing waiting. Files friends send you will show up here.</div>
                ) : (
                  queueItems.slice(0, 3).map(item => (
                    <div key={item.queueId} className="dash-activity-row">
                      <div className="dash-activity-icon">{Icons.receive}</div>
                      <div className="dash-activity-info">
                        <div className="dash-activity-name">{item.fileName}</div>
                        <div className="dash-activity-meta">from {item.senderUsername} · {formatSize(item.fileSize)}</div>
                      </div>
                      <div className="dash-activity-time">{timeAgo(item.createdAt)}</div>
                    </div>
                  ))
                )}
              </div>

              {/* Quick Send */}
              {(() => {
                const accepted = friends.filter(f => f.status === "accepted");
                const phoneBtn = (
                  <button className="dash-contact" onClick={() => showToast("Send to Phone (coming soon)")} title="Send to Phone (coming soon)">
                    <div className="avatar avatar-md dash-contact-avatar" style={{ background: "var(--accent)", color: "#fff", display: "flex", alignItems: "center", justifyContent: "center" }}>{Icons.phone}</div>
                    <div className="dash-contact-name">Phone</div>
                  </button>
                );
                if (accepted.length === 0) return (
                  <div className="dash-quicksend">
                    <div className="dash-quicksend-label">QUICK SEND</div>
                    <div className="dash-quicksend-row">
                      {phoneBtn}
                      <button className="dash-contact dash-contact-more" onClick={() => setView("connections")}>
                        <div className="avatar avatar-md dash-contact-avatar">+</div>
                        <div className="dash-contact-name">add</div>
                      </button>
                    </div>
                  </div>
                );
                // Use user-selected Quick Send contacts if configured, otherwise first 5
                const shown = quickSendIds.length > 0
                  ? quickSendIds.map(id => accepted.find(f => f.friendId === id)).filter(Boolean).slice(0, 5) as typeof accepted
                  : accepted.slice(0, 5);
                if (shown.length === 0) return null;
                const extra = accepted.length - shown.length;
                return (
                  <div className={`dash-quicksend${quickSendPulse ? " onboard-pulse" : ""}`}>
                    <div className="dash-quicksend-label">QUICK SEND</div>
                    <div className="dash-quicksend-row">
                      {phoneBtn}
                      {shown.map(f => (
                        <button key={f.friendId} className="dash-contact" onClick={() => handleSendToFriend(f.friendId)}>
                          <Avatar url={f.profilePicUrl} name={f.username} size="md" className="dash-contact-avatar" />
                          <div className="dash-contact-name">{f.username}</div>
                        </button>
                      ))}
                      {extra > 0 && (
                        <button className="dash-contact dash-contact-more" onClick={() => setView("connections")}>
                          <div className="avatar avatar-md dash-contact-avatar">+{extra}</div>
                          <div className="dash-contact-name">more</div>
                        </button>
                      )}
                    </div>
                  </div>
                );
              })()}
            </div>

            {/* RIGHT COLUMN */}
            <div className="dash-col-right">
              {/* Recent Files */}
              <div className="dash-section">
                <div className="dash-panel-header">
                  <span>RECENT FILES</span>
                  {storageFiles.length > 0 && <button className="dash-link-btn" onClick={() => setView("vault")}>View all</button>}
                </div>
                {storageFiles.filter(f => !f.isFolder).length === 0 ? (
                  <div className="dash-empty">No files yet. <button className="dash-link-btn" onClick={handleVaultUpload} style={{ display: "inline" }}>Upload your first file</button></div>
                ) : (
                  <div className="dash-recent-files">
                    {storageFiles.filter(f => !f.isFolder).sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()).slice(0, 5).map(f => (
                      <div key={f.fileId} className="dash-recent-file" onClick={() => { setView("vault"); }}>
                        <div className="dash-recent-file-icon">{getFileIcon(f.name, f.mimeType)}</div>
                        <div className="dash-recent-file-info">
                          <div className="dash-recent-file-name">{f.name}</div>
                          <div className="dash-recent-file-meta">{formatSize(f.size)} · {timeAgo(f.createdAt)}</div>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* Activity Feed */}
              <div className="dash-section">
                <div className="dash-panel-header">
                  <span>ACTIVITY</span>
                  {transfers.length > 0 && <button className="dash-link-btn" onClick={() => setView("history")}>View all</button>}
                </div>
                {transfers.length === 0 ? (
                  <div className="dash-empty">No activity yet. <button className="dash-link-btn" onClick={() => setView("send")} style={{ display: "inline" }}>Send your first file</button></div>
                ) : (
                  transfers.slice(0, 4).map(t => (
                    <div key={t.transferId} className="dash-activity-row">
                      <div className="dash-activity-icon">{Icons.send}</div>
                      <div className="dash-activity-info">
                        <div className="dash-activity-name">{t.fileName}</div>
                        <div className="dash-activity-meta">{formatSize(t.fileSize)}</div>
                      </div>
                      <div className="dash-activity-time">{timeAgo(t.createdAt)}</div>
                    </div>
                  ))
                )}
              </div>

              {/* Alerts */}
              {(() => {
                const pendingFriends = friends.filter(f => f.status === "pending");
                if (pendingFriends.length === 0) return null;
                return (
                  <div className="dash-section">
                    <div className="dash-panel-header"><span>ALERTS</span></div>
                    {pendingFriends.length > 0 && (
                      <div className="dash-alert dash-alert-info" style={{ cursor: "pointer" }} onClick={() => setView("friends")}>
                        {Icons.friends}
                        <span>{pendingFriends.length} pending request{pendingFriends.length > 1 ? "s" : ""}</span>
                      </div>
                    )}
                  </div>
                );
              })()}
            </div>
          </div>
        </main>
      </>
    );

    }; // end renderViewContent

    // ---- MAIN AUTHENTICATED LAYOUT ----
    // Minimal contacts-first. All views render in the right panel; left sidebar
    // (contacts + search + gear) always visible.
    const acceptedFriends = friends.filter(f => f.status === "accepted");
    // Recency map: latest "sent to / received from" timestamp per friend
    // (matched by username since transfers don't carry friendId).
    const lastTransferAtByUsername: Record<string, number> = {};
    for (const t of transfers) {
      const { other } = transferParty(t, user?.userId);
      if (!other || other === "someone") continue;
      const ts = new Date(t.createdAt).getTime();
      if (!Number.isFinite(ts)) continue;
      if (ts > (lastTransferAtByUsername[other] || 0)) lastTransferAtByUsername[other] = ts;
    }
    // Most-recent contact at the top, then by username for the rest.
    const recentSortedFriends = [...acceptedFriends].sort((a, b) => {
      const ta = lastTransferAtByUsername[a.username] || 0;
      const tb = lastTransferAtByUsername[b.username] || 0;
      if (tb !== ta) return tb - ta;
      return a.username.localeCompare(b.username);
    });
    const baseContacts = recentSortedFriends;
    const filteredContacts = searchQuery
      ? baseContacts.filter(f => f.username.toLowerCase().includes(searchQuery.toLowerCase()))
      : baseContacts;

    return (
      <div className={`app-root${IS_TAURI ? " is-tauri" : ""}`}>
        {IS_TAURI && (
          <div className="tauri-titlebar" data-tauri-drag-region>
            <div className="tauri-titlebar-controls">
              <button
                className="tauri-titlebar-btn"
                aria-label="Minimize"
                onClick={() => tauriWindowPromise?.then(m => m.getCurrentWindow().minimize())}
              >
                <svg width="10" height="10" viewBox="0 0 10 10"><rect x="0" y="4.5" width="10" height="1" fill="currentColor"/></svg>
              </button>
              <button
                className="tauri-titlebar-btn"
                aria-label="Maximize"
                onClick={() => tauriWindowPromise?.then(m => m.getCurrentWindow().toggleMaximize())}
              >
                <svg width="10" height="10" viewBox="0 0 10 10"><rect x="0.5" y="0.5" width="9" height="9" stroke="currentColor" strokeWidth="1" fill="none"/></svg>
              </button>
              <button
                className="tauri-titlebar-btn tauri-close"
                aria-label="Close"
                onClick={() => tauriWindowPromise?.then(m => m.getCurrentWindow().close())}
              >
                <svg width="10" height="10" viewBox="0 0 10 10"><path d="M1 1l8 8M9 1l-8 8" stroke="currentColor" strokeWidth="1" fill="none"/></svg>
              </button>
            </div>
          </div>
        )}
        {fileInputs}

        {(
          /* Home — contacts list + main panel */
          <div className="vorp-window">
            {/* ─── Left: Sidebar ─── */}
            <aside className="vorp-sidebar">
              <div className="vorp-header">
                <button
                  type="button"
                  className="vorp-logo-btn"
                  onClick={() => { setView("home"); setSelectedContact(null); setPhoneSelected(false); }}
                  title={`Home${appVersion ? ` · v${appVersion}` : ""}`}
                >
                  <img src="/logo-mark.png" alt="VORP" className="vorp-logo-img" />
                </button>
                <div className="vorp-header-actions">
                  <button
                    className="vorp-icon-btn"
                    onClick={() => openTermStart()}
                    title="Shared terminal"
                  >
                    {/* terminal prompt: same 20px frame, 24 viewBox, 1.5 stroke as siblings */}
                    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" style={{ pointerEvents: "none" }}>
                      <rect x="3" y="4" width="18" height="16" rx="2" stroke="currentColor" strokeWidth="1.5"/>
                      <path d="M7 9l3 3-3 3M12.5 15H17" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>
                    </svg>
                  </button>
                  <button
                    className="vorp-icon-btn"
                    onClick={async () => {
                      try {
                        const { invoke } = await import("@tauri-apps/api/core");
                        await invoke("open_vorp_folder");
                      } catch (err: any) {
                        console.error("[open_vorp_folder]", err);
                        showToast(`Couldn't open VORP folder: ${err?.message || String(err)}`);
                      }
                    }}
                    title={queueItems.length > 0 ? `Open VORP folder (${queueItems.length} pending)` : "Open VORP folder"}
                    style={{ position: "relative" }}
                  >
                    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" style={{ pointerEvents: "none" }}>
                      <path d="M22 19a2 2 0 01-2 2H4a2 2 0 01-2-2V5a2 2 0 012-2h5l2 3h9a2 2 0 012 2z" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round"/>
                    </svg>
                    {queueItems.length > 0 && (
                      <span style={{
                        position: "absolute", top: 4, right: 4,
                        minWidth: 12, height: 12, borderRadius: 6,
                        background: "var(--v-danger)",
                        color: "#fff", fontSize: 9, fontWeight: 700,
                        display: "flex", alignItems: "center", justifyContent: "center",
                        padding: "0 3px", lineHeight: 1,
                        boxShadow: "0 0 0 2px #1a1a1a",
                        pointerEvents: "none",
                      }}>{queueItems.length > 9 ? "9+" : queueItems.length}</span>
                    )}
                  </button>
                  <button
                    className={`vorp-icon-btn${view === "activity" ? " is-active" : ""}`}
                    onClick={() => { setView("activity"); loadHistory(); }}
                    title="Activity"
                  >
                    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" style={{ pointerEvents: "none" }}>
                      <path d="M3 12h4l2.5 7 5-14 2.5 7H21" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"/>
                    </svg>
                  </button>
                  {(() => {
                    const incomingCount = friends.filter(f => f.status === "incoming").length;
                    return (
                      <button
                        className={`vorp-icon-btn${view === "connections" ? " is-active" : ""}`}
                        onClick={() => setView(view === "connections" ? "home" : "connections")}
                        title="Connections"
                        style={{ position: "relative" }}
                      >
                        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" style={{ pointerEvents: "none" }}>
                          <circle cx="12" cy="9" r="3.2" stroke="currentColor" strokeWidth="1.6"/>
                          <path d="M5.5 20a6.5 6.5 0 0113 0" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round"/>
                        </svg>
                        {incomingCount > 0 && (
                          <span style={{
                            position: "absolute", top: 4, right: 4,
                            minWidth: 12, height: 12, borderRadius: 6,
                            background: "var(--v-danger)",
                            color: "#fff", fontSize: 9, fontWeight: 700,
                            display: "flex", alignItems: "center", justifyContent: "center",
                            padding: "0 3px", lineHeight: 1,
                            boxShadow: "0 0 0 2px #000",
                            pointerEvents: "none",
                          }}>{incomingCount > 9 ? "9+" : incomingCount}</span>
                        )}
                      </button>
                    );
                  })()}
                  <button
                    className={`vorp-icon-btn${view === "settings" || view === "activity" || view === "history" || view === "profile" ? " is-active" : ""}`}
                    onClick={() => setView("settings")}
                    title="Account"
                  >
                    <span style={{ pointerEvents: "none", display: "flex" }}>{Icons.settings}</span>
                  </button>
                </div>
              </div>

              {/* Search */}
              <div className={`vorp-search${searchQuery ? " has-clear" : ""}`}>
                <span className="vorp-search-icon">
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none">
                    <circle cx="11" cy="11" r="7" stroke="currentColor" strokeWidth="1.5"/>
                    <path d="M20 20l-3.5-3.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/>
                  </svg>
                </span>
                <input
                  className="vorp-search-input"
                  placeholder="Search users or their mail id"
                  value={searchQuery}
                  onChange={e => setSearchQuery(e.target.value)}
                />
                {searchQuery && (
                  <button
                    className="vorp-search-clear"
                    aria-label="Clear search"
                    onClick={() => setSearchQuery("")}
                  >
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none">
                      <path d="M5 5l14 14M19 5L5 19" stroke="currentColor" strokeWidth="2" strokeLinecap="round"/>
                    </svg>
                  </button>
                )}
              </div>

              {/* Contact list + global search results */}
              <div className="vorp-contact-list">
                {/* My Phone — pinned first, like a device entry. Opens a phone
                    detail panel on the right; Send to Phone is coming soon. */}
                <button
                  className={`vorp-contact${phoneSelected ? " is-active" : ""}`}
                  onClick={() => { setPhoneSelected(true); setSelectedContact(null); setView("home"); }}
                  title="Send to Phone (coming soon)"
                >
                  <div className="vorp-contact-avatar-wrap">
                    <div className="avatar avatar-md" style={{ background: "var(--accent)", color: "#fff", display: "flex", alignItems: "center", justifyContent: "center" }}>{Icons.phone}</div>
                  </div>
                  <div className="vorp-contact-name">My Phone</div>
                </button>
                {filteredContacts.map((f, i) => {
                  const active = selectedContact?.friendId === f.friendId;
                  const online = onlineFriendIds.has(f.friendId);
                  const isFirst = contactsFirstRenderRef.current;
                  return (
                    <motion.button
                      key={f.friendId}
                      initial={isFirst ? { opacity: 0, x: -8 } : false}
                      animate={{ opacity: 1, x: 0 }}
                      transition={{ delay: isFirst ? Math.min(i, 10) * 0.025 : 0, duration: 0.18, ease: "easeOut" }}
                      className={`vorp-contact${active ? " is-active" : ""}`}
                      onClick={() => { setSelectedContact(f); setPhoneSelected(false); setView("home"); }}
                      onContextMenu={(e) => {
                        e.preventDefault();
                        setContactMenu({ x: e.clientX, y: e.clientY, friendId: f.friendId, username: f.username });
                      }}
                      onDragEnter={(e) => { e.preventDefault(); armContactDragHover(f); }}
                      onDragOver={(e) => { e.preventDefault(); armContactDragHover(f); }}
                      onDragLeave={() => cancelContactDragHover()}
                      onMouseEnter={() => armHoverPrime(f.friendId)}
                      onMouseLeave={() => cancelHoverPrime()}
                    >
                      <div className="vorp-contact-avatar-wrap">
                        <Avatar url={f.profilePicUrl} name={f.username} size="md" />
                        {online && <span className="vorp-presence-dot" title="Online" />}
                      </div>
                      <div className="vorp-contact-name">{f.username}</div>
                    </motion.button>
                  );
                })}

                {(() => {
                  // Match search results to friend records by userId so the
                  // button reflects the actual relationship: outgoing →
                  // Cancel, incoming → Accept, accepted → already in the
                  // contact list above (skip), stranger → Add.
                  const friendByUserId = new Map(friends.map(f => [f.friendId, f]));
                  const visible = searchResults.filter(u => {
                    const f = friendByUserId.get(u.userId);
                    return !f || f.status !== "accepted";
                  });
                  if (visible.length === 0) return null;
                  const btnStyle = {
                    padding: "4px 10px", fontSize: 11.5, fontWeight: 500,
                    background: "transparent", color: "var(--v-fg-2)",
                    border: "1px solid var(--v-line-strong)", borderRadius: "var(--v-r1)",
                    cursor: "pointer", transition: "background var(--v-fast) var(--v-ease), color var(--v-fast) var(--v-ease)",
                  } as const;
                  const onHover = (e: React.MouseEvent<HTMLButtonElement>) => { e.currentTarget.style.background = "var(--v-hover-2)"; e.currentTarget.style.color = "var(--v-fg)"; };
                  const onLeave = (e: React.MouseEvent<HTMLButtonElement>) => { e.currentTarget.style.background = "transparent"; e.currentTarget.style.color = "var(--v-fg-2)"; };
                  return (
                    <>
                      {filteredContacts.length > 0 && <div className="vorp-list-divider" />}
                      {visible.map(u => {
                        const f = friendByUserId.get(u.userId);
                        const status = f?.status;
                        return (
                          <div key={u.userId} className="vorp-contact" style={{ cursor: "default" }}>
                            <Avatar name={u.username} size="md" />
                            <div className="vorp-contact-name" style={{ color: "var(--v-fg-2)" }}>{u.username}</div>
                            {status === "outgoing" && f ? (
                              <button onClick={() => handleRemoveFriend(f.friendId)} style={btnStyle} onMouseEnter={onHover} onMouseLeave={onLeave}>Cancel</button>
                            ) : status === "incoming" && f ? (
                              <button onClick={() => handleAcceptFriend(f.friendId)} style={btnStyle} onMouseEnter={onHover} onMouseLeave={onLeave}>Accept</button>
                            ) : (
                              <button onClick={() => handleFriendRequest(u.username, u.userId)} style={btnStyle} onMouseEnter={onHover} onMouseLeave={onLeave}>Add</button>
                            )}
                          </div>
                        );
                      })}
                    </>
                  );
                })()}

                {filteredContacts.length === 0 && searchResults.length === 0 && (
                  <div style={{ textAlign: "center", padding: "32px 16px", color: "var(--v-fg-3)", fontSize: 12.5 }}>
                    {searchQuery.trim().length >= 2 ? "No matches found" : "No contacts yet"}
                    {!searchQuery && (
                      <div style={{ marginTop: 10, fontSize: 11.5, color: "var(--v-fg-4)" }}>
                        Search above to find people
                      </div>
                    )}
                  </div>
                )}
              </div>

              {/* Receive footer removed — Receive lives in the bottom dock now. */}
            </aside>

            {/* ─── Right: Main panel ─── */}
            <div className="vorp-main">
              <AnimatePresence mode="wait">
              {view === "home" && phoneSelected ? (
                <motion.div
                  key="phone-pane"
                  initial={{ opacity: 0, y: 4 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: -4 }}
                  transition={{ duration: 0.15, ease: "easeOut" }}
                  style={{ display: "flex", flexDirection: "column", height: "100%", padding: "24px 20px 20px", alignItems: "center" }}
                >
                  <div style={{ flex: 1 }} />
                  {/* Gray circle + phone icon in a STATIC dotted ring —
                      matches the idle contact panes (no rotation). */}
                  <div style={{ width: 180, height: 180, position: "relative", marginBottom: 22, flexShrink: 0 }}>
                    <svg width="180" height="180" style={{ position: "absolute", top: 0, left: 0, pointerEvents: "none" }}>
                      {Array.from({ length: 36 }).map((_, i) => {
                        const angleRad = (90 + i * 10) * Math.PI / 180;
                        const cx = 90 + 88 * Math.cos(angleRad);
                        const cy = 90 + 88 * Math.sin(angleRad);
                        return <circle key={i} cx={cx} cy={cy} r={1.6} fill="rgba(255,255,255,0.22)" />;
                      })}
                    </svg>
                    <div style={{
                      position: "absolute", top: 12, left: 12, width: 156, height: 156,
                      borderRadius: "50%", background: "rgba(255,255,255,0.06)",
                      display: "flex", alignItems: "center", justifyContent: "center", color: "#fff",
                    }}>
                      <svg width="60" height="60" viewBox="0 0 24 24" fill="none"><rect x="6" y="2" width="12" height="20" rx="2.5" stroke="currentColor" strokeWidth="1.4"/><path d="M10.5 18.5h3" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round"/></svg>
                    </div>
                  </div>
                  <div className="vorp-contact-detail-name" style={{ fontSize: 30, fontWeight: 700, marginTop: 0 }}>My Phone</div>
                  <div style={{ fontSize: 13, color: "rgba(255,255,255,0.45)", marginTop: 6 }}>Your phone</div>
                  <div style={{ flex: 1 }} />
                  <div style={{ display: "flex", gap: 4, marginBottom: 12 }}>
                    <button
                      onClick={() => showToast("Send to Phone (coming soon)")}
                      style={{ flex: 1, padding: "9px 20px", fontSize: 13, fontWeight: 500, background: "transparent", color: "#fff", border: "none", borderRadius: 3, cursor: "pointer", transition: "background 0.1s", whiteSpace: "nowrap" }}
                      onMouseEnter={e => e.currentTarget.style.background = "rgba(255,255,255,0.06)"}
                      onMouseLeave={e => e.currentTarget.style.background = "transparent"}
                    >Send files</button>
                    <button
                      onClick={() => showToast("Send to Phone (coming soon)")}
                      style={{ flex: 1, padding: "9px 20px", fontSize: 13, fontWeight: 500, background: "transparent", color: "#fff", border: "none", borderRadius: 3, cursor: "pointer", transition: "background 0.1s", whiteSpace: "nowrap" }}
                      onMouseEnter={e => e.currentTarget.style.background = "rgba(255,255,255,0.06)"}
                      onMouseLeave={e => e.currentTarget.style.background = "transparent"}
                    >Send folder</button>
                  </div>
                  <div style={{ fontSize: 11.5, color: "rgba(255,255,255,0.32)", textAlign: "center", lineHeight: 1.55, marginBottom: 4 }}>
                    Sending to your phone is coming soon.
                  </div>
                </motion.div>
              ) : view === "home" && selectedContact ? (
                <motion.div
                  key={`contact-${selectedContact.friendId}`}
                  initial={{ opacity: 0, y: 4 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: -4 }}
                  transition={{ duration: 0.15, ease: "easeOut" }}
                  style={{
                    display: "flex", flexDirection: "column", height: "100%",
                    padding: "24px 20px 20px", alignItems: "center",
                    background: contactDragOver ? "rgba(255,255,255,0.03)" : "transparent",
                    transition: "background 0.15s",
                    position: "relative",
                  }}
                  tabIndex={0}
                  onDragOver={e => { e.preventDefault(); setContactDragOver(true); }}
                  onDragLeave={() => setContactDragOver(false)}
                  onDrop={e => {
                    e.preventDefault(); setContactDragOver(false);
                    const file = e.dataTransfer.files?.[0];
                    if (file && selectedContact) {
                      setSelectedFile(file); setSelectedFilePath(null); setSendFileName(file.name);
                      handleSendToFriend(selectedContact.friendId);
                    }
                  }}
                  onPaste={e => {
                    if (!selectedContact) return;
                    const items = e.clipboardData?.items;
                    if (!items) return;
                    for (const item of items) {
                      if (item.kind === "file") {
                        const file = item.getAsFile();
                        if (file) {
                          e.preventDefault();
                          const named = file.name && file.name !== "image.png"
                            ? file
                            : new File([file], `pasted-${Date.now()}.${file.type.split("/")[1] || "bin"}`, { type: file.type });
                          setSelectedFile(named); setSelectedFilePath(null); setSendFileName(named.name);
                          handleSendToFriend(selectedContact.friendId);
                          return;
                        }
                      }
                    }
                  }}
                >
                  {/* Drop-zone overlay — fades in with a dashed ring +
                      "Drop to send" label whenever a file is dragged
                      over the panel. */}
                  <AnimatePresence>
                    {contactDragOver && (
                      <motion.div
                        key="dropzone-overlay"
                        initial={{ opacity: 0, scale: 0.96 }}
                        animate={{ opacity: 1, scale: 1 }}
                        exit={{ opacity: 0, scale: 0.96 }}
                        transition={{ duration: 0.14, ease: "easeOut" }}
                        style={{
                          position: "absolute",
                          inset: 12,
                          border: "1.5px dashed rgba(255,255,255,0.5)",
                          borderRadius: "var(--v-r3)",
                          background: "rgba(255,255,255,0.04)",
                          display: "flex",
                          flexDirection: "column",
                          alignItems: "center",
                          justifyContent: "center",
                          gap: 8,
                          pointerEvents: "none",
                          zIndex: 5,
                        }}
                      >
                        <svg width="34" height="34" viewBox="0 0 24 24" fill="none">
                          <path d="M12 4v12m0 0l-5-5m5 5l5-5M4 20h16" stroke="rgba(255,255,255,0.85)" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>
                        </svg>
                        <div style={{ fontSize: 14, fontWeight: 600, color: "rgba(255,255,255,0.95)" }}>Drop to send</div>
                        <div style={{ fontSize: 11, color: "rgba(255,255,255,0.55)" }}>to {selectedContact.username}</div>
                      </motion.div>
                    )}
                  </AnimatePresence>
                  {/* Spacer top */}
                  <div style={{ flex: 1 }} />

                  {/* Dotted ring — dots light up one by one from the bottom.
                     litDots is driven by the animation loop above, so even chunky
                     progress updates cascade visibly across the ring. */}
                  {(() => {
                    const DOT_COUNT = 36;
                    const RADIUS = 88;
                    const CENTER = 90;
                    // While finishing, hold the dots fully lit so the
                    // CSS blink animation has something to flicker.
                    // Only fill in if THIS friend is the one being sent to.
                    // ringActive + litDots are global; without this gate, the
                    // dotted ring re-renders lit on every contact you click
                    // into mid-send (reported 2026-05-23).
                    const isForThisFriend = activeSendFriendId === selectedContact.friendId;
                    const litCount = isForThisFriend
                      ? (ringFinishing ? DOT_COUNT : litDots)
                      : 0;

                    const INNER = 156; // 180 - 12 inset on each side
                    return (
                      <motion.div
                        ref={ringContainerRef}
                        initial={{ scale: 0.92, opacity: 0 }}
                        animate={{ scale: 1, opacity: 1 }}
                        transition={{ type: "spring", stiffness: 280, damping: 22 }}
                        style={{
                          width: 180, height: 180, position: "relative",
                          marginBottom: 22, flexShrink: 0,
                        }}
                      >
                        {/* SVG dotted ring — blinks twice and fades to
                           clear when a transfer completes (ringFinishing). */}
                        <svg
                          width="180" height="180"
                          className={ringFinishing ? "vorp-ring-finishing" : ""}
                          style={{ position: "absolute", top: 0, left: 0, pointerEvents: "none" }}
                        >
                          {Array.from({ length: DOT_COUNT }).map((_, i) => {
                            // Angle 90° = bottom of circle (6 o'clock). Going clockwise.
                            const angleDeg = 90 + (i * 360 / DOT_COUNT);
                            const angleRad = angleDeg * Math.PI / 180;
                            const cx = CENTER + RADIUS * Math.cos(angleRad);
                            const cy = CENTER + RADIUS * Math.sin(angleRad);
                            const lit = i < litCount;
                            return (
                              <circle
                                key={i}
                                cx={cx} cy={cy} r={1.6}
                                fill={lit ? "#fff" : "rgba(255,255,255,0.22)"}
                                style={{ transition: "fill 0.15s ease" }}
                              />
                            );
                          })}
                        </svg>
                        {/* Inner avatar — explicit dimensions so the clip is bulletproof,
                           regardless of how the parent's flex layout interprets `inset`. */}
                        <div style={{
                          position: "absolute", top: 12, left: 12,
                          width: INNER, height: INNER,
                          borderRadius: "50%",
                          overflow: "hidden",
                          display: "flex", alignItems: "center", justifyContent: "center",
                          background: "rgba(255,255,255,0.05)",
                        }}>
                          <BeamFace size={INNER} name={selectedContact.username.toLowerCase()} tracking celebrating={ringFinishing} />
                        </div>
                      </motion.div>
                    );
                  })()}

                  {/* Name */}
                  <div style={{ fontSize: 28, fontWeight: 700, color: "#fff", marginBottom: 4, textAlign: "center", letterSpacing: -0.3 }}>
                    {selectedContact.username}
                  </div>

                  {selectedContact.email && (
                    <div style={{ fontSize: 12, color: "rgba(255,255,255,0.45)", textAlign: "center", marginBottom: 6 }}>
                      {selectedContact.email}
                    </div>
                  )}

                  {/* Simple presence — Online / Offline. */}
                  {(() => {
                    const isOnline = onlineFriendIds.has(selectedContact.friendId);
                    return (
                      <div style={{ display: "flex", alignItems: "center", gap: 6, lineHeight: 1, marginBottom: friendMsg || ringActive ? 8 : 0 }}>
                        <span style={{ display: "inline-block", width: 7, height: 7, borderRadius: "50%", background: isOnline ? "#34d399" : "rgba(255,255,255,0.3)", flexShrink: 0 }} />
                        <span style={{ fontSize: 12, lineHeight: 1, color: "rgba(255,255,255,0.5)" }}>{isOnline ? "Online" : "Offline"}</span>
                      </div>
                    );
                  })()}

                  {selectedContact.bio && (
                    <div style={{ fontSize: 13, color: "rgba(255,255,255,0.55)", textAlign: "center", maxWidth: 360, lineHeight: 1.45, marginBottom: friendMsg ? 8 : 0 }}>
                      {selectedContact.bio}
                    </div>
                  )}

                  {/* Status — show friendMsg as-is. P2P sends include
                     "Sending X%" (live progress); the S3 fallback shows
                     "Uploading…" with no number — the ring fills visually.
                     Only show for the friend the send is actually FOR
                     (activeSendFriendId gate). Without this, switching
                     contacts mid-send showed "100%" on whoever you clicked. */}
                  {((ringActive || friendMsg) && activeSendFriendId === selectedContact.friendId) ? (
                    <div style={{ marginTop: ringActive ? 8 : 6, fontSize: 12, color: "rgba(255,255,255,0.55)", textAlign: "center", letterSpacing: 0.2 }}>
                      {friendMsg || (ringActive ? "Sending" : "")}
                    </div>
                  ) : null}

                  {/* Spacer bottom */}
                  <div style={{ flex: 1 }} />

                  {/* Action buttons — compact, native OS pickers (no browser confirmations) */}
                  <div style={{ display: "flex", gap: 8, width: "100%", maxWidth: 300, marginBottom: 10 }}>
                    <button
                      onClick={async () => {
                        if (!selectedContact) return;
                        try {
                          const { open } = await import("@tauri-apps/plugin-dialog");
                          const picked = await open({ multiple: false, directory: false });
                          if (!picked || typeof picked !== "string") return;
                          const { invoke } = await import("@tauri-apps/api/core");
                          const name = picked.replace(/\\/g, "/").split("/").pop() || "file";
                          // Big files stream from disk (no size limit); small ones
                          // are read in so the fast paths can use the bytes.
                          const pickedSize = await invoke<number>("get_file_size", { path: picked });
                          let file: File;
                          if (pickedSize > 100 * 1024 * 1024) {
                            file = new File([], name);
                            Object.defineProperty(file, "size", { value: pickedSize, configurable: true, writable: false });
                          } else {
                            const bytes = await invoke<number[] | ArrayBuffer>("read_file_bytes", { path: picked });
                            file = new File([bytes instanceof ArrayBuffer ? new Uint8Array(bytes) : new Uint8Array(bytes)], name);
                          }
                          setRingProgress(0); setRingActive(true); setFriendMsg("Sending...");
                          try {
                            await sendFileToFriend(selectedContact.friendId, file, { sourcePath: picked });
                            setFriendMsg("Sent!");
                          } catch (err: any) {
                            setFriendMsg(err?.message || "Send failed");
                          } finally {
                            setTimeout(() => { setFriendMsg(""); setRingActive(false); setRingProgress(0); setActiveSendFriendId(null); }, 1200);
                          }
                        } catch (err: any) { setFriendMsg(err?.message || "Failed to pick file"); }
                      }}
                      style={{
                        flex: 1, padding: "9px 12px", fontSize: 13, fontWeight: 500,
                        background: "transparent", color: "#fff",
                        border: "none", borderRadius: 3,
                        cursor: "pointer", transition: "background 0.1s",
                      }}
                      onMouseEnter={e => e.currentTarget.style.background = "rgba(255,255,255,0.06)"}
                      onMouseLeave={e => e.currentTarget.style.background = "transparent"}
                    >
                      Send files
                    </button>
                    <button
                      onClick={async () => {
                        if (!selectedContact) return;
                        const { open } = await import("@tauri-apps/plugin-dialog");
                        const picked = await open({ multiple: false, directory: true });
                        if (!picked || typeof picked !== "string") return;
                        // One packed transfer for the whole tree — see
                        // sendFolderToFriend. (Replaced the old per-file loop
                        // that did a full P2P handshake per file: hours for a
                        // 32k-file folder.)
                        await sendFolderToFriend(selectedContact.friendId, picked);
                      }}
                      style={{
                        flex: 1, padding: "9px 12px", fontSize: 13, fontWeight: 500,
                        background: "transparent", color: "#fff",
                        border: "none", borderRadius: 3,
                        cursor: "pointer", transition: "background 0.1s",
                      }}
                      onMouseEnter={e => e.currentTarget.style.background = "rgba(255,255,255,0.06)"}
                      onMouseLeave={e => e.currentTarget.style.background = "transparent"}
                    >
                      Send folder
                    </button>
                  </div>

                  {/* Helper text — paste is highlighted */}
                  <div style={{ fontSize: 11.5, color: "rgba(255,255,255,0.32)", textAlign: "center", lineHeight: 1.55, marginBottom: 4 }}>
                    You can also{" "}
                    <span
                      onClick={async () => {
                        if (!selectedContact) return;
                        try {
                          // Try reading clipboard via the Clipboard API (needs user gesture, which this is)
                          const items = await navigator.clipboard.read();
                          for (const item of items) {
                            for (const type of item.types) {
                              if (type.startsWith("image/") || type === "application/octet-stream") {
                                const blob = await item.getType(type);
                                const ext = type.split("/")[1] || "bin";
                                const file = new File([blob], `pasted-${Date.now()}.${ext}`, { type });
                                setSelectedFile(file); setSelectedFilePath(null); setSendFileName(file.name);
                                handleSendToFriend(selectedContact.friendId);
                                return;
                              }
                            }
                          }
                        } catch { /* ignore — user can still Ctrl+V */ }
                      }}
                      style={{ color: "rgba(255,255,255,0.85)", cursor: "pointer", textDecoration: "underline", textUnderlineOffset: 2 }}
                    >
                      paste
                    </span>
                    , drop files, and right-click<br />
                    files in File Explorer
                  </div>
                </motion.div>
              ) : view === "send" || view === "receive" ? (
                <motion.div
                  key={`view-${view}`}
                  initial={{ opacity: 0, y: 4 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: -4 }}
                  transition={{ duration: 0.15, ease: "easeOut" }}
                  style={{ flex: 1, overflowY: "auto", padding: 14 }}
                >{renderViewContent()}</motion.div>
              ) : view === "settings" || view === "activity" || view === "history" || view === "profile" || view === "connections" ? (
                /* Secondary views render in the right panel with a profile header on top */
                <motion.div
                  key={`view-${view}`}
                  initial={{ opacity: 0, y: 4 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: -4 }}
                  transition={{ duration: 0.15, ease: "easeOut" }}
                  style={{ flex: 1, display: "flex", flexDirection: "column", overflow: "hidden" }}
                >
                  <div className="vorp-subview-header">
                    <button type="button" className="vorp-back-btn" onClick={() => setView("home")} title="Back">
                      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" style={{ pointerEvents: "none" }}>
                        <path d="M15 18l-6-6 6-6" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"/>
                      </svg>
                    </button>
                    <span className="vorp-subview-title">{view === "settings" ? "Account" : view}</span>
                  </div>

                  <div className="vorp-profile-card">
                    <div style={{ position: "relative" }}>
                      <Avatar name={user.username} size="md" idleWave />
                    </div>
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div className="vorp-profile-name">{user.username}</div>
                      <div className="vorp-profile-email">{user.email}</div>
                    </div>
                  </div>

                  {/* Content area */}
                  <div style={{ flex: 1, overflowY: "auto" }}>
                    {view === "activity" ? (() => {
                      // 30-day activity list — both sent and received
                      const cutoff = Date.now() - 30 * 24 * 60 * 60 * 1000;
                      const recent = [...transfers]
                        .filter(t => new Date(t.createdAt).getTime() >= cutoff)
                        .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
                      // Surface raw counts so we can tell the difference
                      // between "API returned nothing" and "filter dropped
                      // everything". Logged on each render, harmless.
                      console.log("[activity] transfers in state:", transfers.length, "after 30d cutoff:", recent.length);
                      // Files still waiting to reach the recipient — parked
                      // outbox sends (offline, not uploaded) + queued sends the
                      // recipient hasn't picked up. Both can be unsent.
                      const waiting = [
                        ...outboxItems.filter((it: any) => !it.failedReason).map((it: any) => ({
                          key: "o" + it.id, fileName: it.fileName, who: friends.find(f => f.friendId === it.recipientId)?.username || it.recipientUsername,
                          label: "Waiting to send", size: it.fileSize,
                          unsend: () => cancelOutboxItem(it.id),
                        })),
                        ...sentQueue.map((it: any) => ({
                          key: "q" + it.queueId, fileName: it.fileName, who: friends.find(f => f.friendId === it.recipientId)?.username || it.recipientUsername,
                          label: "Waiting for them to receive", size: it.fileSize,
                          unsend: () => handleUnsend(it.queueId, it.recipientId, it.fileName),
                        })),
                      ];
                      return (
                        <div style={{ padding: "20px 16px" }}>
                          <div style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between", marginBottom: 16 }}>
                            <span style={{ fontSize: 11, fontWeight: 600, color: "rgba(255,255,255,0.45)", letterSpacing: 1, textTransform: "uppercase" }}>Activity</span>
                            <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
                              {recent.length > 0 && (
                                <button onClick={clearHistory} style={{ fontSize: 11, color: "rgba(255,255,255,0.45)", background: "transparent", border: "none", cursor: "pointer", padding: 0 }}>Clear all</button>
                              )}
                              <span style={{ fontSize: 11, color: "rgba(255,255,255,0.35)" }}>Last 30 days</span>
                            </div>
                          </div>

                          {waiting.length > 0 && (
                            <div style={{ marginBottom: 18 }}>
                              <div style={{ fontSize: 11, fontWeight: 600, color: "rgba(255,255,255,0.4)", letterSpacing: 1, textTransform: "uppercase", marginBottom: 8 }}>Waiting · {waiting.length}</div>
                              <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                                {waiting.map(w => (
                                  <div key={w.key} style={{ padding: "10px 12px", display: "flex", alignItems: "center", gap: 12, borderRadius: 8 }}>
                                    <div style={{ width: 32, height: 32, borderRadius: 8, background: "rgba(255,255,255,0.05)", border: "1px solid rgba(255,255,255,0.06)", display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0, color: "rgba(255,255,255,0.6)" }}>
                                      <svg width="14" height="14" viewBox="0 0 24 24" fill="none"><circle cx="12" cy="12" r="9" stroke="currentColor" strokeWidth="1.6"/><path d="M12 7.5V12l3 2" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"/></svg>
                                    </div>
                                    <div style={{ flex: 1, minWidth: 0 }}>
                                      <div style={{ fontSize: 13, color: "#fff", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis", fontWeight: 500 }}>{w.fileName}</div>
                                      <div style={{ fontSize: 11, color: "rgba(255,255,255,0.45)", marginTop: 2 }}>
                                        {w.label} · <span style={{ color: "rgba(255,255,255,0.7)" }}>{w.who || "them"}</span>{w.size ? ` · ${formatSize(w.size)}` : ""}
                                      </div>
                                    </div>
                                    <button onClick={w.unsend} style={{ fontSize: 11, color: "rgba(255,255,255,0.65)", background: "transparent", border: "1px solid rgba(255,255,255,0.14)", borderRadius: 6, padding: "4px 10px", cursor: "pointer", whiteSpace: "nowrap" }}>Unsend</button>
                                  </div>
                                ))}
                              </div>
                            </div>
                          )}

                          {recent.length === 0 && waiting.length === 0 ? (
                            <div style={{ padding: "80px 16px", textAlign: "center", display: "flex", flexDirection: "column", alignItems: "center", gap: 10 }}>
                              <div style={{ width: 48, height: 48, borderRadius: 12, background: "rgba(255,255,255,0.04)", border: "1px solid rgba(255,255,255,0.06)", display: "flex", alignItems: "center", justifyContent: "center", color: "rgba(255,255,255,0.3)" }}>
                                <svg width="22" height="22" viewBox="0 0 24 24" fill="none"><path d="M12 6v6l4 2" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/><circle cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="1.5"/></svg>
                              </div>
                              <div style={{ fontSize: 14, fontWeight: 600, color: "rgba(255,255,255,0.85)" }}>No transfers yet</div>
                              <div style={{ fontSize: 12, color: "rgba(255,255,255,0.45)", maxWidth: 300, lineHeight: 1.55 }}>
                                Files you send and receive will show up here, with timestamps and the other party's name.
                              </div>
                            </div>
                          ) : (
                            <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                              {recent.map(t => {
                                const { isSent, other } = transferParty(t, user?.userId);
                                return (
                                  <div key={t.transferId} style={{ padding: "10px 12px", display: "flex", alignItems: "center", gap: 12, borderRadius: 8 }}>
                                    <div style={{ width: 32, height: 32, borderRadius: 8, background: "rgba(255,255,255,0.05)", border: "1px solid rgba(255,255,255,0.06)", display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0, color: "rgba(255,255,255,0.7)" }}>
                                      {isSent ? (
                                        <svg width="14" height="14" viewBox="0 0 24 24" fill="none"><path d="M12 19V5M5 12l7-7 7 7" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"/></svg>
                                      ) : (
                                        <svg width="14" height="14" viewBox="0 0 24 24" fill="none"><path d="M12 5v14M5 12l7 7 7-7" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"/></svg>
                                      )}
                                    </div>
                                    <div style={{ flex: 1, minWidth: 0 }}>
                                      <div style={{ fontSize: 13, color: "#fff", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis", fontWeight: 500 }}>{t.fileName}</div>
                                      <div style={{ fontSize: 11, color: "rgba(255,255,255,0.45)", marginTop: 2 }}>
                                        {isSent ? "Sent to" : "Received from"} <span style={{ color: "rgba(255,255,255,0.7)" }}>{other}</span> · {formatSize(t.fileSize)} · {timeAgo(t.createdAt)}
                                      </div>
                                    </div>
                                    <button
                                      onClick={() => deleteHistoryEntry(t.transferId)}
                                      title="Remove from history"
                                      style={{ flexShrink: 0, width: 24, height: 24, borderRadius: 6, background: "transparent", border: "none", color: "rgba(255,255,255,0.3)", cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center" }}
                                      onMouseEnter={e => e.currentTarget.style.color = "rgba(255,255,255,0.7)"}
                                      onMouseLeave={e => e.currentTarget.style.color = "rgba(255,255,255,0.3)"}
                                    >
                                      <svg width="13" height="13" viewBox="0 0 24 24" fill="none"><path d="M18 6L6 18M6 6l12 12" stroke="currentColor" strokeWidth="2" strokeLinecap="round"/></svg>
                                    </button>
                                  </div>
                                );
                              })}
                            </div>
                          )}
                        </div>
                      );
                    })() : view === "connections" ? (() => {
                      const incoming = friends.filter(f => f.status === "incoming");
                      const outgoing = friends.filter(f => f.status === "outgoing");
                      const isEmpty = incoming.length === 0 && outgoing.length === 0;
                      return (
                        <div style={{ padding: "20px 16px" }}>
                          <div style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between", marginBottom: 16 }}>
                            <span style={{ fontSize: 11, fontWeight: 600, color: "rgba(255,255,255,0.45)", letterSpacing: 1, textTransform: "uppercase" }}>Connections</span>
                            <span style={{ fontSize: 11, color: "rgba(255,255,255,0.35)" }}>{outgoing.length + incoming.length} pending</span>
                          </div>
                          {isEmpty && (
                            <div style={{ padding: "32px 0", textAlign: "center", fontSize: 13, color: "var(--v-fg-3)" }}>
                              No requests right now.
                            </div>
                          )}
                          {/* Sent first — your outgoing requests are
                             usually what you're checking on. */}
                          {outgoing.length > 0 && (
                            <div style={{ marginBottom: 22 }}>
                              <div style={{ fontSize: 10.5, fontWeight: 700, letterSpacing: 1, color: "var(--v-fg-3)", textTransform: "uppercase", marginBottom: 8 }}>
                                Sent · {outgoing.length}
                              </div>
                              {outgoing.map(f => (
                                <div key={f.friendId} style={{ display: "flex", alignItems: "center", gap: 12, padding: "9px 0", borderBottom: "1px solid rgba(255,255,255,0.04)" }}>
                                  <Avatar url={f.profilePicUrl} name={f.username} size="sm" />
                                  <span style={{ flex: 1, fontSize: 13, color: "var(--v-fg-2)", minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{f.username}</span>
                                  <span style={{ fontSize: 11, color: "var(--v-fg-3)" }}>waiting</span>
                                  <button
                                    style={{ background: "transparent", color: "var(--v-fg-3)", border: "none", padding: "4px 8px", fontSize: 11, cursor: "pointer", textDecoration: "underline", textUnderlineOffset: 2 }}
                                    onClick={() => handleRemoveFriend(f.friendId)}
                                  >Cancel</button>
                                </div>
                              ))}
                            </div>
                          )}
                          {/* Incoming — actionable, sit below so the
                             user sees their sent list first as asked. */}
                          {incoming.length > 0 && (
                            <div>
                              <div style={{ fontSize: 10.5, fontWeight: 700, letterSpacing: 1, color: "var(--v-fg-3)", textTransform: "uppercase", marginBottom: 8 }}>
                                Incoming · {incoming.length}
                              </div>
                              {incoming.map(f => (
                                <div key={f.friendId} style={{ display: "flex", alignItems: "center", gap: 12, padding: "9px 0", borderBottom: "1px solid rgba(255,255,255,0.04)" }}>
                                  <Avatar url={f.profilePicUrl} name={f.username} size="sm" />
                                  <span style={{ flex: 1, fontSize: 13, color: "var(--v-fg-1)", minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{f.username}</span>
                                  <button
                                    style={{ background: "#fff", color: "#000", border: "none", padding: "5px 12px", fontSize: 11, fontWeight: 600, cursor: "pointer" }}
                                    onClick={() => handleAcceptFriend(f.friendId)}
                                  >Accept</button>
                                  <button
                                    style={{ background: "transparent", color: "var(--v-fg-3)", border: "none", padding: "4px 8px", fontSize: 11, cursor: "pointer", textDecoration: "underline", textUnderlineOffset: 2 }}
                                    onClick={() => handleRemoveFriend(f.friendId)}
                                  >Decline</button>
                                </div>
                              ))}
                            </div>
                          )}
                        </div>
                      );
                    })() : (
                      <div style={{ padding: 12 }}>{renderViewContent()}</div>
                    )}
                  </div>
                </motion.div>
              ) : (
                /* No contact selected — clean centered hint, no arrow
                   (the dock and contact list are both visible). */
                <motion.div
                  key="view-empty"
                  initial={{ opacity: 0, y: 4 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: -4 }}
                  transition={{ duration: 0.15, ease: "easeOut" }}
                  className="vorp-empty"
                >
                  <div className="vorp-empty-card">
                    <div className="vorp-empty-title">Select a contact to share a file</div>
                    <button className="vorp-empty-live" onClick={() => setWorkspacesOpen(true)}>
                      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" style={{ flex: "none" }}>
                        <path d="M12 3l2.2 6.8L21 12l-6.8 2.2L12 21l-2.2-6.8L3 12l6.8-2.2z" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round"/>
                      </svg>
                      <span>
                        or open a workspace
                        <small>Share files with a few friends and ask VORP AI about them together.</small>
                      </span>
                    </button>
                  </div>
                </motion.div>
              )}
              </AnimatePresence>
            </div>
          </div>
        )}

        {cropModal}



        {/* Flow inbox / progress panel — bottom-right. Shows a card per
            active Flow transfer (sending or receiving). Replaces both the
            old full-screen "Accept / Decline" modal (we auto-accept now)
            and the skinny toast bar at the bottom of the screen. */}
        {(folderRecv || (incomingFlow && !incomingFlow.folder) || (!folderRecv && flowState.phase !== "idle" && flowState.fileName)) && (
          <div style={{ position: "fixed", right: 20, bottom: 20, zIndex: 9998, width: 320, maxWidth: "90vw", display: "flex", flexDirection: "column", gap: 10 }}>
            {folderRecv && (() => {
              const fr = folderRecv;
              const overall = fr.totalBytes > 0
                ? Math.min(100, Math.round(((fr.bytesDone + fr.currentBytes * fr.currentPct / 100) / fr.totalBytes) * 100))
                : (fr.phase === "done" ? 100 : Math.round((fr.filesDone / Math.max(1, fr.totalFiles)) * 100));
              const done = fr.phase === "done";
              const cancelFolder = () => {
                // Decline the in-flight file; the sender treats decline as
                // terminal and aborts the rest of the folder.
                try { flowWsRef.current?.send(JSON.stringify({ type: "flow-decline", toUserId: fr.senderId, roomId: fr.roomId })); } catch {}
                flowDeclinedRoomRef.current = fr.roomId;
                try { flowPcRef.current?.close(); } catch {}
                if (folderRecvWatchdog.current) clearTimeout(folderRecvWatchdog.current);
                setFolderRecv(null);
                setFlowState({ phase: "idle" });
              };
              return (
                <div style={{ background: "rgba(15,15,22,0.96)", border: `1px solid ${done ? "rgba(34,197,94,0.4)" : "rgba(255,255,255,0.1)"}`, borderRadius: 14, padding: 14, boxShadow: "0 10px 40px rgba(0,0,0,0.5)", backdropFilter: "blur(20px)" }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 10 }}>
                    {done ? (
                      <div style={{ width: 28, height: 28, borderRadius: "50%", background: "rgba(34,197,94,0.15)", display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0 }}>
                        <svg width="15" height="15" viewBox="0 0 24 24" fill="none"><path d="M20 6L9 17L4 12" stroke="#22c55e" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"/></svg>
                      </div>
                    ) : (
                      <div style={{ width: 28, height: 28, borderRadius: 7, background: "rgba(255,255,255,0.06)", display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0 }}>
                        <svg width="16" height="16" viewBox="0 0 24 24" fill="none"><path d="M3 7a2 2 0 012-2h4l2 2h8a2 2 0 012 2v8a2 2 0 01-2 2H5a2 2 0 01-2-2V7z" stroke="rgba(255,255,255,0.6)" strokeWidth="1.6" strokeLinejoin="round"/></svg>
                      </div>
                    )}
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ fontSize: 12.5, fontWeight: 700, color: "#fff", textOverflow: "ellipsis", overflow: "hidden", whiteSpace: "nowrap" }}>{fr.folderName}</div>
                      <div style={{ fontSize: 10, color: "rgba(255,255,255,0.45)" }}>
                        {done
                          ? `${fr.filesDone} file${fr.filesDone === 1 ? "" : "s"} from ${fr.senderName}`
                          : `${fr.totalFiles} files from ${fr.senderName}`}
                      </div>
                    </div>
                    <div style={{ fontSize: 14, fontWeight: 800, color: done ? "#22c55e" : "#fff", fontVariantNumeric: "tabular-nums" }}>{overall}%</div>
                  </div>
                  <div style={{ height: 5, background: "rgba(255,255,255,0.08)", borderRadius: 3, overflow: "hidden", marginBottom: 8 }}>
                    <div style={{ height: "100%", width: `${overall}%`, background: done ? "#22c55e" : "var(--accent)", transition: "width 0.25s" }} />
                  </div>
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                    <div style={{ fontSize: 10, color: "rgba(255,255,255,0.5)", textOverflow: "ellipsis", overflow: "hidden", whiteSpace: "nowrap", flex: 1 }}>
                      {done
                        ? "All files received"
                        : `File ${Math.min(fr.filesDone + 1, fr.totalFiles)} of ${fr.totalFiles} · ${fr.currentFile}`}
                    </div>
                    {done ? (
                      <button onClick={() => { if (folderRecvWatchdog.current) clearTimeout(folderRecvWatchdog.current); setFolderRecv(null); }} style={{ background: "transparent", border: "none", color: "rgba(255,255,255,0.5)", cursor: "pointer", padding: 2, fontSize: 10, fontWeight: 600 }}>Dismiss</button>
                    ) : (
                      <button onClick={cancelFolder} style={{ background: "transparent", border: "none", color: "rgba(255,255,255,0.4)", cursor: "pointer", padding: 2, fontSize: 10, fontWeight: 600 }}>Cancel</button>
                    )}
                  </div>
                </div>
              );
            })()}
            {incomingFlow && !incomingFlow.folder && (
              <div style={{ background: "rgba(15,15,22,0.96)", border: "1px solid rgba(255,255,255,0.1)", borderRadius: 14, padding: 14, boxShadow: "0 10px 40px rgba(0,0,0,0.5)", backdropFilter: "blur(20px)" }}>
                <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 10 }}>
                  <Avatar url={undefined} name={incomingFlow.senderName} size="sm" />
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ fontSize: 12, fontWeight: 700, color: "#fff", textOverflow: "ellipsis", overflow: "hidden", whiteSpace: "nowrap" }}>{incomingFlow.senderName}</div>
                    <div style={{ fontSize: 10, color: "rgba(255,255,255,0.45)" }}>connecting…</div>
                  </div>
                  <div className="spinner" style={{ width: 14, height: 14, borderWidth: 2 }} />
                </div>
                <div style={{ fontSize: 11, color: "rgba(255,255,255,0.7)", marginBottom: 4, textOverflow: "ellipsis", overflow: "hidden", whiteSpace: "nowrap" }}>{prettyTransferName(incomingFlow.fileName)}</div>
                <div style={{ fontSize: 10, color: "rgba(255,255,255,0.4)" }}>{formatSize(incomingFlow.fileSize)}</div>
              </div>
            )}
            {!folderRecv && !incomingFlow && (flowState.phase === "connecting" || flowState.phase === "transferring" || flowState.phase === "done") && flowState.fileName && (
              <div style={{ background: "rgba(15,15,22,0.96)", border: `1px solid ${flowState.phase === "done" ? "rgba(34,197,94,0.4)" : "rgba(255,255,255,0.1)"}`, borderRadius: 14, padding: 14, boxShadow: "0 10px 40px rgba(0,0,0,0.5)", backdropFilter: "blur(20px)" }}>
                <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 10 }}>
                  {flowState.phase === "done" ? (
                    <div style={{ width: 26, height: 26, borderRadius: "50%", background: "rgba(34,197,94,0.15)", display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0 }}>
                      <svg width="14" height="14" viewBox="0 0 24 24" fill="none"><path d="M20 6L9 17L4 12" stroke="#22c55e" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"/></svg>
                    </div>
                  ) : (
                    <div className="spinner" style={{ width: 16, height: 16, borderWidth: 2, flexShrink: 0 }} />
                  )}
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ fontSize: 12, fontWeight: 700, color: "#fff", textOverflow: "ellipsis", overflow: "hidden", whiteSpace: "nowrap" }}>{prettyTransferName(flowState.fileName)}</div>
                    <div style={{ fontSize: 10, color: "rgba(255,255,255,0.5)" }}>
                      {flowState.phase === "connecting" && "Connecting…"}
                      {flowState.phase === "transferring" && `Sending ${flowState.progress || 0}%`}
                      {flowState.phase === "done" && "Complete"}
                    </div>
                  </div>
                  {flowState.phase === "done" && (
                    <button onClick={() => setFlowState({ phase: "idle" })} style={{ background: "transparent", border: "none", color: "rgba(255,255,255,0.5)", cursor: "pointer", padding: 4, display: "flex", alignItems: "center" }} aria-label="Dismiss">
                      <svg width="14" height="14" viewBox="0 0 24 24" fill="none"><path d="M18 6L6 18M6 6L18 18" stroke="currentColor" strokeWidth="2" strokeLinecap="round"/></svg>
                    </button>
                  )}
                </div>
                {flowState.phase === "transferring" && (
                  <div style={{ height: 4, background: "rgba(255,255,255,0.08)", borderRadius: 2, overflow: "hidden" }}>
                    <div style={{ height: "100%", width: `${flowState.progress || 0}%`, background: "var(--accent)", transition: "width 0.2s" }} />
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {/* Claude (via the local bridge) wants to send a file: ask first. */}
        {bridgeAsks[0] && (() => {
          const a = bridgeAsks[0];
          const decide = (ok: boolean) => bridgeAnswerRef.current.get(a.key)?.(ok);
          return (
            <div className="vorp-overlay" style={{ zIndex: 10000 }} onClick={() => decide(false)}>
              <div className="vorp-popup glass-panel" onClick={(e) => e.stopPropagation()} style={{ maxWidth: 420, width: "90vw" }}>
                <div className="vorp-title">Send this file?</div>
                <p style={{ fontSize: 13, color: "var(--text-dim)", lineHeight: 1.55, margin: "0 0 12px" }}>
                  Claude wants to send a file from your PC to <b style={{ color: "var(--text)" }}>{a.to}</b>.
                  Only say yes if you asked for this.
                </p>
                <div style={{ padding: "10px 12px", borderRadius: 8, background: "var(--glass)", border: "1px solid var(--glass-border)", fontSize: 13 }}>
                  <div style={{ fontWeight: 600, wordBreak: "break-all" }}>{a.fileName}</div>
                  <div style={{ fontSize: 11.5, color: "var(--text-dim)", marginTop: 4, wordBreak: "break-all" }}>{formatSize(a.size)} · {a.path}</div>
                </div>
                {bridgeAsks.length > 1 && (
                  <div style={{ fontSize: 11.5, color: "var(--text-dim)", marginTop: 8 }}>{bridgeAsks.length - 1} more waiting after this one.</div>
                )}
                <div style={{ display: "flex", gap: 8, marginTop: 16, justifyContent: "flex-end" }}>
                  <button className="btn btn-ghost" autoFocus onClick={() => decide(false)} style={{ padding: "8px 20px", fontSize: 11 }}>Cancel</button>
                  <button className="btn btn-primary" onClick={() => decide(true)} style={{ padding: "8px 20px", fontSize: 11 }}>Send</button>
                </div>
              </div>
            </div>
          );
        })()}

        {/* Preview Modal */}
        {previewUrl && (
          <div className="vorp-overlay" onClick={() => { setPreviewUrl(null); setPreviewName(""); setPreviewType(null); }}>
            <div className="vorp-popup glass-panel" onClick={(e) => e.stopPropagation()} style={{ maxWidth: 720, width: "90vw", maxHeight: "85vh", display: "flex", flexDirection: "column" }}>
              <button className="vorp-close" onClick={() => { setPreviewUrl(null); setPreviewName(""); setPreviewType(null); }}>{Icons.x}</button>
              <div className="vorp-title">{previewName}</div>
              <div style={{ flex: 1, overflow: "auto", borderRadius: 8, background: "var(--glass)", display: "flex", alignItems: "center", justifyContent: "center", minHeight: 200 }}>
                {previewType === "image" && <img src={previewUrl} alt={previewName} style={{ maxWidth: "100%", maxHeight: "70vh", borderRadius: 8 }} />}
                {previewType === "video" && <video src={previewUrl} controls autoPlay style={{ maxWidth: "100%", maxHeight: "70vh", borderRadius: 8 }} />}
                {previewType === "audio" && <audio src={previewUrl} controls autoPlay style={{ width: "100%" }} />}
                {previewType === "pdf" && <iframe src={previewUrl} style={{ width: "100%", height: "70vh", border: "none", borderRadius: 8 }} />}
              </div>
              <div style={{ display: "flex", gap: 8, marginTop: 12, justifyContent: "center" }}>
                <button className="btn btn-primary" onClick={() => downloadBlob(previewUrl, previewName)} style={{ padding: "8px 20px", fontSize: 11 }}>Download</button>
                <button className="btn btn-ghost" onClick={() => { setPreviewUrl(null); setPreviewName(""); setPreviewType(null); }} style={{ padding: "8px 20px", fontSize: 11 }}>Close</button>
              </div>
            </div>
          </div>
        )}

        {/* Dock removed in v0.3.24 — top-right icon row reinstated.
           Reasoning: 4 nav items don't justify a dock; the top-right
           pattern is faster to scan, doesn't steal vertical space,
           and matches Discord/Slack/Linear/Notion. */}

        {splashEl}

        {/* First-run onboarding — modal over main content after signup */}
        {IS_TAURI && user && showOnboarding && (
          <div
            onClick={dismissOnboarding}
            style={{
              position: "fixed", inset: 0, zIndex: 100000,
              background: "rgba(0,0,0,0.65)", backdropFilter: "blur(6px)",
              display: "flex", alignItems: "center", justifyContent: "center",
              padding: 24,
              animation: "vorpOnboardIn 200ms ease-out",
            }}
          >
            <style>{`@keyframes vorpOnboardIn { from { opacity: 0 } to { opacity: 1 } }`}</style>
            <div
              onClick={(e) => e.stopPropagation()}
              style={{
                width: "100%", maxWidth: 460,
                background: "#0d0d0d",
                border: "1px solid rgba(255,255,255,0.08)",
                borderRadius: 14,
                padding: "32px 30px 24px",
                color: "#fff",
                fontFamily: "'Segoe UI Variable', 'Segoe UI', sans-serif",
              }}
            >
              <div style={{ fontSize: 22, fontWeight: 700, letterSpacing: -0.3, marginBottom: 6 }}>
                Welcome to VORP
              </div>
              <div style={{ fontSize: 13, color: "rgba(255,255,255,0.55)", marginBottom: 22, lineHeight: 1.55 }}>
                Three ways to send a file. Pick whichever fits the moment.
              </div>

              {[
                {
                  num: "1",
                  title: "Drop on a contact",
                  body: "Add a friend by username, then drag a file onto them. Direct peer-to-peer, any size.",
                },
                {
                  num: "2",
                  title: "Right-click in File Explorer",
                  body: "Windows shortcut: VORP → Send to Friend, or Create Link to share with anyone.",
                },
                {
                  num: "3",
                  title: "Receive with code",
                  body: "Someone sent you something? Click \"Receive with code\" and paste it.",
                },
              ].map((step) => (
                <div key={step.num} style={{
                  display: "flex", gap: 14, alignItems: "flex-start",
                  padding: "14px 0",
                  borderTop: step.num === "1" ? "1px solid rgba(255,255,255,0.05)" : undefined,
                  borderBottom: "1px solid rgba(255,255,255,0.05)",
                }}>
                  <div style={{
                    width: 26, height: 26, borderRadius: "50%",
                    background: "rgba(255,255,255,0.07)",
                    display: "flex", alignItems: "center", justifyContent: "center",
                    fontSize: 12, fontWeight: 600, color: "rgba(255,255,255,0.8)",
                    flexShrink: 0, marginTop: 1,
                  }}>{step.num}</div>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ fontSize: 13.5, fontWeight: 600, marginBottom: 3 }}>{step.title}</div>
                    <div style={{ fontSize: 12, color: "rgba(255,255,255,0.55)", lineHeight: 1.5 }}>{step.body}</div>
                  </div>
                </div>
              ))}

              <button
                onClick={dismissOnboarding}
                style={{
                  width: "100%", marginTop: 22,
                  padding: "11px 14px",
                  background: "#fff", color: "#000",
                  border: "none", borderRadius: 8,
                  fontSize: 13, fontWeight: 600,
                  cursor: "pointer",
                }}
              >
                Got it
              </button>
            </div>
          </div>
        )}

        {/* Post-update notes popup — fires once on first launch after
            the auto-updater swaps in a newer binary. localStorage flag
            (vorp_last_seen_version) ensures the same notes never appear
            twice. Dismissing closes for this version only; next upgrade
            will re-trigger with new notes. */}
        {IS_TAURI && postUpdateNotes && (
          <div
            onClick={() => setPostUpdateNotes(null)}
            style={{
              position: "fixed", inset: 0, zIndex: 100000,
              background: "rgba(12,12,16,0.55)", backdropFilter: "blur(8px)",
              display: "flex", alignItems: "center", justifyContent: "center",
              padding: 24,
              animation: "vorpOnboardIn 200ms ease-out",
            }}
          >
            <div
              onClick={(e) => e.stopPropagation()}
              style={{
                width: "100%", maxWidth: 480, maxHeight: "80vh",
                background: "var(--v-bg-2, #1c1c20)",
                border: "1px solid var(--v-line, rgba(255,255,255,0.10))",
                borderRadius: 14,
                padding: "26px 28px 22px",
                color: "#fff",
                display: "flex", flexDirection: "column",
                fontFamily: "'Segoe UI Variable', 'Segoe UI', sans-serif",
              }}
            >
              <div style={{ fontSize: 20, fontWeight: 700, letterSpacing: -0.3, marginBottom: 4 }}>
                Updated to v{postUpdateNotes.version}
              </div>
              <div style={{ fontSize: 12, color: "rgba(255,255,255,0.55)", marginBottom: 16 }}>
                What's new in this release.
              </div>
              <div
                style={{
                  flex: 1, overflowY: "auto",
                  paddingRight: 8,
                  borderTop: "1px solid rgba(255,255,255,0.05)",
                  borderBottom: "1px solid rgba(255,255,255,0.05)",
                  padding: "12px 8px 12px 0",
                  marginBottom: 16,
                }}
              >
                {renderReleaseNotes(postUpdateNotes.body)}
              </div>
              <button
                onClick={() => setPostUpdateNotes(null)}
                style={{
                  width: "100%", padding: "11px 14px",
                  background: "#fff", color: "#000",
                  border: "none", borderRadius: 8,
                  fontSize: 13, fontWeight: 600,
                  cursor: "pointer",
                }}
              >
                Got it
              </button>
            </div>
          </div>
        )}

        {/* Changelog modal — opened from Settings → SOFTWARE →
            "What's new". Lists up to 30 most recent releases with
            version, date, and notes. Loaded lazily on open + cached
            for the session. */}
        {changelogOpen && (
          <div
            onClick={() => setChangelogOpen(false)}
            style={{
              position: "fixed", inset: 0, zIndex: 100000,
              background: "rgba(0,0,0,0.65)", backdropFilter: "blur(6px)",
              display: "flex", alignItems: "center", justifyContent: "center",
              padding: 24,
              animation: "vorpOnboardIn 200ms ease-out",
            }}
          >
            <div
              onClick={(e) => e.stopPropagation()}
              style={{
                width: "100%", maxWidth: 560, maxHeight: "85vh",
                background: "#0d0d0d",
                border: "1px solid rgba(255,255,255,0.08)",
                borderRadius: 14,
                padding: "26px 28px 22px",
                color: "#fff",
                display: "flex", flexDirection: "column",
                fontFamily: "'Segoe UI Variable', 'Segoe UI', sans-serif",
              }}
            >
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 18 }}>
                <div>
                  <div style={{ fontSize: 20, fontWeight: 700, letterSpacing: -0.3 }}>What's new</div>
                  <div style={{ fontSize: 12, color: "rgba(255,255,255,0.55)", marginTop: 2 }}>Recent release notes.</div>
                </div>
                <button
                  onClick={() => setChangelogOpen(false)}
                  aria-label="Close"
                  style={{
                    background: "transparent", border: "none", color: "rgba(255,255,255,0.6)",
                    fontSize: 18, cursor: "pointer", padding: 4,
                  }}
                >×</button>
              </div>
              <div style={{ flex: 1, overflowY: "auto", paddingRight: 8 }}>
                {changelogLoading && (
                  <div style={{ fontSize: 12, color: "rgba(255,255,255,0.55)", padding: "20px 0" }}>Loading…</div>
                )}
                {changelogError && !changelogLoading && (
                  <div style={{ fontSize: 12, color: "#ff7a7a", padding: "20px 0" }}>
                    Couldn't load: {changelogError}
                  </div>
                )}
                {!changelogLoading && !changelogError && changelog && changelog.length === 0 && (
                  <div style={{ fontSize: 12, color: "rgba(255,255,255,0.55)", padding: "20px 0" }}>
                    No releases yet.
                  </div>
                )}
                {changelog && changelog.slice(0, 2).map((r) => {
                  const date = r.publishedAt ? new Date(r.publishedAt).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" }) : "";
                  const isCurrent = r.tag === `v${appVersion}`;
                  return (
                    <div key={r.tag} style={{
                      padding: "16px 0",
                      borderTop: "1px solid rgba(255,255,255,0.05)",
                    }}>
                      <div style={{ display: "flex", alignItems: "baseline", gap: 8, marginBottom: 6 }}>
                        <span style={{ fontSize: 14, fontWeight: 600 }}>{r.tag}</span>
                        {isCurrent && (
                          <span style={{
                            fontSize: 10, color: "var(--accent)", fontWeight: 600,
                            border: "1px solid var(--accent)", borderRadius: 999,
                            padding: "1px 6px", textTransform: "uppercase", letterSpacing: 0.4,
                          }}>Current</span>
                        )}
                        {date && <span style={{ fontSize: 11, color: "rgba(255,255,255,0.45)" }}>{date}</span>}
                      </div>
                      {r.body && (
                        <div>{renderReleaseNotes(r.body)}</div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          </div>
        )}

        {/* v0.8.15: auto-update is fully silent end-to-end now —
            background download mid-session, quiet install on the next
            launch. No UI on this side. */}

        {/* Transfer log modal — the diagnostics surface for the
            reliability pass. Lists every send/receive attempt with its
            path, stage, and failure reason, plus a copy button so the
            user can paste a failing run to us. */}
        {transferLogOpen && (
          <div
            onClick={() => setTransferLogOpen(false)}
            style={{
              position: "fixed", inset: 0, zIndex: 100000,
              background: "rgba(0,0,0,0.65)", backdropFilter: "blur(6px)",
              display: "flex", alignItems: "center", justifyContent: "center",
              padding: 24,
              animation: "vorpOnboardIn 200ms ease-out",
            }}
          >
            <div
              onClick={(e) => e.stopPropagation()}
              style={{
                width: "100%", maxWidth: 620, maxHeight: "85vh",
                background: "#0d0d0d",
                border: "1px solid rgba(255,255,255,0.08)",
                borderRadius: 14,
                padding: "22px 24px 20px",
                color: "#fff",
                display: "flex", flexDirection: "column",
                fontFamily: "'Segoe UI Variable', 'Segoe UI', sans-serif",
              }}
            >
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 14 }}>
                <div>
                  <div style={{ fontSize: 18, fontWeight: 700 }}>Transfer log</div>
                  <div style={{ fontSize: 11, color: "rgba(255,255,255,0.5)", marginTop: 2 }}>Most recent first. Copy this if a transfer failed.</div>
                </div>
                <div style={{ display: "flex", gap: 8 }}>
                  <button
                    className="btn btn-ghost"
                    style={{ fontSize: 12 }}
                    onClick={async () => {
                      try {
                        const text = formatTransferLog();
                        try {
                          const { invoke } = await import("@tauri-apps/api/core");
                          await invoke("write_clipboard", { text });
                        } catch {
                          await navigator.clipboard.writeText(text);
                        }
                        setTransferLogCopied(true);
                        setTimeout(() => setTransferLogCopied(false), 2000);
                      } catch {}
                    }}
                  >
                    {transferLogCopied ? "Copied" : "Copy"}
                  </button>
                  <button
                    className="btn btn-ghost"
                    style={{ fontSize: 12 }}
                    onClick={() => clearTransferLog()}
                  >
                    Clear
                  </button>
                  <button
                    className="btn btn-ghost"
                    style={{ fontSize: 12 }}
                    title="Copy the predictor measurement log to clipboard, sanitized (no filenames, hashed recipient ids, rounded timestamps). Safe to share."
                    onClick={async () => {
                      const s = predictorSummary();
                      console.log("[predictor-export]", s);
                      const json = exportSanitizedJson();
                      // WebView2 silently no-ops on synthetic anchor downloads,
                      // so use the same write_clipboard invoke the transfer-log
                      // Copy button uses. navigator.clipboard is the fallback.
                      try {
                        const { invoke } = await import("@tauri-apps/api/core");
                        await invoke("write_clipboard", { text: json });
                      } catch {
                        try { await navigator.clipboard.writeText(json); } catch {}
                      }
                      setPredictorExportCopied(true);
                      setTimeout(() => setPredictorExportCopied(false), 2000);
                    }}
                  >
                    {predictorExportCopied ? "Copied" : "Export predictor data"}
                  </button>
                  <button
                    onClick={() => setTransferLogOpen(false)}
                    aria-label="Close"
                    style={{ background: "transparent", border: "none", color: "rgba(255,255,255,0.6)", fontSize: 18, cursor: "pointer", padding: 4 }}
                  >×</button>
                </div>
              </div>
              <div style={{ flex: 1, overflowY: "auto" }}>
                {transferLog.length === 0 ? (
                  <div style={{ fontSize: 12, color: "rgba(255,255,255,0.5)", padding: "24px 0", textAlign: "center" }}>
                    No transfers yet. Send or receive a file and it'll show up here.
                  </div>
                ) : (
                  transferLog.map(e => {
                    const color = e.status === "delivered" ? "#4ade80" : e.status === "failed" ? "#f87171" : "rgba(255,255,255,0.6)";
                    const dur = e.endedTs ? `${((e.endedTs - e.ts) / 1000).toFixed(1)}s` : "in progress";
                    return (
                      <div key={e.id} style={{ padding: "10px 0", borderTop: "1px solid rgba(255,255,255,0.05)" }}>
                        <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12.5 }}>
                          <span style={{ color, fontSize: 14 }}>{e.direction === "send" ? "→" : "←"}</span>
                          <span style={{ fontWeight: 600, flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{e.fileName}</span>
                          <span style={{ fontSize: 11, color: "rgba(255,255,255,0.4)" }}>{formatSize(e.fileSize)}</span>
                        </div>
                        <div style={{ fontSize: 11, color: "rgba(255,255,255,0.5)", marginTop: 3, display: "flex", gap: 8, flexWrap: "wrap" }}>
                          <span>{e.direction === "send" ? "to" : "from"} {e.peer}</span>
                          <span>·</span>
                          <span style={{ color: "rgba(255,255,255,0.4)" }}>{e.path}</span>
                          <span>·</span>
                          <span style={{ color }}>{e.stage}</span>
                          <span>·</span>
                          <span>{dur}</span>
                        </div>
                        {e.reason && (
                          <div style={{ fontSize: 11, color: e.status === "failed" ? "#f87171" : "rgba(255,255,255,0.4)", marginTop: 3, wordBreak: "break-word" }}>
                            {e.status === "failed" ? e.reason : `note: ${e.reason}`}
                          </div>
                        )}
                      </div>
                    );
                  })
                )}
              </div>
            </div>
          </div>
        )}

        {/* Predictor metrics — the readout that decides whether eager
            pre-staging and recipient prediction earn their keep. Computed
            live from the predictor log (subscribed via predictorEvents). */}
        {predictorMetricsOpen && (() => {
          const ps = predictorSummary();
          const fmtMs = (v: number | null) => v === null ? "—" : `${Math.round(v)} ms`;
          const fmtPct = (v: number | null) => v === null ? "—" : `${(v * 100).toFixed(1)}%`;
          const win = ps.latencyDeltaMs;
          const winColor = win === null ? "rgba(255,255,255,0.5)" : win > 0 ? "#4ade80" : "#f87171";
          const Row = ({ label, value, hint, color }: { label: string; value: string; hint?: string; color?: string }) => (
            <div style={{ padding: "11px 0", borderTop: "1px solid rgba(255,255,255,0.06)" }}>
              <div style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between", gap: 12 }}>
                <span style={{ fontSize: 12.5, color: "rgba(255,255,255,0.7)" }}>{label}</span>
                <span style={{ fontSize: 14, fontWeight: 700, color: color || "#fff", fontVariantNumeric: "tabular-nums" }}>{value}</span>
              </div>
              {hint && <div style={{ fontSize: 10.5, color: "rgba(255,255,255,0.4)", marginTop: 3 }}>{hint}</div>}
            </div>
          );
          return (
            <div
              onClick={() => setPredictorMetricsOpen(false)}
              style={{
                position: "fixed", inset: 0, zIndex: 100000,
                background: "rgba(0,0,0,0.65)", backdropFilter: "blur(6px)",
                display: "flex", alignItems: "center", justifyContent: "center",
                padding: 24, animation: "vorpOnboardIn 200ms ease-out",
              }}
            >
              <div
                onClick={(e) => e.stopPropagation()}
                style={{
                  width: "100%", maxWidth: 560, maxHeight: "85vh",
                  background: "#0d0d0d", border: "1px solid rgba(255,255,255,0.08)",
                  borderRadius: 14, padding: "22px 24px 20px", color: "#fff",
                  display: "flex", flexDirection: "column",
                  fontFamily: "'Segoe UI Variable', 'Segoe UI', sans-serif",
                }}
              >
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 8 }}>
                  <div>
                    <div style={{ fontSize: 18, fontWeight: 700 }}>Predictor metrics</div>
                    <div style={{ fontSize: 11, color: "rgba(255,255,255,0.5)", marginTop: 2 }}>
                      Live from {predictorEvents.length} logged event{predictorEvents.length === 1 ? "" : "s"}. The hold-out gate keeps {Math.round(0.05 * 100)}% of guesses un-staged as the baseline.
                    </div>
                  </div>
                  <button
                    onClick={() => setPredictorMetricsOpen(false)}
                    aria-label="Close"
                    style={{ background: "transparent", border: "none", color: "rgba(255,255,255,0.6)", fontSize: 18, cursor: "pointer", padding: 4 }}
                  >×</button>
                </div>
                <div style={{ flex: 1, overflowY: "auto" }}>
                  {/* Headline verdict: the causal pre-staging win. */}
                  <div style={{ background: "rgba(255,255,255,0.03)", borderRadius: 10, padding: "14px 16px", margin: "8px 0 4px" }}>
                    <div style={{ fontSize: 11, color: "rgba(255,255,255,0.5)", textTransform: "uppercase", letterSpacing: 0.5 }}>Causal pre-staging win</div>
                    <div style={{ fontSize: 28, fontWeight: 800, color: winColor, marginTop: 4, fontVariantNumeric: "tabular-nums" }}>
                      {win === null ? "not enough data" : `${win > 0 ? "−" : "+"}${Math.abs(Math.round(win))} ms`}
                    </div>
                    <div style={{ fontSize: 11, color: "rgba(255,255,255,0.45)", marginTop: 4 }}>
                      {win === null
                        ? "Needs at least one timed armed release AND one timed held-out release to compare."
                        : win > 0
                          ? `Armed (pre-staged) sends complete ${Math.round(win)} ms faster than held-out ones.`
                          : `Armed sends are ${Math.abs(Math.round(win))} ms SLOWER — pre-staging is not helping.`}
                    </div>
                  </div>

                  <Row label="Apparent latency — armed (pre-staged)" value={fmtMs(ps.avgMsArmed)} color="#4ade80" />
                  <Row label="Apparent latency — held out (baseline)" value={fmtMs(ps.avgMsHeld)} />
                  <Row label="Tail latency p90 — armed / held" value={`${fmtMs(ps.p90MsArmed)} / ${fmtMs(ps.p90MsHeld)}`}
                    hint={ps.latencyDeltaP90Ms === null
                      ? "The mean can be swallowed by one outlier; the tail is what sends feel like on a bad day."
                      : `Tail win: ${ps.latencyDeltaP90Ms > 0 ? "−" : "+"}${Math.abs(Math.round(ps.latencyDeltaP90Ms))} ms at p90.`} />
                  <Row label="Hit rate" value={fmtPct(ps.hitRate)} hint="Share of real sends the predictor had already foreseen." />
                  <Row label="Wasted-byte ratio" value={fmtPct(ps.wasteRatio)}
                    color={ps.wasteRatio !== null && ps.wasteRatio > 0.5 ? "#f87171" : undefined}
                    hint="Pre-staged bytes that never matched a real send (upper bound on wasted bandwidth)." />
                  <Row label="Recipient-prediction accuracy" value={ps.recipientAccuracy === null ? "—" : `${fmtPct(ps.recipientAccuracy)}  (${ps.recipientCorrect}/${ps.recipientGuesses})`}
                    hint="Decides whether the who-predictor (ONNX/classifier) earns its place vs. recipient-agnostic prestaging." />

                  <div style={{ fontSize: 11, color: "rgba(255,255,255,0.45)", marginTop: 14, marginBottom: 4, textTransform: "uppercase", letterSpacing: 0.5 }}>Raw counts</div>
                  <Row label="Predictions (armed / held)" value={`${ps.predictions}  (${ps.armed} / ${ps.heldOut})`} />
                  <Row label="Real sends (covered armed / held)" value={`${ps.releases}  (${ps.releasedArmed} / ${ps.releasedHeld})`} />
                  <Row label="Bytes pre-staged (released / orphan)" value={`${formatSize(ps.bytesPrestaged)}  (${formatSize(ps.bytesPrestagedReleased)} / ${formatSize(ps.bytesPrestagedOrphan)})`} />
                  <Row label="Bytes evicted" value={formatSize(ps.bytesEvicted)} />
                </div>
              </div>
            </div>
          );
        })()}

        {/* Offline banner — shown on top of everything when there's no network */}
        {!isOnline && (
          <div style={{
            position: "fixed", bottom: 20, left: "50%", transform: "translateX(-50%)",
            zIndex: 10000, background: "rgba(20,20,20,0.96)",
            border: "1px solid rgba(255,255,255,0.1)", borderRadius: 10,
            padding: "10px 16px", fontSize: 12.5, color: "#fff",
            display: "flex", alignItems: "center", gap: 10,
            boxShadow: "0 8px 24px rgba(0,0,0,0.4)",
          }}>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none">
              <path d="M1 1l22 22M8.5 16.5a5 5 0 017 0M5 12.55a11 11 0 014.04-2.68M1.42 9a16 16 0 015.46-3.37M22.58 9a16 16 0 00-5.44-3.39M12 20h.01" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>
            </svg>
            <span>You're offline. Some features will return when the connection is back.</span>
          </div>
        )}

        {/* Profile Modal */}
        {profileModal && (
          <div style={{ position: "fixed", inset: 0, zIndex: 10000, background: "rgba(0,0,0,0.7)", backdropFilter: "blur(8px)", display: "flex", alignItems: "center", justifyContent: "center" }} onClick={() => setProfileModal(null)}>
            <div style={{ background: "rgba(22,22,22,0.97)", border: "1px solid rgba(255,255,255,0.1)", borderRadius: 16, width: 340, maxWidth: "90vw", padding: 28, display: "flex", flexDirection: "column", alignItems: "center", gap: 12 }} onClick={e => e.stopPropagation()}>
              <Avatar url={profileModal.profilePicUrl} name={profileModal.username} size="lg" />
              <div style={{ textAlign: "center" }}>
                <div style={{ fontWeight: 700, fontSize: 18, letterSpacing: 1 }}>{profileModal.username}<span style={{ opacity: 0.4, fontSize: 13, fontWeight: 400 }}>#{profileModal.tag}</span></div>
              </div>
              {profileModal.bio && <p style={{ fontSize: 13, color: "var(--text-muted)", textAlign: "center", margin: 0, lineHeight: 1.5 }}>{profileModal.bio}</p>}
              <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
                <button className="btn btn-primary" style={{ fontSize: 11, padding: "8px 16px" }} onClick={() => { handleSendToFriend(profileModal.userId); setProfileModal(null); }}>Send file</button>
                <button className="btn btn-ghost" style={{ fontSize: 11, padding: "8px 16px", color: "var(--danger)" }} onClick={() => { handleBlockUser(profileModal.userId); setProfileModal(null); }}>Block</button>
                <button className="btn btn-ghost" style={{ fontSize: 11, padding: "8px 16px" }} onClick={() => setProfileModal(null)}>Close</button>
              </div>
            </div>
          </div>
        )}

        {/* Right-click contact menu — fixed at click coordinates,
           closes on any outside click. */}
        {contactMenu && (
          <div
            style={{ position: "fixed", inset: 0, zIndex: 10001 }}
            onClick={() => setContactMenu(null)}
            onContextMenu={(e) => { e.preventDefault(); setContactMenu(null); }}
          >
            <div
              style={{
                position: "absolute",
                top: contactMenu.y, left: contactMenu.x,
                background: "rgba(22,22,22,0.985)",
                border: "1px solid rgba(255,255,255,0.08)",
                borderRadius: 9, padding: 3,
                minWidth: 180,
                boxShadow: "0 14px 48px rgba(0,0,0,0.55)",
                backdropFilter: "blur(12px)",
              }}
              onClick={(e) => e.stopPropagation()}
            >
              <button
                style={{ display: "block", width: "100%", textAlign: "left", padding: "8px 12px", borderRadius: 6, background: "transparent", border: "none", color: "var(--v-fg-1)", fontSize: 13, cursor: "pointer" }}
                onMouseEnter={e => e.currentTarget.style.background = "rgba(255,255,255,0.04)"}
                onMouseLeave={e => e.currentTarget.style.background = "transparent"}
                onClick={() => {
                  if (selectedContact?.friendId === contactMenu.friendId) setSelectedContact(null);
                  handleRemoveFriend(contactMenu.friendId);
                  setContactMenu(null);
                }}
              >Remove from contacts</button>
              <button
                style={{ display: "block", width: "100%", textAlign: "left", padding: "8px 12px", borderRadius: 6, background: "transparent", border: "none", color: "var(--v-danger)", fontSize: 13, cursor: "pointer" }}
                onMouseEnter={e => e.currentTarget.style.background = "rgba(255,107,107,0.08)"}
                onMouseLeave={e => e.currentTarget.style.background = "transparent"}
                onClick={() => {
                  if (selectedContact?.friendId === contactMenu.friendId) setSelectedContact(null);
                  handleBlockUser(contactMenu.friendId);
                  setContactMenu(null);
                }}
              >Block {contactMenu.username}</button>
            </div>
          </div>
        )}


{/* Connections moved out of a popover — now a right-panel
            view (see view === "connections" branch above). */}

        {/* P2P toast — first send only */}
        {p2pToast && (
          <div style={{ position: "fixed", bottom: 24, right: 24, background: "rgba(22,22,22,0.96)", border: "1px solid rgba(255,255,255,0.08)", borderRadius: 10, padding: "10px 16px", fontSize: 12, color: "var(--text-muted)", maxWidth: 280, zIndex: 9999, animation: "slideUp 0.2s ease", lineHeight: 1.5 }}>
            This is peer-to-peer. Your file never touches our server.
          </div>
        )}

        {/* Generic action toast (downloads, save-to-vault prompts, etc.) */}
        {toastMsg && (
          <div style={{ position: "fixed", bottom: p2pToast ? 80 : 24, right: 24, background: "rgba(22,22,22,0.96)", border: "1px solid rgba(255,255,255,0.1)", borderRadius: 10, padding: "10px 14px", fontSize: 12, color: "#eee", maxWidth: 360, zIndex: 9999, animation: "slideUp 0.2s ease", lineHeight: 1.5, display: "flex", alignItems: "center", gap: 10 }}>
            {!toastAction && (
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" style={{ flexShrink: 0 }}><path d="M20 6L9 17L4 12" stroke="#22c55e" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"/></svg>
            )}
            <span style={{ flex: 1 }}>{toastMsg}</span>
            {toastAction && (
              <div style={{ display: "flex", gap: 6, flexShrink: 0 }}>
                <button
                  onClick={async () => {
                    const fn = toastAction;
                    dismissToast();
                    try { await fn(); } catch {}
                  }}
                  title="Save to your VORP folder"
                  style={{ background: "#22c55e", border: "none", borderRadius: 3, width: 26, height: 26, display: "flex", alignItems: "center", justifyContent: "center", cursor: "pointer", padding: 0 }}
                >
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none"><path d="M20 6L9 17L4 12" stroke="#111" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round"/></svg>
                </button>
                <button
                  onClick={dismissToast}
                  title="Don't save"
                  style={{ background: "rgba(255,255,255,0.08)", border: "1px solid rgba(255,255,255,0.12)", borderRadius: 3, width: 26, height: 26, display: "flex", alignItems: "center", justifyContent: "center", cursor: "pointer", padding: 0 }}
                >
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none"><path d="M18 6L6 18M6 6L18 18" stroke="#eee" strokeWidth="2" strokeLinecap="round"/></svg>
                </button>
              </div>
            )}
          </div>
        )}

        {/* First-run guide removed — replaced by welcome card in dashboard */}

        {createPortal(
          <WorkspacePanel
            open={workspacesOpen}
            onClose={() => setWorkspacesOpen(false)}
            api={api}
            me={{ userId: user?.userId || "", username: user?.username || "" }}
            friends={friends.filter(f => f.status === "accepted").map(f => ({ friendId: f.friendId, username: f.username }))}
            actions={{
              pickFile: async () => {
                const { open } = await import("@tauri-apps/plugin-dialog");
                const picked = await open({ multiple: false, directory: false });
                return typeof picked === "string" ? picked : null;
              },
              fileSize: async (path) => (await import("@tauri-apps/api/core")).invoke<number>("get_file_size", { path }),
              readBytes: async (path) => {
                const { invoke } = await import("@tauri-apps/api/core");
                const bytes: number[] = await invoke("read_file_bytes", { path });
                return new Uint8Array(bytes);
              },
              saveText: async (name, content) => {
                const { invoke } = await import("@tauri-apps/api/core");
                return invoke<string>("save_received_file", { fileName: name, data: Array.from(new TextEncoder().encode(content)) });
              },
              openPath: async (path) => {
                // open_path returns "opened" or "revealed" (programs and
                // scripts are shown in their folder, never run), and refuses
                // paths outside the VORP folder / files the user picked.
                let result: string | undefined;
                try {
                  result = await (await import("@tauri-apps/api/core")).invoke<string>("open_path", { path });
                } catch (e) {
                  const m = String((e as any)?.message ?? e);
                  // Missing file: let the panel say it hasn't arrived yet.
                  if (/not found/i.test(m)) throw e;
                  showToast("VORP can only open files in your VORP folder or files you picked yourself.");
                  return;
                }
                if (result === "revealed") showToast("Shown in its folder. VORP only opens photos, videos, music and documents directly.");
              },
              receiveFolder: async () => (await import("@tauri-apps/api/core")).invoke<string>("get_receive_folder"),
              // Same path as right-click Send to Friend: big files stay on disk
              // and stream from sourcePath.
              sendPath: async (friendId, path) => {
                const { invoke } = await import("@tauri-apps/api/core");
                const name = path.split(/[/\\]/).pop() || "file";
                const size = await invoke<number>("get_file_size", { path });
                let file: File;
                if (size > 100 * 1024 * 1024) {
                  file = new File([], name);
                  Object.defineProperty(file, "size", { value: size, configurable: true, writable: false });
                } else {
                  const bytes: number[] = await invoke("read_file_bytes", { path });
                  file = new File([new Uint8Array(bytes)], name);
                }
                const outcome = await sendFileToFriendRef.current(friendId, file, { sourcePath: path });
                return outcome === "outbox" ? "queued" : "sent";
              },
            }}
          />,
          document.body
        )}

        {updateReady && createPortal(
          <div style={{ position: "fixed", left: 16, bottom: 16, zIndex: 1000, display: "flex", alignItems: "center", gap: 10, padding: "8px 10px 8px 14px", background: "#141416", border: "1px solid var(--glass-border)", borderRadius: 10, boxShadow: "var(--shadow-lg)", color: "var(--text)", fontSize: 12.5 }}>
            <span>{updateRequired ? "Important update ready" : `VORP ${updateReady} is ready`}</span>
            <button
              onClick={() => { applyReadyUpdate(); }}
              style={{ padding: "6px 12px", fontSize: 12, fontWeight: 600, borderRadius: 7, cursor: "pointer", background: "#f0f0f0", color: "#111", border: "none", fontFamily: "inherit" }}
            >Restart to update</button>
          </div>,
          document.body
        )}

        {/* Shared terminal: control card, start dialog and invite popup.
            The terminal itself is a real terminal window on each desktop. */}
        {createPortal(
          <TermSessionPanel
            deps={{
              ws: () => flowWsRef.current,
              addHandler: (h) => { flowRtcHandlersRef.current.add(h); },
              removeHandler: (h) => { flowRtcHandlersRef.current.delete(h); },
              iceServers: () => getIceServersSync(),
              refreshIce: () => ensureFreshTurn(),
              me: () => ({ userId: user?.userId || "", username: user?.username || "" }),
            }}
            friends={friends.filter(f => f.status === "accepted").map(f => ({ friendId: f.friendId, username: f.username }))}
            invite={termInvite}
            onClearInvite={() => setTermInvite(null)}
          />,
          document.body
        )}
      </div>
    );
  }

  // =============================================
  // TAURI AUTH SCREEN (desktop app, not logged in)
  // =============================================
  if (IS_TAURI) {
    const tauriAuthMode = authMode || "signin";
    return (
      <div className="app-root is-tauri">
        {/* Title bar — same minimize/maximize/close set as the signed-in
            app. Without this the auth screen had no chrome at all, so
            after logout the user had no way to minimize or close VORP
            (the system decorations are disabled via tauri.conf.json). */}
        <div className="tauri-titlebar" data-tauri-drag-region>
          <div className="tauri-titlebar-controls">
            <button
              className="tauri-titlebar-btn"
              aria-label="Minimize"
              onClick={() => tauriWindowPromise?.then(m => m.getCurrentWindow().minimize())}
            >
              <svg width="10" height="10" viewBox="0 0 10 10"><rect x="0" y="4.5" width="10" height="1" fill="currentColor"/></svg>
            </button>
            <button
              className="tauri-titlebar-btn"
              aria-label="Maximize"
              onClick={() => tauriWindowPromise?.then(m => m.getCurrentWindow().toggleMaximize())}
            >
              <svg width="10" height="10" viewBox="0 0 10 10"><rect x="0.5" y="0.5" width="9" height="9" stroke="currentColor" strokeWidth="1" fill="none"/></svg>
            </button>
            <button
              className="tauri-titlebar-btn tauri-close"
              aria-label="Close"
              onClick={() => tauriWindowPromise?.then(m => m.getCurrentWindow().close())}
            >
              <svg width="10" height="10" viewBox="0 0 10 10"><path d="M1 1l8 8M9 1l-8 8" stroke="currentColor" strokeWidth="1" fill="none"/></svg>
            </button>
          </div>
        </div>
        <div className="tauri-auth-screen">
          {/* Inline keyframes so we don't need a CSS file roundtrip for
              the auth animation pass. Card slides up + fades in,
              fields stagger, submit button has a subtle press feedback. */}
          <style>{`
            @keyframes vorpAuthCardIn {
              from { opacity: 0; transform: translateY(14px) scale(0.985); }
              to   { opacity: 1; transform: translateY(0) scale(1); }
            }
            @keyframes vorpAuthFieldIn {
              from { opacity: 0; transform: translateY(8px); }
              to   { opacity: 1; transform: translateY(0); }
            }
            .vorp-auth-card-animated { animation: vorpAuthCardIn 380ms cubic-bezier(0.22, 1, 0.36, 1) both; }
            .vorp-auth-field-animated { animation: vorpAuthFieldIn 320ms cubic-bezier(0.22, 1, 0.36, 1) both; }
            .tauri-auth-card .auth-input {
              transition: border-color 180ms ease, background 180ms ease, box-shadow 220ms ease;
            }
            .tauri-auth-card .auth-input:focus {
              box-shadow: 0 0 0 3px rgba(255, 255, 255, 0.12);
            }
            .tauri-auth-card .auth-submit {
              transition: transform 120ms ease, background 180ms ease, box-shadow 220ms ease;
            }
            .tauri-auth-card .auth-submit:not(:disabled):hover {
              transform: translateY(-1px);
              box-shadow: 0 6px 22px rgba(255, 255, 255, 0.14);
            }
            .tauri-auth-card .auth-submit:not(:disabled):active {
              transform: translateY(0);
            }
            .tauri-auth-card .auth-switch-btn {
              transition: color 180ms ease;
            }
          `}</style>
          <div className="tauri-auth-card vorp-auth-card-animated">
            <div className="auth-brand">VORP</div>
            <h2 className="auth-title">
              {twoFactorPending ? "Two-Factor Authentication"
                : tauriAuthMode === "register" ? (registerStep === "request" ? "Verify Email" : "Create Account")
                : authOtpMode === "login" ? "Sign In With Code"
                : authOtpMode === "reset" ? "Reset Password"
                : "Sign In"}
            </h2>
            {twoFactorPending ? (
              <form className="auth-form" onSubmit={handleVerifyTwoFactor}>
                <div className="auth-field vorp-auth-field-animated" style={{ animationDelay: "60ms" }}>
                  <label className="auth-label">{useBackupCode ? "BACKUP CODE" : "6-DIGIT CODE"}</label>
                  <input
                    className="auth-input"
                    type="text"
                    inputMode={useBackupCode ? "text" : "numeric"}
                    pattern={useBackupCode ? undefined : "[0-9]*"}
                    maxLength={useBackupCode ? 11 : 6}
                    placeholder={useBackupCode ? "XXXXX-XXXXX" : "123456"}
                    value={twoFactorCode}
                    onChange={(e) => setTwoFactorCode(useBackupCode ? e.target.value.toUpperCase().replace(/[^A-F0-9-]/g, "").slice(0, 11) : e.target.value.replace(/\D/g, "").slice(0, 6))}
                    autoComplete="one-time-code"
                    autoFocus
                    style={{ letterSpacing: "8px", fontSize: 18, textAlign: "center" }}
                  />
                </div>
                {authError && <p className="auth-error" style={{ animation: "vorpAuthFieldIn 220ms ease both" }}>{authError}</p>}
                <button className="btn btn-primary auth-submit vorp-auth-field-animated" style={{ width: "100%", animationDelay: "180ms" }} type="submit" disabled={authLoading}>
                  {authLoading ? <div className="spinner" style={{ width: 16, height: 16, borderWidth: 2, margin: "0 auto" }} /> : "Verify"}
                </button>
                <p className="auth-switch vorp-auth-field-animated" style={{ animationDelay: "220ms", marginBottom: 0 }}>
                  <button type="button" className="auth-switch-btn" onClick={() => { setUseBackupCode(b => !b); setTwoFactorCode(""); setAuthError(""); }}>
                    {useBackupCode ? "Use an authenticator code instead" : "Use a backup code instead"}
                  </button>
                </p>
                <p className="auth-switch vorp-auth-field-animated" style={{ animationDelay: "260ms" }}>
                  <button type="button" className="auth-switch-btn" onClick={() => { setTwoFactorPending(null); setTwoFactorCode(""); setUseBackupCode(false); setAuthError(""); }}>← Cancel</button>
                </p>
              </form>
            ) : tauriAuthMode === "signin" && authOtpMode ? (
              <form className="auth-form" onSubmit={otpCodeSent ? handleOtpVerify : (e) => { e.preventDefault(); handleOtpRequest(); }}>
                <div className="auth-field vorp-auth-field-animated" style={{ animationDelay: "60ms" }}>
                  <label className="auth-label">EMAIL</label>
                  <input className="auth-input" type="email" placeholder="you@example.com" value={authEmail} onChange={(e) => setAuthEmail(e.target.value)} autoComplete="email" autoFocus disabled={otpCodeSent} />
                </div>
                {otpCodeSent && (
                  <div className="auth-field vorp-auth-field-animated" style={{ animationDelay: "120ms" }}>
                    <label className="auth-label">6-DIGIT CODE</label>
                    <input className="auth-input" type="text" inputMode="numeric" pattern="[0-9]*" maxLength={6} placeholder="123456" value={authOtp} onChange={(e) => setAuthOtp(e.target.value.replace(/\D/g, "").slice(0, 6))} autoComplete="one-time-code" autoFocus style={{ letterSpacing: "8px", fontSize: 18, textAlign: "center" }} />
                  </div>
                )}
                {otpCodeSent && authOtpMode === "reset" && (
                  <div className="auth-field vorp-auth-field-animated" style={{ animationDelay: "180ms" }}>
                    <label className="auth-label">NEW PASSWORD</label>
                    <input className="auth-input" type="password" placeholder="Min. 8 characters" value={authPassword} onChange={(e) => setAuthPassword(e.target.value)} autoComplete="new-password" />
                  </div>
                )}
                {authError && <p className="auth-error" style={{ animation: "vorpAuthFieldIn 220ms ease both" }}>{authError}</p>}
                <button className="btn btn-primary auth-submit vorp-auth-field-animated" style={{ width: "100%", animationDelay: "240ms" }} type="submit" disabled={authLoading || (!otpCodeSent && !authEmail)}>
                  {authLoading ? <div className="spinner" style={{ width: 16, height: 16, borderWidth: 2, margin: "0 auto" }} />
                    : !otpCodeSent ? "Send Code"
                    : authOtpMode === "login" ? "Sign In"
                    : "Reset Password"}
                </button>
                {otpCodeSent && (
                  <p className="auth-switch vorp-auth-field-animated" style={{ animationDelay: "280ms", marginBottom: 0 }}>
                    Didn't get it? <button type="button" className="auth-switch-btn" onClick={handleOtpRequest} disabled={authLoading}>Resend code</button>
                  </p>
                )}
                <p className="auth-switch vorp-auth-field-animated" style={{ animationDelay: "300ms" }}>
                  <button type="button" className="auth-switch-btn" onClick={() => { setAuthOtpMode(null); setOtpCodeSent(false); setAuthOtp(""); setAuthError(""); }}>← Back to password sign in</button>
                </p>
              </form>
            ) : (
            <form className="auth-form" onSubmit={(e) => { if (!authMode) setAuthMode(tauriAuthMode); handleAuth(e); }}>
              <div className="auth-field vorp-auth-field-animated" style={{ animationDelay: "60ms" }}>
                <label className="auth-label">EMAIL</label>
                <input className="auth-input" type="email" placeholder="you@example.com" value={authEmail} onChange={(e) => setAuthEmail(e.target.value)} autoComplete="email" autoFocus={!(tauriAuthMode === "register" && registerStep === "verify")} disabled={tauriAuthMode === "register" && registerStep === "verify"} />
              </div>
              {tauriAuthMode === "register" && registerStep === "verify" && (
                <div className="auth-field vorp-auth-field-animated" style={{ animationDelay: "100ms" }}>
                  <label className="auth-label">6-DIGIT CODE</label>
                  <input className="auth-input" type="text" inputMode="numeric" pattern="[0-9]*" maxLength={6} placeholder="123456" value={authOtp} onChange={(e) => setAuthOtp(e.target.value.replace(/\D/g, "").slice(0, 6))} autoComplete="one-time-code" autoFocus style={{ letterSpacing: "8px", fontSize: 18, textAlign: "center" }} />
                </div>
              )}
              {tauriAuthMode === "register" && registerStep === "verify" && (
                <div className="auth-field vorp-auth-field-animated" style={{ animationDelay: "140ms" }}>
                  <label className="auth-label">USERNAME</label>
                  <input className="auth-input" type="text" placeholder="Choose a username" value={authUsername} onChange={(e) => setAuthUsername(e.target.value.toLowerCase().replace(/[^a-z0-9_]/g, ""))} autoComplete="username" />
                </div>
              )}
              {(tauriAuthMode !== "register" || registerStep === "verify") && (
                <div className="auth-field vorp-auth-field-animated" style={{ animationDelay: tauriAuthMode === "register" ? "180ms" : "120ms" }}>
                  <label className="auth-label">PASSWORD</label>
                  <input className="auth-input" type="password" placeholder={tauriAuthMode === "register" ? "Min. 8 characters" : "Enter password"} value={authPassword} onChange={(e) => setAuthPassword(e.target.value)} autoComplete={tauriAuthMode === "register" ? "new-password" : "current-password"} />
                </div>
              )}
              {authError && <p className="auth-error" style={{ animation: "vorpAuthFieldIn 220ms ease both" }}>{authError}</p>}
              <button className="btn btn-primary auth-submit vorp-auth-field-animated" style={{ width: "100%", animationDelay: tauriAuthMode === "register" ? "240ms" : "180ms" }} type="submit" disabled={authLoading}>
                {authLoading ? <div className="spinner" style={{ width: 16, height: 16, borderWidth: 2, margin: "0 auto" }} />
                  : tauriAuthMode === "register" ? (registerStep === "request" ? "Send Code" : "Create Account")
                  : "Sign In"}
              </button>
              {tauriAuthMode === "register" && registerStep === "verify" && (
                <p className="auth-switch vorp-auth-field-animated" style={{ animationDelay: "260ms", marginBottom: 0 }}>
                  <button type="button" className="auth-switch-btn" onClick={() => { setRegisterStep("request"); setAuthOtp(""); setRegisterToken(""); setAuthError(""); }}>← Use a different email</button>
                </p>
              )}
              {tauriAuthMode === "signin" && (
                <>
                  <button
                    type="button"
                    className="btn btn-ghost auth-submit vorp-auth-field-animated"
                    style={{ width: "100%", marginTop: 6, fontSize: 13, animationDelay: "200ms", border: "1px solid rgba(255,255,255,0.1)" }}
                    onClick={openPasskeyLogin}
                  >
                    Sign in with a passkey
                  </button>
                  <p className="auth-switch vorp-auth-field-animated" style={{ animationDelay: "210ms", marginBottom: 0, display: "flex", justifyContent: "space-between", gap: 8 }}>
                    <button type="button" className="auth-switch-btn" onClick={() => { setAuthOtpMode("login"); setOtpCodeSent(false); setAuthOtp(""); setAuthError(""); }}>Sign in with email code</button>
                    <button type="button" className="auth-switch-btn" onClick={() => { setAuthOtpMode("reset"); setOtpCodeSent(false); setAuthOtp(""); setAuthError(""); }}>Forgot password?</button>
                  </p>
                </>
              )}
              <p className="auth-switch vorp-auth-field-animated" style={{ animationDelay: tauriAuthMode === "register" ? "300ms" : "240ms" }}>
                {tauriAuthMode === "register" ? (
                  <>Already have an account? <button type="button" className="auth-switch-btn" onClick={() => openAuth("signin")}>Sign in</button></>
                ) : (
                  <>Don't have an account? <button type="button" className="auth-switch-btn" onClick={() => openAuth("register")}>Create one</button></>
                )}
              </p>
            </form>
            )}
          </div>
        </div>
      </div>
    );
  }

  // =============================================
  // NOT LOGGED IN (web) — redirect to landing page
  // =============================================
  window.location.href = "/";
  return null;
}

export default App;