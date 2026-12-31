// Unit tests for the pure predictor + transport-stats logic.
// Run: node --experimental-strip-types src/predictor.test.ts
//
// No test framework — plain asserts + a tiny runner. Keeps the desktop
// package dependency-free (no vitest/jest). These cover the
// deterministic core: project inference, classifier ranking, and the
// bandit's Beta sampler. They need no Tauri runtime and no second
// machine — the whole point of writing them was to gain confidence in
// the v0.8.x ML/heuristic logic without manual two-machine testing.

import { frameFileText, hashedFileEmb, inferProjectId, onnxTopSuggestion, parseOnnxSidecar, rank, shouldArm, topSuggestion, trainClassifier, type TransferHistoryItem } from "./predictor.ts";
import { thompsonPick, type PeerStats } from "./transport-stats.ts";
import { _activeCount, _resetForTests, isRealTransferActive, markRealTransferStart, prestageAckFromQuery, waitForSpeculativeSlot } from "./prestagePriority.ts";

let passed = 0;
let failed = 0;
function check(name: string, cond: boolean) {
  if (cond) { passed++; }
  else { failed++; console.error(`  FAIL: ${name}`); }
}

// ─── inferProjectId ──────────────────────────────────────────────────
check("project: Windows Projects path",
  inferProjectId("C:\\Users\\Aditya\\Projects\\ClientA\\edit.prproj") === "Projects/ClientA");
check("project: Unix Renders path",
  inferProjectId("/home/u/Renders/PromoVideo/out.mp4") === "Renders/PromoVideo");
check("project: case-insensitive kind",
  inferProjectId("/x/clients/AcmeCorp/contract.pdf") === "Clients/AcmeCorp");
check("project: no pattern → null",
  inferProjectId("C:\\Users\\Aditya\\Downloads\\random.zip") === null);
check("project: empty → null",
  inferProjectId("") === null);

// ─── classifier / ranking ───────────────────────────────────────────
function mkHistory(): TransferHistoryItem[] {
  const now = Date.now();
  const day = 24 * 60 * 60 * 1000;
  const h: TransferHistoryItem[] = [];
  // 20 .dng files to alice, 15 .pdf to bob.
  for (let i = 0; i < 20; i++) h.push({
    transferId: `a${i}`, createdAt: new Date(now - i * day).toISOString(),
    fileName: `shot_${i}.dng`, fileSize: 12_000_000, direction: "sent", receiverId: "alice",
  });
  for (let i = 0; i < 15; i++) h.push({
    transferId: `b${i}`, createdAt: new Date(now - i * day).toISOString(),
    fileName: `doc_${i}.pdf`, fileSize: 200_000, direction: "sent", receiverId: "bob",
  });
  return h;
}

const hist = mkHistory();

// Heuristic rank: a .dng should rank alice top.
const dngRank = rank("/dl/new.dng", hist);
check("rank: .dng → alice top", dngRank.length > 0 && dngRank[0].recipientId === "alice");
const pdfRank = rank("/dl/new.pdf", hist);
check("rank: .pdf → bob top", pdfRank.length > 0 && pdfRank[0].recipientId === "bob");

// topSuggestion (heuristic path, no model): .dng → alice above threshold.
const sug = topSuggestion("/dl/another.dng", 12_000_000, hist, ["alice", "bob"], null);
check("topSuggestion: .dng → alice", sug !== null && sug.recipientId === "alice");

// trainClassifier: enough data → returns a model; tiny data → null.
const model = trainClassifier(hist, ["alice", "bob", "carol"]);
check("trainClassifier: returns model on sufficient data", model !== null && model.weights.length === 7);
const tinyModel = trainClassifier(hist.slice(0, 3), ["alice", "bob"]);
check("trainClassifier: null on too-little data", tinyModel === null);

// classifier-backed topSuggestion ranks alice for .dng.
if (model) {
  const csug = topSuggestion("/dl/c.dng", 12_000_000, hist, ["alice", "bob", "carol"], model);
  check("topSuggestion(model): .dng → alice", csug !== null && csug.recipientId === "alice");
}

// ─── Hold-out gate ───────────────────────────────────────────────────
// Deterministic: same key always yields the same arm/hold decision
// (the watcher re-fires the same candidate, so this MUST be stable).
check("shouldArm: deterministic for a key",
  shouldArm("u1:shot.dng:alice") === shouldArm("u1:shot.dng:alice"));
// At rate 0, everything is armed; at rate 1, everything is held.
check("shouldArm: rate 0 → always armed", shouldArm("anykey", 0) === true);
check("shouldArm: rate 1 → always held", shouldArm("anykey", 1) === false);
// The split is roughly the configured rate across many distinct keys.
let armedCount = 0;
const KEYS = 5000;
for (let i = 0; i < KEYS; i++) if (shouldArm(`u:file${i}.dng:friend${i % 7}`, 0.2)) armedCount++;
const armedFrac = armedCount / KEYS;
check(`shouldArm: ~80% armed at rate 0.2 (${armedFrac.toFixed(3)})`,
  armedFrac > 0.76 && armedFrac < 0.84);

