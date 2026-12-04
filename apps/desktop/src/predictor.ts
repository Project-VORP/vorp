// Pure-heuristic predictor — Phase 1 of the "AI" pre-stager.
//
// Watches no filesystem itself. Given a candidate file path and the
// user's recent send history, returns a ranked list of recipients who
// are likely to receive this file next. The Rust watcher.rs surfaces
// candidate paths via Tauri events; App.tsx consumes those, calls
// `topSuggestion(...)`, and (on a hit above threshold) drives the
// presign + prestage_upload flow that lands ciphertext on S3 ahead of
// the user clicking Send.
//
// The heuristic is intentionally dumb — frequency / recency / extension
// affinity, with a 1-week recency half-life and a 30-day frequency
// window. Phase 2 may replace it with a tiny model that consumes the
// same features. The function signature stays the same.
//
//   score(recipient | file) =
//       sends_to_recipient_last_30d × 1.0
//     + sends_of_this_extension_to_recipient × 2.0
//     + (sender_active_at_this_hour ? 0.5 : 0)
//     + exp(-hours_since_last_send / 168)              // 1 week half-life
//
// Reasoning behind the weights: extension affinity (×2) dominates
// because "this is a .dng burst, you're sending it to the same
// photographer you sent the last 12 .dng files to" is the strongest
// signal we get cheaply. Raw frequency (×1) is the baseline. Time-of-
// day is a soft boost. Recency decay prevents a one-off recipient from
// the distant past pulling rank.

// ─── v0.8.4 Project inference ────────────────────────────────────────
//
// Extract a "project identity" from a file's folder path. The whole
// point of the AI Collaboration Graph framing: predictor should learn
// PROJECT → recipients, not just file → recipient. Same project's files
// tend to ship to the same collaborators; one file's send teaches the
// predictor about the whole project.
//
// Returns a normalized identifier like "Projects/ClientA" or
// "Renders/PromoVideo" or null if no recognizable pattern matched.
// Pattern matching only — no semantic understanding of project file
// formats. Cheap, correct for the common case, fails closed (null)
// when uncertain.

const PROJECT_FOLDER_PATTERNS = [
  // Match `.../Projects/<name>/...`, `.../Renders/<name>/...` etc.
  // Case-insensitive; works for both Unix and Windows paths after
  // normalisation. Capture group is the folder kind + the project name.
  /(?:^|[\\/])(Projects|Renders|Work|Clients|Sessions|Edits|Scenes|Builds)[\\/]([^\\/]+)/i,
];

/** Returns a stable project id like "Projects/ClientA", or null. */
export function inferProjectId(filePath: string): string | null {
  if (!filePath) return null;
  const normalized = filePath.replace(/\\/g, "/");
  for (const re of PROJECT_FOLDER_PATTERNS) {
    const m = normalized.match(re);
    if (m && m[1] && m[2]) {
      // Lowercase the "kind" part for stability but preserve the name.
      const kind = m[1].toLowerCase();
      const cap = kind.charAt(0).toUpperCase() + kind.slice(1);
      return `${cap}/${m[2]}`;
    }
  }
  return null;
}

export interface TransferHistoryItem {
  /** Stable id from the transfers table. */
  transferId: string;
  /** ISO timestamp. */
  createdAt: string;
  fileName: string;
  fileSize: number;
  /** "sent" or "received". We only score on direction === "sent". */
  direction?: string;
  /** Receiver's user id — present on sender-side records. */
  receiverId?: string;
  /** Sender's user id — present on receiver-side records. */
  senderId?: string;
}

export interface Suggestion {
  recipientId: string;
  score: number;
}

const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;
const RECENCY_HALF_LIFE_HOURS = 168; // one week

function extOf(name: string): string {
  const dot = name.lastIndexOf(".");
  if (dot < 0 || dot === name.length - 1) return "";
  return name.slice(dot + 1).toLowerCase();
}

/**
 * Rank every recipient the sender has historically reached. Higher is
 * more likely. The returned list is sorted DESC by score; callers
 * usually only care about the top entry (`topSuggestion`).
 *
 * `nowMs` is overridable for tests; defaults to wall clock.
 */
