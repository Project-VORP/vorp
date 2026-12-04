// Send-progress popup — a tiny standalone webview shown during a
// right-click "Send to Friend". The main app window stays hidden for
// right-click sends (silent flow), so this little card is the only
// visual confirmation that a file is on its way. It listens for
// `send-popup:state` events the main window emits, renders the file +
// recipient + a progress bar, and shows "Sent" before the main window
// auto-hides it ~5s later.
//
// Vanilla TS (no React) on purpose — it's a 130px card, React would be
// dead weight in a second webview that boots at app startup.

import { listen } from "@tauri-apps/api/event";

interface PopupState {
  fileName: string;
  peer: string;
  pct: number;
  phase: "sending" | "done" | "error";
}

const root = document.getElementById("root")!;

function fmtPct(p: number): string {
  return `${Math.max(0, Math.min(100, Math.round(p)))}%`;
}

function render(s: PopupState) {
  const done = s.phase === "done";
  const error = s.phase === "error";
  const accent = error ? "#f87171" : done ? "#4ade80" : "var(--accent, #3b82f6)";
  const statusLine = error
    ? "Couldn't send"
    : done
    ? `Sent to ${s.peer}`
    : `Sending to ${s.peer}`;
  root.innerHTML = `
    <div style="
      box-sizing: border-box;
      width: 100vw; height: 100vh;
      padding: 14px 16px;
      display: flex; flex-direction: column; gap: 10px;
      background: linear-gradient(180deg, rgba(24,24,28,0.98), rgba(16,16,19,0.98));
      border: 1px solid rgba(255,255,255,0.10);
      border-radius: 14px;
      color: #fff;
      box-shadow: 0 12px 32px rgba(0,0,0,0.5);
    ">
      <div style="display:flex; align-items:center; gap:10px; min-width:0;">
        <div style="
          width:30px; height:30px; border-radius:8px; flex-shrink:0;
          background:rgba(255,255,255,0.06); border:1px solid rgba(255,255,255,0.08);
          display:flex; align-items:center; justify-content:center; color:${accent};
        ">
          ${done
            ? '<svg width="16" height="16" viewBox="0 0 24 24" fill="none"><path d="M20 6L9 17l-5-5" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>'
            : error
            ? '<svg width="16" height="16" viewBox="0 0 24 24" fill="none"><path d="M12 8v5M12 16.5v.5" stroke="currentColor" stroke-width="2" stroke-linecap="round"/><circle cx="12" cy="12" r="9" stroke="currentColor" stroke-width="1.6"/></svg>'
            : '<svg width="16" height="16" viewBox="0 0 24 24" fill="none"><path d="M12 19V5M5 12l7-7 7 7" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>'}
        </div>
        <div style="flex:1; min-width:0;">
          <div style="font-size:13px; font-weight:600; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${escapeHtml(s.fileName)}</div>
          <div style="font-size:11px; color:rgba(255,255,255,0.5); margin-top:1px;">${escapeHtml(statusLine)}</div>
        </div>
        ${!done && !error ? `<div style="font-size:11px; color:rgba(255,255,255,0.55); font-variant-numeric:tabular-nums;">${fmtPct(s.pct)}</div>` : ""}
      </div>
      ${!done && !error ? `
      <div style="width:100%; height:4px; background:rgba(255,255,255,0.08); border-radius:2px; overflow:hidden;">
        <div style="width:${fmtPct(s.pct)}; height:100%; background:${accent}; transition:width 200ms ease;"></div>
      </div>` : ""}
    </div>
  `;
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, c => (
    { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c] as string
  ));
}

// Initial neutral state until the first event lands.
render({ fileName: "…", peer: "…", pct: 0, phase: "sending" });

listen<PopupState>("send-popup:state", (e) => {
  if (e.payload) render(e.payload);
});