// ─── Thompson sampling (bandit) ──────────────────────────────────────
// An arm with a strong success history should be picked the large
// majority of the time over an arm with a strong failure history.
const peer: PeerStats = {
  "warm-p2p": { successes: 90, failures: 2, sumMs: 90_000, lastObservedAt: "" },
  "queue":    { successes: 3,  failures: 40, sumMs: 60_000, lastObservedAt: "" },
};
let warmWins = 0;
const TRIALS = 2000;
for (let i = 0; i < TRIALS; i++) {
  if (thompsonPick(peer, ["warm-p2p", "queue"]) === "warm-p2p") warmWins++;
}
check(`thompson: strong arm wins >90% (${warmWins}/${TRIALS})`, warmWins / TRIALS > 0.9);

// Unknown arms (no data) should still be explorable — both get picked
// at least sometimes when priors are flat.
const flat: PeerStats = {};
let aWins = 0;
for (let i = 0; i < TRIALS; i++) {
  if (thompsonPick(flat, ["warm-p2p", "cold-p2p"]) === "warm-p2p") aWins++;
}
check(`thompson: flat priors explore both (${aWins}/${TRIALS})`,
  aWins > TRIALS * 0.3 && aWins < TRIALS * 0.7);

// Empty eligible set → null.
check("thompson: empty arms → null", thompsonPick(peer, []) === null);

// ─── Preemption (prestagePriority) ───────────────────────────────────
// The gate the speculative push polls between chunks. The counter
// allows nested real transfers; the end function is idempotent; the
// wait resolves only when no real transfer is active AND the channel
// is below the low-water mark.
_resetForTests();
check("priority: idle by default", !isRealTransferActive("r1"));
const end1 = markRealTransferStart("r1");
check("priority: active after start", isRealTransferActive("r1"));
check("priority: counter increments", _activeCount("r1") === 1);
const end2 = markRealTransferStart("r1");
check("priority: nested start increments", _activeCount("r1") === 2);
end1();
check("priority: one end keeps active", isRealTransferActive("r1"));
end1(); // idempotent
check("priority: end idempotent", _activeCount("r1") === 1);
end2();
check("priority: cleared at zero", !isRealTransferActive("r1"));

// waitForSpeculativeSlot resolves immediately when idle + buffer low.
await (async () => {
  _resetForTests();
  const start = Date.now();
  await waitForSpeculativeSlot("r2", { bufferedAmount: 0 });
  check("priority: wait resolves immediately when idle", Date.now() - start < 25);
})();

// waitForSpeculativeSlot waits while real transfer is active.
await (async () => {
  _resetForTests();
  const end = markRealTransferStart("r3");
  let resolved = false;
  const p = waitForSpeculativeSlot("r3", { bufferedAmount: 0 }).then(() => { resolved = true; });
  await new Promise(r => setTimeout(r, 120));
  check("priority: still waiting while real active", !resolved);
  end();
  await p;
  check("priority: resolves after real ends", resolved);
})();

// ─── Hashed file embedding (hashed-v1) ───────────────────────────────
// Reference values generated by the Python twin
// (tools/models/file_embeddings.py :: hashed_file_embedding). If any of
// these fail after touching either implementation, the model's training
// and inference inputs have diverged — that's a train/serve skew bug,
// not a test to update casually. Bump fileEmb.kind if the change is
// intentional.
{
  const embA = hashedFileEmb("C:\\Users\\Aditya\\Downloads\\physics_assignment_3.pdf");
  check("hashedEmb: frame matches Python",
    frameFileText("C:\\Users\\Aditya\\Downloads\\physics_assignment_3.pdf")
      === "filename: physics_assignment_3.pdf folder: aditya/downloads ext: pdf");
  check("hashedEmb: dim 384", embA.length === 384);
  const close = (a: number, b: number) => Math.abs(a - b) < 1e-5;
  check("hashedEmb: parity spot values (ascii)",
    close(embA[149], -0.392232) && close(embA[4], 0.196116) && close(embA[39], -0.196116)
    && close(embA[90], 0.196116) && close(embA[103], -0.196116));
  check("hashedEmb: L2-normalized",
    Math.abs(embA.reduce((s, x) => s + x * x, 0) - 1) < 1e-9);
  check("hashedEmb: deterministic",
    JSON.stringify(embA) === JSON.stringify(hashedFileEmb("C:\\Users\\Aditya\\Downloads\\physics_assignment_3.pdf")));

  // Non-BMP path: emoji are surrogate PAIRS in UTF-16 — Python slices
  // trigrams over the same units, so these values only match if both
  // sides agree on the unit-level windows.
  const embB = hashedFileEmb("C:\\Users\\Aditya\\Documents\\métrage_día_😀.zip");
  check("hashedEmb: parity spot values (non-BMP)",
    close(embB[308], 0.398015) && close(embB[290], 0.298511) && close(embB[39], -0.199007)
    && close(embB[103], -0.199007) && close(embB[240], 0.199007));

  // Different files → different vectors (no degenerate constant output).
  const embC = hashedFileEmb("/x/y/unrelated_video.mp4");
  check("hashedEmb: distinct files differ",
    embA.some((v, i) => Math.abs(v - embC[i]) > 1e-3));
}