export function rank(
  filePath: string,
  history: TransferHistoryItem[],
  nowMs: number = Date.now(),
): Suggestion[] {
  const fileName = filePath.split(/[\\/]/).pop() || "";
  const ext = extOf(fileName);
  const nowHour = new Date(nowMs).getHours();

  interface Stat {
    sendsLast30d: number;
    sendsThisExt: number;
    mostRecentMs: number;
    historicalHours: Set<number>;
  }
  const stats = new Map<string, Stat>();

  for (const t of history) {
    if (t.direction !== "sent") continue;
    if (!t.receiverId) continue;
    const ts = new Date(t.createdAt).getTime();
    if (!Number.isFinite(ts)) continue;

    let s = stats.get(t.receiverId);
    if (!s) {
      s = { sendsLast30d: 0, sendsThisExt: 0, mostRecentMs: 0, historicalHours: new Set() };
      stats.set(t.receiverId, s);
    }
    if (nowMs - ts <= THIRTY_DAYS_MS) s.sendsLast30d++;
    const fileExt = extOf(t.fileName || "");
    if (ext && fileExt === ext) s.sendsThisExt++;
    if (ts > s.mostRecentMs) s.mostRecentMs = ts;
    s.historicalHours.add(new Date(ts).getHours());
  }

  const out: Suggestion[] = [];
  for (const [recipientId, s] of stats) {
    const recencyHours = s.mostRecentMs > 0 ? (nowMs - s.mostRecentMs) / (3600 * 1000) : Infinity;
    const recencyDecay = Number.isFinite(recencyHours)
      ? Math.exp(-recencyHours / RECENCY_HALF_LIFE_HOURS)
      : 0;
    const timeMatch = s.historicalHours.has(nowHour) ? 0.5 : 0;
    const score =
      s.sendsLast30d * 1.0 +
      s.sendsThisExt * 2.0 +
      timeMatch +
      recencyDecay;
    out.push({ recipientId, score });
  }
  out.sort((a, b) => b.score - a.score);
  return out;
}

/**
 * Default heuristic gate. The watcher fires many candidate events per
 * minute (a typical "save 50 photos from a download" can fire one event
 * per file). Threshold of 2.0 keeps us from pre-staging on a single
 * historical send to one recipient (which would mean uploading every
 * unrelated download for the rest of the week).
 */
export const SCORE_THRESHOLD = 2.0;

// ─── Tiny classifier (Phase 2) ──────────────────────────────────────
//
// Logistic regression over the same features as the heuristic, plus a
// few extras the heuristic ignored. Trained on the user's own send
// history with negative samples drawn from non-recipient friends.
// Falls back to the heuristic when the user doesn't yet have enough
// data to train (MIN_TRAINING_SENDS).
//
// Why a hand-rolled LR instead of a framework: the whole model is 8
// floats and trains in <100 ms on a typical history. Pulling in
// onnxruntime-web for this would be ~10 MB of bundle for no measurable
// gain. The interface is also small enough that swapping in a richer
// model later (MLP, gradient-boosted, even a quantized LLM) only
// touches `trainClassifier` and `scoreWithClassifier`.

/** Serialized model. 7 features → trivially small. */
export interface ClassifierModel {
  weights: number[];          // length 7
  bias: number;
  trainedAt: number;          // ms epoch
  positiveExamples: number;   // for diagnostics
}

const FEATURE_COUNT = 7;
/** Below this many sends we don't have enough signal to beat the heuristic. */
export const MIN_TRAINING_SENDS = 10;
/** Sigmoid probability above which the classifier says "prestage this." */
export const CLASSIFIER_THRESHOLD = 0.5;

/**
 * Build the 7-dim hand-feature vector that the in-JS classifier AND
 * the trained ONNX MLP both consume. Exported in v0.8.6 so the ONNX
 * inference path in App.tsx can construct the same input the model
 * was trained on (see tools/models/intent_predictor.py FILE_EMB_DIM
 * + RECIPIENT_EMB_DIM + HAND_FEATURE_DIM).
 */
export function featurize(
  recipientId: string,
  candidate: { name: string; size: number },
  history: TransferHistoryItem[],
  nowMs: number,
): number[] {
  const ext = extOf(candidate.name);
  const hourNow = new Date(nowMs).getHours();
  let sendsLast30d = 0;
  let sendsThisExt = 0;
  let totalToRecipient = 0;
  let totalOfExt = 0;
  let mostRecentMs = 0;
  const hours = new Set<number>();
  for (const t of history) {
    if (t.direction !== "sent") continue;
    if (!t.receiverId) continue;
    const ts = new Date(t.createdAt).getTime();
    if (!Number.isFinite(ts)) continue;
    const fileExt = extOf(t.fileName || "");
    if (ext && fileExt === ext) totalOfExt++;
    if (t.receiverId !== recipientId) continue;
    totalToRecipient++;
    if (nowMs - ts <= THIRTY_DAYS_MS) sendsLast30d++;
    if (ext && fileExt === ext) sendsThisExt++;
    if (ts > mostRecentMs) mostRecentMs = ts;
    hours.add(new Date(ts).getHours());
  }
  const recencyHours = mostRecentMs > 0 ? (nowMs - mostRecentMs) / 3600_000 : Infinity;
  const recencyDecay = Number.isFinite(recencyHours)
    ? Math.exp(-recencyHours / RECENCY_HALF_LIFE_HOURS)
    : 0;
  return [
    Math.log(1 + sendsLast30d),
    Math.log(1 + sendsThisExt),
    hours.has(hourNow) ? 1 : 0,
    recencyDecay,
    Math.log(1 + totalToRecipient),
    Math.log(1 + candidate.size) / 32,   // size, normalized into [0, ~1] for typical files
    Math.log(1 + totalOfExt),
  ];
}

