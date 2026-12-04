// Sweep the per-channel send-buffer cap (HIGH_WATER) to pick a measured value.
//
//   pnpm -C packages/core build && node packages/core/bench/highwater-sweep.mjs
//
// The default 1 MB cap underfills fast links (the channel drains faster than the
// bufferedamountlow refill round-trip). This sweeps the cap across a fast LAN, a
// typical WiFi link, and a slow/lossy link, so we can raise it where it helps
// without re-introducing bufferbloat where it hurts. Goodput is model-relative —
// read the trend across rows of one column, not the absolute Mbps.

import { runOne } from "./engine-bench.mjs";

const KB = 1024, MB = 1024 * 1024;
const CAPS = [512 * KB, 1 * MB, 2 * MB, 4 * MB, 8 * MB];
const LINKS = [
  ["LAN  1Gbps  1ms  p8", { sizeMB: 8,  linkMbps: 1000, latencyMs: 1,  loss: 0,    parallel: 8 }],
  ["WiFi 100Mb  8ms  p5", { sizeMB: 10, linkMbps: 100,  latencyMs: 8,  loss: 0,    parallel: 5 }],
  ["WAN  100Mb  40ms p5", { sizeMB: 10, linkMbps: 100,  latencyMs: 40, loss: 0,    parallel: 5 }],
  ["Lossy 100Mb 40ms 2%", { sizeMB: 10, linkMbps: 100,  latencyMs: 40, loss: 0.02, parallel: 5 }],
];

function capLabel(c) { return c >= MB ? `${c / MB}MB` : `${c / KB}KB`; }

async function main() {
  console.log("\nHIGH_WATER sweep — model-goodput (Mbps) by per-channel buffer cap. Higher = better fill.\n");
  const header = ["link".padEnd(22), ...CAPS.map((c) => capLabel(c).padStart(9))].join(" ");
  console.log(header);
  for (const [name, cfg] of LINKS) {
    const cells = [];
    let best = -1, bestCap = null;
    for (const cap of CAPS) {
      // Two runs per cell, keep the better — the model has run-to-run jitter.
      let g = 0;
      for (let k = 0; k < 2; k++) {
        const r = await runOne({ ...cfg, highWater: cap, watchdogMs: 30_000 });
        if (r.ok && r.goodputMbps > g) g = r.goodputMbps;
      }
      cells.push(g);
      if (g > best) { best = g; bestCap = cap; }
    }
    const row = cells
      .map((g, i) => {
        const s = g.toFixed(0).padStart(9);
        return CAPS[i] === bestCap ? `\x1b[32m${s}\x1b[0m` : s;
      })
      .join(" ");
    console.log(`${name.padEnd(22)} ${row}   best=${capLabel(bestCap)}`);
  }
  console.log("\nGreen = best cap for that link. Pick the smallest cap that's near-best across the");
  console.log("fast rows without hurting the slow/lossy row (deeper buffer = more bufferbloat there).\n");
}

main().catch((e) => { console.error(e); process.exit(1); });