// ─── ONNX sidecar parsing ────────────────────────────────────────────
{
  const good = JSON.stringify({
    schemaVersion: 1,
    fileEmb: { kind: "hashed-v1", dim: 384 },
    recipientEmbDim: 4,
    recipients: { alice: [1, 2, 3, 4], bob: [0, 0, 0, 1] },
  });
  check("sidecar: valid parses", parseOnnxSidecar(good) !== null);
  check("sidecar: wrong emb kind rejected",
    parseOnnxSidecar(good.replace("hashed-v1", "minilm")) === null);
  check("sidecar: wrong schema version rejected",
    parseOnnxSidecar(good.replace('"schemaVersion":1', '"schemaVersion":2')) === null);
  check("sidecar: dim-mismatched recipient rejected",
    parseOnnxSidecar(JSON.stringify({
      schemaVersion: 1, fileEmb: { kind: "hashed-v1", dim: 384 },
      recipientEmbDim: 4, recipients: { alice: [1, 2, 3] },
    })) === null);
  check("sidecar: garbage rejected", parseOnnxSidecar("not json") === null);
}

// ─── onnxTopSuggestion ───────────────────────────────────────────────
await (async () => {
  const sidecar = parseOnnxSidecar(JSON.stringify({
    schemaVersion: 1,
    fileEmb: { kind: "hashed-v1", dim: 384 },
    recipientEmbDim: 2,
    recipients: { alice: [1, 0], bob: [0, 1] },
  }))!;
  const hist = mkHistory();

  // Stub scorer: alice scores high, bob low. Verifies the winner, that
  // only sidecar-known friends are scored, and that hand features flow.
  const scoredFriends: string[] = [];
  const score = async (_f: number[], rec: number[], hand: number[]) => {
    scoredFriends.push(rec[0] === 1 ? "alice" : "bob");
    check("onnx: hand features have 7 dims", hand.length === 7);
    return rec[0] === 1 ? 0.9 : 0.2;
  };
  const top = await onnxTopSuggestion(
    "C:\\snaps\\batch_099.dng", 1000, hist, ["alice", "bob", "carol-not-in-sidecar"], sidecar, score);
  check("onnx: top recipient wins", top?.recipientId === "alice");
  check("onnx: probability is the score", top !== null && Math.abs(top.score - 0.9) < 1e-9);
  check("onnx: friends missing from sidecar are skipped",
    !scoredFriends.includes("carol-not-in-sidecar") && scoredFriends.length === 2);

  // All scores under threshold → null (caller falls back to classifier).
  const low = await onnxTopSuggestion(
    "C:\\snaps\\batch_100.dng", 1000, hist, ["alice", "bob"], sidecar, async () => 0.3);
  check("onnx: below threshold → null", low === null);

  // No scorable friends → null without calling the scorer.
  let called = false;
  const none = await onnxTopSuggestion(
    "C:\\snaps\\batch_101.dng", 1000, hist, ["carol-not-in-sidecar"], sidecar,
    async () => { called = true; return 1; });
  check("onnx: no scorable friends → null, scorer untouched", none === null && !called);

  // NaN from the runtime must not win or poison the max.
  const nanSafe = await onnxTopSuggestion(
    "C:\\snaps\\batch_102.dng", 1000, hist, ["alice", "bob"], sidecar,
    async (_f, rec) => (rec[0] === 1 ? NaN : 0.8));
  check("onnx: NaN scores ignored", nanSafe?.recipientId === "bob");
})();

// ─── prestageAckFromQuery (no-ACK fallback) ──────────────────────────
check("prestageAck: sealed + {missing:[]} without assembled stays unconfirmed",
  prestageAckFromQuery({ missing: [] }, true) === null);
check("prestageAck: sealed + assembled:true confirms delivery",
  prestageAckFromQuery({ missing: [], assembled: true }, true)?.ok === true);
check("prestageAck: sealed + assembled:false stays unconfirmed",
  prestageAckFromQuery({ missing: [], assembled: false }, true) === null);
check("prestageAck: legacy plaintext + {missing:[]} keeps compat ok",
  prestageAckFromQuery({ missing: [] }, false)?.ok === true);
check("prestageAck: plaintext with missing chunks stays unconfirmed",
  prestageAckFromQuery({ missing: ["h1"] }, false) === null);
check("prestageAck: null reply stays unconfirmed",
  prestageAckFromQuery(null, true) === null);

// ─── Summary ─────────────────────────────────────────────────────────
console.log(`\npredictor.test.ts: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
