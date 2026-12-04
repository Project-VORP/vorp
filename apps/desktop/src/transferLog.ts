// Structured transfer log — the visibility layer for the reliability pass.
//
// Every transfer attempt (send or receive, P2P or queue) records what
// path it took, the stage it reached, and — critically — the exact
// reason if it failed. Before this, failures were swallowed in
// `catch { console.warn(...) }` and we debugged blind. Now there's a
// copyable in-app log so "transfers don't work" becomes a list of
// specific, fixable failures.
//
// External store (not React state) because the transfer code runs in
// scattered places — WS handlers, Tauri `listen` callbacks, async
// pumps — that don't share a React closure. Components read it via
// useSyncExternalStore.

export type TransferPath = "warm-p2p" | "cold-p2p" | "small-file-ws" | "prestage" | "queue" | "drop" | "outbox" | "unknown";
export type TransferStatus = "in-progress" | "delivered" | "failed";

export interface TransferLogEntry {
  id: string;
  ts: number;            // start time (epoch ms)
  endedTs?: number;      // delivered/failed time
  direction: "send" | "receive";
  peer: string;          // username of the other party, or "—"
  fileName: string;
  fileSize: number;
  path: TransferPath;
  stage: string;         // human-readable: "negotiating", "connecting", "uploading", "delivered", "failed at <x>"
  status: TransferStatus;
  reason?: string;       // failure detail (error message / HTTP status / etc.)
  // v0.8.4 delta-savings stat. Set on prestage receive entries:
  // bytesDeduped = bytes already in local chunkstore at release time;
  // dedupRate = bytesDeduped / fileSize. Marketable headline numbers
  // for "VORP transferred 87 MB of a 4.2 GB project because it was
  // 98% already synchronized."
  bytesDeduped?: number;
  dedupRate?: number;
}

const MAX_ENTRIES = 100;
let entries: TransferLogEntry[] = [];
const listeners = new Set<() => void>();

// Persist across launches so a failure from a previous session is still
// inspectable (transfers often fail right before the user reaches for
// the log). Best-effort; never throws.
const LS_KEY = "vorp_transfer_log";
// Debounced (stage updates fire many times per transfer); flushed on hide.
let persistTimer: ReturnType<typeof setTimeout> | null = null;
function persistNow() {
  if (persistTimer) { clearTimeout(persistTimer); persistTimer = null; }
  try { localStorage.setItem(LS_KEY, JSON.stringify(entries.slice(0, 50))); } catch {}
}
function persist() {
  if (persistTimer) return;
  persistTimer = setTimeout(persistNow, 1000);
}
if (typeof window !== "undefined") {
  window.addEventListener("pagehide", () => { if (persistTimer) persistNow(); });
  document.addEventListener("visibilitychange", () => { if (document.hidden && persistTimer) persistNow(); });
}
(function hydrate() {
  try {
    const raw = localStorage.getItem(LS_KEY);
    if (raw) entries = JSON.parse(raw);
  } catch {}
  // Anything still "in-progress" in a freshly-loaded log belongs to a
  // PREVIOUS session that was quit/killed mid-transfer — it cannot still be
  // running now. Resolve it to a terminal "interrupted" state so a force-quit
  // during a wedged send doesn't leave a phantom transfer stuck forever (the
  // "still shows 100% / in-progress after restart" report). The live send/
  // receive watchdogs handle in-session stalls; this handles the quit case.
  let mutated = false;
  entries = entries.map(e => {
    if (e.status === "in-progress") {
      mutated = true;
      return { ...e, status: "failed" as const, stage: "interrupted (app closed)", reason: "app closed mid-transfer", endedTs: e.endedTs ?? Date.now() };
    }
    return e;
  });
  if (mutated) { try { localStorage.setItem(LS_KEY, JSON.stringify(entries.slice(0, 50))); } catch {} }
})();

function emit() {
  for (const l of listeners) l();
  persist();
}

function uid(): string {
  return (globalThis.crypto as any)?.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

/** Start a transfer log entry. Returns the id used for later updates. */
export function startTransferLog(init: {
  direction: "send" | "receive";
  peer?: string;
  fileName: string;
  fileSize: number;
  path?: TransferPath;
  stage?: string;
}): string {
  const id = uid();
  const entry: TransferLogEntry = {
    id,
    ts: Date.now(),
    direction: init.direction,
    peer: init.peer || "—",
    fileName: init.fileName,
    fileSize: init.fileSize,
    path: init.path || "unknown",
    stage: init.stage || "started",
    status: "in-progress",
  };
  entries = [entry, ...entries].slice(0, MAX_ENTRIES);
  emit();
  return id;
}

/** Patch an in-flight entry (path/stage as it progresses). */
export function updateTransferLog(id: string, patch: Partial<Omit<TransferLogEntry, "id">>): void {
  let changed = false;
  entries = entries.map(e => {
    if (e.id !== id) return e;
    changed = true;
    return { ...e, ...patch };
  });
  if (changed) emit();
}

/** Mark an entry delivered. */
export function transferDelivered(id: string, patch?: Partial<TransferLogEntry>): void {
  updateTransferLog(id, { status: "delivered", stage: "delivered", endedTs: Date.now(), ...patch });
}

/** Mark an entry failed with a reason. Accepts any throwable. */
export function transferFailed(id: string, stage: string, err: unknown): void {
  const reason =
    err == null ? "unknown"
    : typeof err === "string" ? err
    : (err as any)?.message ? String((err as any).message)
    : String(err);
  updateTransferLog(id, { status: "failed", stage: `failed: ${stage}`, reason, endedTs: Date.now() });
}

export function getTransferLog(): TransferLogEntry[] {
  return entries;
}

export function clearTransferLog(): void {
  entries = [];
  emit();
}

export function subscribeTransferLog(fn: () => void): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

/** Plain-text dump for the "copy" button — what the user pastes to us. */
export function formatTransferLog(): string {
  if (entries.length === 0) return "(transfer log empty)";
  const fmtSize = (b: number) => b > 1e9 ? `${(b / 1e9).toFixed(2)}GB` : b > 1e6 ? `${(b / 1e6).toFixed(1)}MB` : `${(b / 1e3).toFixed(0)}KB`;
  return entries.map(e => {
    const when = new Date(e.ts).toISOString().replace("T", " ").slice(0, 19);
    const dur = e.endedTs ? `${((e.endedTs - e.ts) / 1000).toFixed(1)}s` : "…";
    const dir = e.direction === "send" ? "→" : "←";
    let line = `${when}  ${dir} ${e.peer}  ${e.fileName} (${fmtSize(e.fileSize)})  [${e.path}]  ${e.status}/${e.stage}  ${dur}`;
    if (e.reason) line += `\n     reason: ${e.reason}`;
    return line;
  }).join("\n");
}