// Numerically stable sigmoid — naive 1/(1+exp(-x)) overflows for large
// |x| during training.
function sigmoid(x: number): number {
  if (x >= 0) {
    const e = Math.exp(-x);
    return 1 / (1 + e);
  }
  const e = Math.exp(x);
  return e / (1 + e);
}

/**
 * Train a per-user logistic regression on the user's send history.
 * Returns `null` if there isn't enough data — caller falls back to the
 * heuristic.
 *
 * Positives: each historical send. Negatives: for each send, three
 * random friends who weren't the recipient (oversampling 3× because
 * the positive class is the rare one — most friend-file combos are
 * negatives). 100 epochs of plain SGD with L2; the optimization
 * surface for 7 features is convex and well-behaved.
 */
export function trainClassifier(
  history: TransferHistoryItem[],
  friendIds: string[],
  nowMs: number = Date.now(),
): ClassifierModel | null {
  const sends = history.filter(t => t.direction === "sent" && t.receiverId);
  if (sends.length < MIN_TRAINING_SENDS) return null;
  if (friendIds.length < 2) return null;

  interface Example { features: number[]; label: 0 | 1 }
  const examples: Example[] = [];
  for (const send of sends) {
    const cand = { name: send.fileName || "", size: send.fileSize || 0 };
    examples.push({ features: featurize(send.receiverId!, cand, history, nowMs), label: 1 });
    const negPool = friendIds.filter(f => f !== send.receiverId);
    for (let k = 0; k < 3 && negPool.length > 0; k++) {
      const idx = Math.floor(Math.random() * negPool.length);
      const neg = negPool.splice(idx, 1)[0];
      examples.push({ features: featurize(neg, cand, history, nowMs), label: 0 });
    }
  }

  const weights = new Array(FEATURE_COUNT).fill(0);
  let bias = 0;
  const lr = 0.1;
  const l2 = 0.01;
  const epochs = 100;
  for (let epoch = 0; epoch < epochs; epoch++) {
    for (const ex of examples) {
      let z = bias;
      for (let i = 0; i < FEATURE_COUNT; i++) z += weights[i] * ex.features[i];
      const pred = sigmoid(z);
      const err = pred - ex.label;
      for (let i = 0; i < FEATURE_COUNT; i++) {
        weights[i] -= lr * (err * ex.features[i] + l2 * weights[i]);
      }
      bias -= lr * err;
    }
  }

  return { weights, bias, trainedAt: nowMs, positiveExamples: sends.length };
}

/** Probability the user is about to send `file` to `recipientId`. */
export function scoreWithClassifier(
  model: ClassifierModel,
  recipientId: string,
  filePath: string,
  fileSize: number,
  history: TransferHistoryItem[],
  nowMs: number = Date.now(),
): number {
  const fileName = filePath.split(/[\\/]/).pop() || "";
  const features = featurize(recipientId, { name: fileName, size: fileSize }, history, nowMs);
  let z = model.bias;
  for (let i = 0; i < FEATURE_COUNT; i++) z += model.weights[i] * features[i];
  return sigmoid(z);
}

/**
 * Top recipient for a candidate file. Uses the classifier when one is
 * passed; falls back to the heuristic otherwise. The fileSize param is
 * unused by the heuristic path — passed regardless so callers don't
 * have to branch.
 */
export function topSuggestion(
  filePath: string,
  fileSize: number,
  history: TransferHistoryItem[],
  friendIds: string[],
  model: ClassifierModel | null,
  nowMs: number = Date.now(),
): Suggestion | null {
  if (model && friendIds.length > 0) {
    let best: Suggestion | null = null;
    for (const friendId of friendIds) {
      const score = scoreWithClassifier(model, friendId, filePath, fileSize, history, nowMs);
      if (!best || score > best.score) best = { recipientId: friendId, score };
    }
    if (!best || best.score < CLASSIFIER_THRESHOLD) return null;
    return best;
  }
  // Heuristic fallback (small history, no friends, etc.).
  const ranked = rank(filePath, history, nowMs);
  if (ranked.length === 0) return null;
  if (ranked[0].score < SCORE_THRESHOLD) return null;
  return ranked[0];
}

