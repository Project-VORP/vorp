// Focused reproducer for the intermittent multi-channel livelock.
//
//   pnpm -C packages/core build && node packages/core/bench/livelock-repro.mjs
//
// Runs the WAN p5 scenario (5 channels, 40 ms latency, lossless) in a loop with
// a short watchdog. On the first stall it dumps sender + receiver state so we can
// see WHICH side is stuck and on what — sender sent everything and is waiting for
// acks, or receiver is missing chunks it never got. Lossless link, so a missing
// chunk means it was never *sent*, which points straight at the queue/retransmit
// logic rather than loss.

import { runOne } from "./engine-bench.mjs";

const SCENARIO = { sizeMB: 10, linkMbps: 100, latencyMs: 40, loss: 0.0, parallel: 5 };
const MAX_TRIES = 40;

async function main() {
  for (let i = 1; i <= MAX_TRIES; i++) {
    const r = await runOne({ ...SCENARIO, watchdogMs: 15_000 });
    const s = r.senderProg, rc = r.recvProg;
    const tag = r.stalled ? "STALL" : "ok";
    console.log(
      `try ${String(i).padStart(2)}: ${tag.padEnd(5)} wall=${r.wallSec.toFixed(1)}s ` +
      `retries=${r.retries} ` +
      `sender[acked=${s?.ackedChunks}/${s?.totalChunks} inFlight=${s?.inFlight}] ` +
      `recv[got=${rc?.chunksReceived}/${rc?.totalChunks}]`,
    );
    if (r.stalled) {
      console.log("\n── STALL CAPTURED ─────────────────────────────────────────");
      console.log("sender progress:", JSON.stringify(s, null, 2));
      console.log("receiver progress:", JSON.stringify(rc, null, 2));
      const senderDone = s && s.ackedChunks >= s.totalChunks;
      const recvDone = rc && rc.chunksReceived >= rc.totalChunks;
      console.log(`\nDiagnosis:`);
      console.log(`  receiver has all chunks: ${recvDone}  (got ${rc?.chunksReceived}/${rc?.totalChunks})`);
      console.log(`  sender thinks all acked: ${senderDone}  (acked ${s?.ackedChunks}/${s?.totalChunks})`);
      if (rc && !recvDone) {
        console.log(`  → receiver is MISSING ${rc.totalChunks - rc.chunksReceived} chunk(s) on a lossless link`);
        console.log(`    ⇒ those chunks were never SENT — queue/retransmit lost track of them.`);
      } else if (recvDone && !senderDone) {
        console.log(`  → receiver complete but sender never saw the acks (SACK delivery / completion race).`);
      }
      return;
    }
  }
  console.log(`\nNo stall in ${MAX_TRIES} tries. It's intermittent; try again or raise MAX_TRIES.`);
}

main().catch((e) => { console.error(e); process.exit(1); });
