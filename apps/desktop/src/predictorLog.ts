// Predictor measurement log — the data that answers "does pre-staging
// actually help?" Distinct from transferLog.ts (which is the user-facing
// debug view of transfer attempts). This log exists purely to evaluate
// the prediction technique, per the metrics Keith Winstein laid out:
//
//   1. apparent latency: time from the user's send click to completion,
//      compared between ARMED (pre-staged) and HELD-OUT (not pre-staged
//      but correctly predicted) sends. The gap is the causal win.
//   2. wasted data: bytes pre-staged for predictions the user never
//      actually sent.
//
// The honest-evaluation trick is the hold-out gate in predictor.ts:
// a fraction of predictions are logged but deliberately NOT pre-staged,
// so we have a within-tool counterfactual on live traffic rather than
// training and evaluating on the same sends.
//
// Append-only, capped, persisted to localStorage, and exportable as
// JSON/CSV so the raw events can be pulled out for offline analysis.

export type PredictorEventType = "prediction" | "prestage" | "release" | "eviction";

/** A model emitted a top candidate for a (file, recipient) pair. */
export interface PredictionEvent {
  type: "prediction";
  id: string;
  ts: number;
  /** Stable matching key: `${userId}:${fileKey}:${recipientId}`. */
  key: string;
  fileName: string;
  fileSize: number;
  recipientId: string;
  score: number;
  source: "onnx" | "classifier" | "heuristic" | "project";
  /** true = pre-staged; false = held out (logged only). */
  armed: boolean;
}

/** A pre-stage actually moved bytes (only fires for armed predictions). */
export interface PrestageEvent {
  type: "prestage";
  id: string;
  ts: number;
  key: string;
  recipientId: string;
  /** BLAKE3 of the file, known once hashed. */
  fileHash?: string;
  /** Bytes actually transferred after dedup. */
  bytesSent: number;
  /** Bytes already present on the receiver / in chunkstore. */
  bytesDeduped?: number;
  route: "p2p" | "s3" | "unknown";
  ok: boolean;
  reason?: string;
}

/**
 * The user actually sent a file. `coveredBy` records whether a prior
 * prediction for this (file, recipient) existed and whether it was
 * armed — this is what turns the log into a counterfactual.
 */
export interface ReleaseEvent {
  type: "release";
  id: string;
  ts: number;
  key: string;
  recipientId: string;
  fileName: string;
  fileSize: number;
  coveredBy: "armed" | "held" | "none";
  /** Recipient the covering prediction guessed (empty if none guessed). */
  predictedRecipient?: string;
  /** Whether that guessed recipient matched the actual send recipient.
   *  undefined when there was no covering prediction with a guess. */
  predictedCorrect?: boolean;
  /** ms from send intent to completion (apparent latency). */
  msToComplete?: number;
}

/** Pre-staged bytes thrown away unreleased (wrong guess / TTL). */
export interface EvictionEvent {
  type: "eviction";
  id: string;
  ts: number;
  key: string;
  recipientId: string;
  bytesEvicted: number;
  reason: "ttl" | "preempted" | "manual" | "unknown";
}

export type PredictorEvent = PredictionEvent | PrestageEvent | ReleaseEvent | EvictionEvent;

// Larger cap than transferLog: this is analysis data, not a glanceable
// debug view, and the events are small.
const MAX_EVENTS = 2000;
let events: PredictorEvent[] = [];
const listeners = new Set<() => void>();

const LS_KEY = "vorp_predictor_log";
// Debounced: JSON.stringify of 2000 events + a localStorage write on
// EVERY event was a measurable stall on low-end PCs. Write at most every
// 2 s, and flush on page hide/unload so nothing is lost.
let persistTimer: ReturnType<typeof setTimeout> | null = null;
function persistNow() {
  if (persistTimer) { clearTimeout(persistTimer); persistTimer = null; }
  try { localStorage.setItem(LS_KEY, JSON.stringify(events.slice(0, MAX_EVENTS))); } catch {}
}
function persist() {
  if (persistTimer) return;
  persistTimer = setTimeout(persistNow, 2000);
}
if (typeof window !== "undefined") {
  window.addEventListener("pagehide", () => { if (persistTimer) persistNow(); });
  document.addEventListener("visibilitychange", () => { if (document.hidden && persistTimer) persistNow(); });
}
(function hydrate() {
  try {
    const raw = localStorage.getItem(LS_KEY);
    if (raw) events = JSON.parse(raw);
  } catch {}
})();