/**
 * Derive the top-N source directories from send history. The watcher
 * uses these in addition to ~/Downloads, ~/Desktop, ~/Documents — if
 * the user keeps their photo library in D:\Photos\, we should watch
 * that too.
 *
 * Phase 1 limitation: send history doesn't record the source path
 * (only fileName + size). Returns [] until we wire that. The watcher
 * still has Downloads/Desktop/Documents from the Rust defaults.
 */
export function topSourceDirs(_history: TransferHistoryItem[], _limit = 5): string[] {
  return [];
}

// ─── Hold-out gate (measurement) ────────────────────────────────────
//
// To measure whether pre-staging actually helps, we can't pre-stage
// every prediction and call it a day — we'd have no counterfactual.
// Instead, a fraction of predictions are HELD OUT: the prediction is
// computed and logged, but we deliberately DON'T pre-stage. When the
// user later really sends that file, a held-out-but-correct prediction
// tells us the latency we'd have had WITHOUT pre-staging, and an
// armed-and-correct one tells us the latency WITH it. The gap is the
// causal win. Held-out predictions that never get sent validate the
// wrong-guess rate for free (no bytes spent).
//
// The decision is deterministic in the candidate key, not Math.random:
// the watcher fires the same (file, recipient) candidate repeatedly,
// and the arm/hold assignment must stay stable across those re-fires
// or the experiment is contaminated. Same key in → same decision out.

/** Fraction of predictions held out (logged but NOT pre-staged).
 *  v0.8.14: dropped 0.2 → 0.05. With eager recipient-agnostic prestaging
 *  every file is a candidate, so 1-in-5 cold sends would be a lot of
 *  user-visible slowness for measurement. 1-in-20 still gives a
 *  meaningful counterfactual without making sends feel inconsistent. */
export const HOLD_OUT_RATE = 0.05;

/** FNV-1a → uniform value in [0, 1). Deterministic per input string. */
function hashUnit(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  // >>> 0 to unsigned, then normalize by 2^32.
  return (h >>> 0) / 0x100000000;
}

/**
 * Returns true if this candidate should be ARMED (actually pre-staged),
 * false if it should be HELD OUT (logged only). Stable for a given key.
 * `key` should uniquely identify the candidate, e.g.
 * `${userId}:${fileHashOrName}:${recipientId}`.
 */
export function shouldArm(key: string, holdOutRate: number = HOLD_OUT_RATE): boolean {
  return hashUnit(key) >= holdOutRate;
}

// ─── Hashed file embedding ("hashed-v1") ────────────────────────────
//
// The ONNX intent predictor consumes a 384-dim file embedding. Training
// originally used MiniLM (tools/models/file_embeddings.py), but the
// desktop runtime has no text encoder — shipping an 80 MB sentence
// transformer for a 200 KB head is upside down. hashed-v1 replaces it
// with feature hashing over the SAME text framing MiniLM saw
// ("filename: X folder: Y ext: Z"): word tokens + char trigrams, each
// FNV-1a-hashed to one of 384 signed slots, then L2-normalized.
//
// The exact same algorithm exists in Python
// (tools/models/file_embeddings.py :: hashed_file_embedding) so the
// model trains on byte-identical vectors to the ones the app feeds it
// at inference. The parity test in predictor.test.ts pins both to the
// same reference vectors — do NOT change one side without the other
// and a new sidecar `fileEmb.kind` version.

export const HASHED_EMB_DIM = 384;
export const HASHED_EMB_KIND = "hashed-v1";

/** The text framing shared with MiniLM training (lowercased for hashing).
 *  Mirrors Python: filename = last path part, folder = the two parents
 *  above it joined with "/", ext = suffix after the last dot. */
export function frameFileText(filePath: string): string {
  const parts = filePath.replace(/\\/g, "/").split("/").filter(Boolean);
  const filename = parts.length ? parts[parts.length - 1] : "";
  const folder = parts.slice(-3, -1).join("/");
  const dot = filename.lastIndexOf(".");
  const ext = dot > 0 && dot < filename.length - 1 ? filename.slice(dot + 1).toLowerCase() : "";
  return `filename: ${filename} folder: ${folder} ext: ${ext}`.toLowerCase();
}

