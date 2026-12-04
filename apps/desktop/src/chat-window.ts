// Dedicated send/receive chat window.
//
// Spawned by the Rust commands `show_send_chat_window(friend_id)` and
// `show_receive_chat_window(sender_id, transfer_id, file_name, file_size)`.
// One window per (mode × friend) — labels are `chat-send-<friendId>` and
// `chat-receive-<senderId>`. Re-invoking the command for the same label
// focuses the existing window instead of duplicating it (handled Rust-side).
//
// Vanilla TS (no React) on purpose: this window boots alongside the main
// app and we want it to render in tens of ms, not after a full React tree
// + animation library spins up. The card is small enough that hand-rolled
// DOM is shorter than the equivalent JSX.
//
// State flow:
//   - URL params carry the initial snapshot (friend name/email/online,
//     and for receive, file name/size).
//   - Live updates come over Tauri events:
//       send-chat:state    { friendId, phase, pct, msg }
//       receive-chat:state { senderId, transferId, phase, pct, msg }
//   - The main window owns the actual send/receive logic; this window
//     is the UI surface.

import { listen } from "@tauri-apps/api/event";

type Mode = "send" | "receive";
type Phase = "idle" | "sending" | "receiving" | "done" | "error";

interface PageState {
  mode: Mode;
  friendId?: string;
  senderId?: string;
  transferId?: string;
  name: string;
  email: string;
  online: boolean;
  fileName?: string;
  fileSize?: number;
  phase: Phase;
  pct: number;
  msg: string;
}

const root = document.getElementById("root")!;

// Init params arrive via window.__VORP_CHAT_INIT__ (set by Rust
// initialization_script BEFORE this module runs). Falls back to URL
// query params for safety, though we no longer rely on those — the
// query-string approach failed on Tauri 2 because WebviewUrl::App
// treated the entire string as a filename path, producing a 404 and
// a blank white window the user couldn't dismiss (v0.7.26 incident).
const init: Record<string, any> = (window as any).__VORP_CHAT_INIT__ || {};
const params = new URLSearchParams(window.location.search);
function p(key: string): string | null {
  return (init[key] != null ? String(init[key]) : null) ?? params.get(key);
}

const state: PageState = {
  mode: ((p("mode") as Mode) || "send"),
  friendId: p("friendId") || undefined,
  senderId: p("senderId") || undefined,
  transferId: p("transferId") || undefined,
  name: p("name") || "friend",
  email: p("email") || "",
  online: p("online") === "true",
  fileName: p("fileName") || undefined,
  fileSize: p("fileSize") ? Number(p("fileSize")) : undefined,
  phase: (p("mode") === "receive" ? "receiving" : "idle"),
  pct: 0,
  msg: "",
};