function emit() {
  for (const l of listeners) l();
  persist();
}

function uid(): string {
  return (globalThis.crypto as any)?.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function append(ev: PredictorEvent): void {
  events = [ev, ...events].slice(0, MAX_EVENTS);
  emit();
}

/** Build the stable matching key shared by prediction/prestage/release. */
export function candidateKey(userId: string, fileKey: string, recipientId: string): string {
  return `${userId}:${fileKey}:${recipientId}`;
}

// How long a prediction stays joinable to a release. Mirrors
// PRESTAGE_TTL_MS in src-tauri/src/prestage.rs (24h, the S3 lifecycle
// rule): an armed prediction older than this cannot have a live
// prestage behind it, and the held-out arm gets the same window so the
// two arms of the counterfactual stay comparable. Without this bound,
// the localStorage-persisted log let a release match a days-old
// prediction and count it as covered.
const RELEASE_JOIN_TTL_MS = 24 * 60 * 60 * 1000;

/** Recipient-independent prefix of a candidate key (`userId:fileKey`).
 *  Predictions log with the "*eager*" recipient slot while evictions/
 *  releases carry the real friendId, so exact-key joins across event
 *  types never match (the same pivot bug logRelease had). Recipient ids
 *  never contain ":", so stripping the last segment is safe. */
const fileIdentOfKey = (key: string) => key.slice(0, key.lastIndexOf(":"));

export function logPrediction(e: Omit<PredictionEvent, "type" | "id" | "ts">): string {
  const id = uid();
  append({ type: "prediction", id, ts: Date.now(), ...e });
  return id;
}

export function logPrestage(e: Omit<PrestageEvent, "type" | "id" | "ts">): string {
  const id = uid();
  append({ type: "prestage", id, ts: Date.now(), ...e });
  return id;
}

export function logEviction(e: Omit<EvictionEvent, "type" | "id" | "ts">): string {
  const id = uid();
  append({ type: "eviction", id, ts: Date.now(), ...e });
  return id;
}

/**
 * Record a real send and resolve its counterfactual. Looks back for the
 * most recent prediction with the same key; reports whether that
 * prediction was armed, held, or absent. Call this at every send-complete
 * site, passing the same `key` shape used at prediction time.
 */
export function logRelease(e: {
  key: string;
  recipientId: string;
  fileName: string;
  fileSize: number;
  msToComplete?: number;
}): string {
  // Match on recipient-INDEPENDENT file identity, NOT the full candidate
  // key. Since the v0.8.14 pivot the eager predictor is recipient-agnostic:
  // it logs its prediction with a "*eager*" recipient slot, while the real
  // send logs the actual recipient. Joining on the exact key therefore never
  // matched — every release silently fell through to coveredBy:"none",
  // zeroing the whole armed-vs-held counterfactual the hold-out gate exists
  // to produce. The (fileName, fileSize) pair is the stable identity that
  // survives the pivot. Most recent matching prediction wins (events are
  // newest-first), which is correct: the watcher emits one prediction per
  // file per session.
  const now = Date.now();
  const prior = events.find(
    (ev): ev is PredictionEvent =>
      ev.type === "prediction" &&
      ev.fileName === e.fileName && ev.fileSize === e.fileSize &&
      now - ev.ts <= RELEASE_JOIN_TTL_MS,
  );
  // An armed prediction whose prestage was evicted before this send
  // offers no speed-up at send time. Counting it as "armed" would
  // dilute the armed arm with effectively-cold sends and shrink
  // latencyDeltaMs — the verdict number. It doesn't count as "held"
  // either (held = the deliberate hold-out gate), so it resolves to
  // "none". Recipient accuracy is unaffected: the guess was made and
  // is judged below regardless of whether the staged bytes survived.
  const evicted = !!prior && prior.armed && events.some(
    (ev) =>
      ev.type === "eviction" &&
      ev.ts > prior.ts &&
      fileIdentOfKey(ev.key) === fileIdentOfKey(prior.key),
  );
  const covering = evicted ? undefined : prior;
  const coveredBy: ReleaseEvent["coveredBy"] = covering ? (covering.armed ? "armed" : "held") : "none";
  const predictedRecipient = prior?.recipientId || undefined;
  const predictedCorrect =
    prior && prior.recipientId ? prior.recipientId === e.recipientId : undefined;
  const id = uid();
  append({ type: "release", id, ts: Date.now(), coveredBy, predictedRecipient, predictedCorrect, ...e });
  return id;
}

export function getPredictorLog(): PredictorEvent[] {
  return events;
}

export function clearPredictorLog(): void {
  events = [];
  emit();
}

export function subscribePredictorLog(fn: () => void): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

/** Raw JSON dump for offline analysis. */
export function exportPredictorLogJson(): string {
  return JSON.stringify(events, null, 2);
}

/**
 * Rolling summary of the two metrics that matter. Computed from the
 * current event buffer; good enough for an in-app readout and for a
 * sanity check that the loop is closing. Real analysis runs on the
 * exported JSON.
 */
export interface PredictorSummary {
  predictions: number;
  armed: number;
  heldOut: number;
  releases: number;
  releasedArmed: number;            // armed predictions the user did send (hits)
  releasedHeld: number;             // held-out predictions the user did send
  bytesPrestaged: number;           // total bytes pre-staged across all events
  bytesPrestagedReleased: number;   // pre-staged AND released — the genuine win
  bytesPrestagedOrphan: number;     // pre-staged with NO release yet — upper bound on wrong-guess waste
  bytesEvicted: number;             // bytes explicitly discarded (stale, preempted, TTL)
  avgMsArmed: number | null;        // mean apparent latency, armed releases
  avgMsHeld: number | null;         // mean apparent latency, held releases
  p90MsArmed: number | null;        // p90 apparent latency, armed releases
  p90MsHeld: number | null;         // p90 apparent latency, held releases

  // ── Derived verdicts (the numbers that decide the program) ──
  /** avgMsHeld − avgMsArmed: the CAUSAL pre-staging win in ms. Positive ⇒
   *  armed (pre-staged) sends complete faster than held-out ones. null when
   *  either arm of the counterfactual has no timed releases yet. */
  latencyDeltaMs: number | null;
  /** p90MsHeld − p90MsArmed: the same causal win at the tail. The mean can
   *  be swallowed by one outlier in either arm; per the measurement frame,
   *  tail latency is what the user actually feels under contention. */
  latencyDeltaP90Ms: number | null;
  /** bytesPrestagedOrphan / bytesPrestaged: fraction of pre-staged bytes that
   *  never matched a real send (upper bound on wasted bandwidth). */
  wasteRatio: number | null;
  /** (releasedArmed + releasedHeld) / releases: share of real sends the
   *  predictor had already foreseen — recall over actual sends. */
  hitRate: number | null;
  /** Real sends whose covering prediction also guessed a recipient. */
  recipientGuesses: number;
  /** …of those, how many guessed the right recipient. */
  recipientCorrect: number;
  /** recipientCorrect / recipientGuesses: who-predictor accuracy. This is the
   *  number that decides whether recipient prediction (ONNX/classifier) earns
   *  its place or gets cut for recipient-agnostic eager prestaging. */
  recipientAccuracy: number | null;
}

// ─── Sanitized export ───────────────────────────────────────────────
//
// The raw event log holds fileName + recipientId + key (which embeds
// both). That's exactly the kind of metadata "no servers, no trace" is
// supposed to never see. Before any export — manual or eventual
// telemetry — we strip content and replace identities with per-install
// salted pseudonyms so:
//   - filenames never leave the device (only the extension does, and
//     only because it's useful for segmentation: ".dng" vs ".pdf");
//   - recipient identity is opaque (a stable hash within one install,
//     unlinkable across installs because the salt is random per-install
//     and never exported);
//   - the prediction↔release matching key is also hashed, preserving
//     the within-install join while leaking nothing about the file.
// Timestamps are rounded to the minute to defang fingerprinting.

const SALT_KEY = "vorp_predictor_salt";

function getInstallSalt(): string {
  try {
    const cached = localStorage.getItem(SALT_KEY);
    if (cached) return cached;
    const bytes = new Uint8Array(16);
    (globalThis.crypto as Crypto).getRandomValues(bytes);
    const fresh = Array.from(bytes).map(b => b.toString(16).padStart(2, "0")).join("");
    localStorage.setItem(SALT_KEY, fresh);
    return fresh;
  } catch {
    // If localStorage is unavailable we'd rather use a transient salt
    // than crash — the export still works, it just won't be linkable
    // across runs. Should not happen in practice.
    return "transient";
  }
}

/** FNV-1a → 8-hex-char digest. Plenty for opaque collision-resistant ids
 *  at the scale of one user's event stream. */
function fnvHex(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

function pseudonym(s: string): string {
  return fnvHex(`${getInstallSalt()}|${s}`);
}

function extOf(name: string): string {
  const dot = name.lastIndexOf(".");
  if (dot < 0 || dot === name.length - 1) return "";
  return name.slice(dot + 1).toLowerCase();
}

/** Content-free shape we're willing to export. */
export interface SanitizedEvent {
  type: PredictorEventType;
  id: string;
  ts: number;            // rounded to 60s
  keyHash: string;
  recipientHash: string;
  /** Recipient-INDEPENDENT file identity hash (pseudonym of name|size).
   *  This is the join key offline analysis uses to match a release back to
   *  its prediction — the full keyHash can't, because the eager prediction
   *  and the real send disagree on the recipient slot. */
  fileKeyHash?: string;
  fileExt?: string;
  fileSize?: number;
  score?: number;
  source?: string;
  armed?: boolean;
  coveredBy?: string;
  predictedCorrect?: boolean;
  msToComplete?: number;
  bytesSent?: number;
  bytesDeduped?: number;
  route?: string;
  ok?: boolean;
  reason?: string;
  bytesEvicted?: number;
}

/** File identity (`fileName|fileSize`) embedded as the middle segment of a
 *  candidate key. Lets prestage/eviction events — which carry no fileName —
 *  export the same fileKeyHash as predictions/releases, so offline analysis
 *  can join all four event types on one recipient-independent id. */
function fileIdentOfKeyMiddle(key: string): string {
  return key.slice(key.indexOf(":") + 1, key.lastIndexOf(":"));
}

export function sanitizeEvent(ev: PredictorEvent): SanitizedEvent {
  const ts = Math.floor(ev.ts / 60_000) * 60_000;
  const base: SanitizedEvent = {
    type: ev.type, id: ev.id, ts,
    keyHash: pseudonym(ev.key),
    recipientHash: pseudonym(ev.recipientId),
  };
  switch (ev.type) {
    case "prediction":
      return { ...base, fileKeyHash: pseudonym(`${ev.fileName}|${ev.fileSize}`), fileExt: extOf(ev.fileName), fileSize: ev.fileSize, score: ev.score, source: ev.source, armed: ev.armed };
    case "prestage":
      return { ...base, fileKeyHash: pseudonym(fileIdentOfKeyMiddle(ev.key)), bytesSent: ev.bytesSent, bytesDeduped: ev.bytesDeduped, route: ev.route, ok: ev.ok, reason: ev.reason };
    case "release":
      return { ...base, fileKeyHash: pseudonym(`${ev.fileName}|${ev.fileSize}`), fileExt: extOf(ev.fileName), fileSize: ev.fileSize, coveredBy: ev.coveredBy, predictedCorrect: ev.predictedCorrect, msToComplete: ev.msToComplete };
    case "eviction":
      return { ...base, fileKeyHash: pseudonym(fileIdentOfKeyMiddle(ev.key)), bytesEvicted: ev.bytesEvicted, reason: ev.reason };
  }
}

export function sanitizePredictorLog(): SanitizedEvent[] {
  return events.map(sanitizeEvent);
}

/** Sanitized JSON dump. Stable opaque install id, schema version, and
 *  the rounded export timestamp. Safe to share. */
export function exportSanitizedJson(): string {
  return JSON.stringify({
    installId: pseudonym("install"),
    schemaVersion: 1,
    exportedAt: Math.floor(Date.now() / 60_000) * 60_000,
    events: sanitizePredictorLog(),
  }, null, 2);
}

/** Triggers a browser download of the sanitized log. Renderer-only. */
export function downloadSanitizedExport(filename = "vorp-predictor-export.json"): void {
  const blob = new Blob([exportSanitizedJson()], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function predictorSummary(): PredictorSummary {
  // Pass 1: which keys have a release? Lets us decide, in pass 2,
  // which prestage bytes were "useful" (matched a real send) vs
  // "orphan" (pre-staged but no release seen in the buffer).
  const releasedKeys = new Set<string>();
  for (const ev of events) if (ev.type === "release") releasedKeys.add(ev.key);

  let predictions = 0, armed = 0, heldOut = 0;
  let releases = 0, releasedArmed = 0, releasedHeld = 0;
  let bytesPrestaged = 0, bytesPrestagedReleased = 0, bytesPrestagedOrphan = 0;
  let bytesEvicted = 0;
  const msArmed: number[] = [], msHeld: number[] = [];
  let recipientGuesses = 0, recipientCorrect = 0;

  for (const ev of events) {
    switch (ev.type) {
      case "prediction":
        predictions++;
        if (ev.armed) armed++; else heldOut++;
        break;
      case "prestage":
        if (!ev.ok) break;
        bytesPrestaged += ev.bytesSent;
        if (releasedKeys.has(ev.key)) bytesPrestagedReleased += ev.bytesSent;
        else bytesPrestagedOrphan += ev.bytesSent;
        break;
      case "eviction":
        bytesEvicted += ev.bytesEvicted;
        break;
      case "release":
        releases++;
        if (ev.coveredBy === "armed") {
          releasedArmed++;
          if (typeof ev.msToComplete === "number") msArmed.push(ev.msToComplete);
        } else if (ev.coveredBy === "held") {
          releasedHeld++;
          if (typeof ev.msToComplete === "number") msHeld.push(ev.msToComplete);
        }
        if (typeof ev.predictedCorrect === "boolean") {
          recipientGuesses++;
          if (ev.predictedCorrect) recipientCorrect++;
        }
        break;
    }
  }
  const mean = (xs: number[]) => xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null;
  // Nearest-rank p90: smallest value ≥ 90% of the sample. With <10
  // samples this is the max, which is the honest read of a tiny tail.
  const p90 = (xs: number[]) => {
    if (!xs.length) return null;
    const sorted = [...xs].sort((a, b) => a - b);
    return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.9) - 1)];
  };
  const avgMsArmed = mean(msArmed);
  const avgMsHeld = mean(msHeld);
  const p90MsArmed = p90(msArmed);
  const p90MsHeld = p90(msHeld);
  return {
    predictions, armed, heldOut, releases, releasedArmed, releasedHeld,
    bytesPrestaged, bytesPrestagedReleased, bytesPrestagedOrphan, bytesEvicted,
    avgMsArmed,
    avgMsHeld,
    p90MsArmed,
    p90MsHeld,
    latencyDeltaMs: avgMsArmed !== null && avgMsHeld !== null ? avgMsHeld - avgMsArmed : null,
    latencyDeltaP90Ms: p90MsArmed !== null && p90MsHeld !== null ? p90MsHeld - p90MsArmed : null,
    wasteRatio: bytesPrestaged > 0 ? bytesPrestagedOrphan / bytesPrestaged : null,
    hitRate: releases > 0 ? (releasedArmed + releasedHeld) / releases : null,
    recipientGuesses,
    recipientCorrect,
    recipientAccuracy: recipientGuesses > 0 ? recipientCorrect / recipientGuesses : null,
  };
}