/** FNV-1a over UTF-16 code units → unsigned 32-bit. Python mirrors this
 *  by hashing the utf-16-le byte pairs, so non-ASCII filenames agree. */
function fnv1a32(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** 384-dim L2-normalized hashed embedding of a file path. Deterministic,
 *  dependency-free, ~microseconds per call. */
export function hashedFileEmb(filePath: string): number[] {
  const text = frameFileText(filePath);
  const v = new Array<number>(HASHED_EMB_DIM).fill(0);
  const add = (tok: string) => {
    const idx = fnv1a32(tok) % HASHED_EMB_DIM;
    // Independent second hash decides the sign; "\x01" never appears in
    // the token stream so this can't collide with a real token.
    const sign = (fnv1a32(tok + "\x01") & 1) === 1 ? 1 : -1;
    v[idx] += sign;
  };
  for (const w of text.split(/[^a-z0-9]+/)) if (w) add(w);
  for (let i = 0; i + 3 <= text.length; i++) add(text.slice(i, i + 3));
  let norm = 0;
  for (const x of v) norm += x * x;
  norm = Math.sqrt(norm);
  if (norm > 0) for (let i = 0; i < v.length; i++) v[i] /= norm;
  return v;
}

// ─── ONNX sidecar (intent_predictor.meta.json) ──────────────────────
//
// The trained MLP takes a recipient embedding the trainer LEARNED — a
// per-friend lookup table that used to be saved only into the .pt
// checkpoint, which made on-device inference impossible (the app had
// no way to build 2 of the model's 3 inputs). train_intent.py now
// exports the table alongside the .onnx; the Rust side hands it to JS
// verbatim via onnx_predictor_meta.

export interface OnnxSidecar {
  schemaVersion: number;
  fileEmb: { kind: string; dim: number };
  recipientEmbDim: number;
  /** friendId → learned RECIPIENT_EMB_DIM-vector. Friends absent from
   *  the table (added after training) can't be ONNX-scored — callers
   *  skip them and the classifier/heuristic chain covers the rest. */
  recipients: Record<string, number[]>;
}

/** Parse + validate a sidecar JSON string. Null on any mismatch — the
 *  caller then leaves the ONNX path disabled rather than feeding the
 *  model vectors it wasn't trained on. */
export function parseOnnxSidecar(raw: string): OnnxSidecar | null {
  try {
    const s = JSON.parse(raw) as OnnxSidecar;
    if (s?.schemaVersion !== 1) return null;
    if (s.fileEmb?.kind !== HASHED_EMB_KIND || s.fileEmb?.dim !== HASHED_EMB_DIM) return null;
    if (typeof s.recipientEmbDim !== "number" || s.recipientEmbDim <= 0) return null;
    if (!s.recipients || typeof s.recipients !== "object") return null;
    for (const v of Object.values(s.recipients)) {
      if (!Array.isArray(v) || v.length !== s.recipientEmbDim) return null;
    }
    return s;
  } catch {
    return null;
  }
}

/** Sigmoid probability above which the ONNX model says "this recipient". */
export const ONNX_THRESHOLD = 0.5;

/**
 * Rank accepted friends through the ONNX head. `score` is the injected
 * inference call (Tauri invoke in the app, a stub in tests) so this
 * stays pure and unit-testable. Returns the best (recipient, prob) at
 * or above ONNX_THRESHOLD, or null — callers fall back to the
 * classifier/heuristic chain on null.
 */
export async function onnxTopSuggestion(
  filePath: string,
  fileSize: number,
  history: TransferHistoryItem[],
  friendIds: string[],
  sidecar: OnnxSidecar,
  score: (fileEmb: number[], recipientEmb: number[], handFeatures: number[]) => Promise<number>,
  nowMs: number = Date.now(),
): Promise<Suggestion | null> {
  const scorable = friendIds.filter(f => sidecar.recipients[f]);
  if (scorable.length === 0) return null;
  const fileEmb = hashedFileEmb(filePath);
  const fileName = filePath.split(/[\\/]/).pop() || "";
  let best: Suggestion | null = null;
  for (const friendId of scorable) {
    const hand = featurize(friendId, { name: fileName, size: fileSize }, history, nowMs);
    const prob = await score(fileEmb, sidecar.recipients[friendId], hand);
    if (!Number.isFinite(prob)) continue;
    if (!best || prob > best.score) best = { recipientId: friendId, score: prob };
  }
  if (!best || best.score < ONNX_THRESHOLD) return null;
  return best;
}