function fmtSize(bytes: number): string {
  if (!bytes) return "";
  const k = 1024;
  const units = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return `${(bytes / Math.pow(k, i)).toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

// Deterministic colour per name. Same algorithm as the main app's contact
// avatars so the user sees the same shade in both places.
function colorFromName(s: string): string {
  let hash = 0;
  for (let i = 0; i < s.length; i++) hash = (hash * 31 + s.charCodeAt(i)) | 0;
  const palette = ["#86efac", "#5eead4", "#7dd3fc", "#a5b4fc", "#f0abfc", "#fda4af", "#fdba74", "#bef264"];
  return palette[Math.abs(hash) % palette.length];
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, c =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c] as string)
  );
}

function render() {
  const fill = colorFromName(state.name);
  const initial = (state.name || "?").charAt(0).toUpperCase();
  const presence = state.online ? "Online" : "Offline";
  const presenceDot = state.online ? "#34d399" : "rgba(255,255,255,0.3)";

  // Status line below the presence row.
  let statusLine = "";
  if (state.mode === "send") {
    if (state.phase === "sending") statusLine = state.msg || `Sending ${state.pct}%`;
    else if (state.phase === "done") statusLine = "Sent!";
    else if (state.phase === "error") statusLine = state.msg || "Send failed";
  } else {
    // receive
    if (state.phase === "receiving") {
      statusLine = state.msg || (state.fileName ? `Receiving ${state.fileName}…` : "Receiving…");
    } else if (state.phase === "done") {
      statusLine = state.fileName ? `Got ${state.fileName}` : "Received";
    } else if (state.phase === "error") {
      statusLine = state.msg || "Receive failed";
    }
  }

  const sizeLine = state.fileSize ? fmtSize(state.fileSize) : "";

  root.innerHTML = `
    <div style="
      height: 100vh; display: flex; flex-direction: column; align-items: center;
      padding: 40px 32px 32px; box-sizing: border-box; gap: 12px;
      background: #0a0a0a;
    ">
      <!-- Avatar -->
      <div style="position: relative; width: 180px; height: 180px;">
        ${renderRing(state.phase === "sending" || state.phase === "receiving" ? state.pct : (state.phase === "done" ? 100 : 0))}
        <div style="
          position: absolute; top: 22px; left: 22px;
          width: 136px; height: 136px; border-radius: 50%;
          background: ${fill}; display: flex; align-items: center; justify-content: center;
          color: #0a0a0a; font-size: 56px; font-weight: 600;
        ">${escapeHtml(initial)}</div>
      </div>

      <!-- Name -->
      <div style="font-size: 28px; font-weight: 700; margin-top: 12px;">${escapeHtml(state.name)}</div>

      <!-- Email -->
      ${state.email ? `<div style="font-size: 13px; color: rgba(255,255,255,0.5);">${escapeHtml(state.email)}</div>` : ""}

      <!-- Presence -->
      <div style="display: flex; align-items: center; gap: 6px; line-height: 1;">
        <span style="display:inline-block; width:7px; height:7px; border-radius:50%; background:${presenceDot}; flex-shrink:0;"></span>
        <span style="font-size:12px; color:rgba(255,255,255,0.5);">${presence}</span>
      </div>

      <!-- Status line -->
      ${statusLine ? `<div style="margin-top: 8px; font-size: 13px; color: rgba(255,255,255,0.65); text-align: center;">${escapeHtml(statusLine)}</div>` : ""}

      <!-- File info on receive -->
      ${state.mode === "receive" && state.fileName ? `
        <div style="margin-top: 14px; padding: 12px 16px; border: 1px solid rgba(255,255,255,0.08); border-radius: 10px; max-width: 320px; text-align: center;">
          <div style="font-size: 13px; font-weight: 600; word-break: break-word;">${escapeHtml(state.fileName)}</div>
          ${sizeLine ? `<div style="font-size: 11px; color: rgba(255,255,255,0.45); margin-top: 2px;">${sizeLine}</div>` : ""}
        </div>
      ` : ""}
    </div>
  `;
}

// 36-dot ring around the avatar, filling clockwise from the bottom as
// pct climbs. Mirrors the main app's avatar ring style (no animation
// loop here — the window receives discrete state updates).
function renderRing(pct: number): string {
  const DOT_COUNT = 36;
  const RADIUS = 88;
  const CENTER = 90;
  const litDots = Math.round((Math.max(0, Math.min(100, pct)) / 100) * DOT_COUNT);
  let dots = "";
  for (let i = 0; i < DOT_COUNT; i++) {
    const angleDeg = 90 + (i * 360 / DOT_COUNT);
    const angleRad = angleDeg * Math.PI / 180;
    const cx = CENTER + RADIUS * Math.cos(angleRad);
    const cy = CENTER + RADIUS * Math.sin(angleRad);
    const lit = i < litDots;
    const fill = lit ? "#fff" : "rgba(255,255,255,0.22)";
    dots += `<circle cx="${cx.toFixed(2)}" cy="${cy.toFixed(2)}" r="1.6" fill="${fill}" style="transition: fill 0.15s ease;"/>`;
  }
  return `<svg width="180" height="180" style="position:absolute; top:0; left:0; pointer-events:none;">${dots}</svg>`;
}

render();

// Re-init signal — when Rust focuses an existing window instead of
// spawning a new one, it re-pushes the latest params (e.g. a second
// file from the same sender). We swap into the new payload and
// re-render so the window reflects the current transfer.
listen<Record<string, any>>("chat:reinit", (e) => {
  const p = e.payload || {};
  if (p.mode) state.mode = p.mode;
  if (p.friendId) state.friendId = p.friendId;
  if (p.senderId) state.senderId = p.senderId;
  if (p.transferId) state.transferId = p.transferId;
  if (p.name) state.name = p.name;
  if (typeof p.email === "string") state.email = p.email;
  if (typeof p.online === "boolean") state.online = p.online;
  if (p.fileName) state.fileName = p.fileName;
  if (typeof p.fileSize === "number") state.fileSize = p.fileSize;
  // Reset progress for the new transfer.
  state.phase = state.mode === "receive" ? "receiving" : "sending";
  state.pct = 0;
  state.msg = "";
  render();
}).catch(() => {});

// Live updates from the main window.
(async () => {
  if (state.mode === "send" && state.friendId) {
    await listen<{ friendId: string; phase: Phase; pct: number; msg: string }>("send-chat:state", (e) => {
      if (!e.payload || e.payload.friendId !== state.friendId) return;
      state.phase = e.payload.phase;
      if (typeof e.payload.pct === "number") state.pct = e.payload.pct;
      state.msg = e.payload.msg || "";
      render();
    });
    // Presence — keep the dot live in case the friend's status flips
    // during the send.
    await listen<{ userId: string }>("friend-online", (e) => {
      if (e.payload?.userId === state.friendId) { state.online = true; render(); }
    });
    await listen<{ userId: string }>("friend-offline", (e) => {
      if (e.payload?.userId === state.friendId) { state.online = false; render(); }
    });
  } else if (state.mode === "receive" && state.senderId) {
    await listen<{ senderId: string; transferId?: string; phase: Phase; pct: number; msg: string; fileName?: string; fileSize?: number }>("receive-chat:state", (e) => {
      if (!e.payload || e.payload.senderId !== state.senderId) return;
      // For the receive window we don't filter on transferId — a single
      // window per sender; latest file's state wins.
      state.phase = e.payload.phase;
      if (typeof e.payload.pct === "number") state.pct = e.payload.pct;
      state.msg = e.payload.msg || "";
      if (e.payload.fileName) state.fileName = e.payload.fileName;
      if (typeof e.payload.fileSize === "number") state.fileSize = e.payload.fileSize;
      render();
    });
  }
})();
