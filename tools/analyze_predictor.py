#!/usr/bin/env python3
"""Offline analyzer for VORP's sanitized predictor export.

The in-app "Predictor metrics" panel gives a glanceable verdict; this is the
rigorous version you run on the exported JSON. It re-derives coverage
INDEPENDENTLY of the app - joining each real send back to its prediction by the
recipient-independent ``fileKeyHash`` - so it cross-checks the in-app numbers
rather than trusting them, and it segments armed-vs-held latency by file type.

Why the independent join matters: before the v0.8.14 measurement fix, the app
joined prediction<->release on the full candidate key, whose recipient slot
disagreed between the eager prediction ("*eager*") and the real send (the actual
recipient). Every release fell through to coveredBy:"none" and the whole
counterfactual read zero. Exports taken after the fix carry ``fileKeyHash`` on
both prediction and release events; this script joins on that and recomputes the
armed-vs-held win from scratch.

Usage:
    python tools/analyze_predictor.py vorp-predictor-export.json

The export is content-free (hashed recipients, no filenames, extension + size
only, timestamps rounded to the minute), so it's safe to hand around.
"""

from __future__ import annotations

import json
import statistics
import sys
from collections import defaultdict

# Windows consoles default to cp1252 and choke on non-ASCII; keep output ASCII.
try:
    sys.stdout.reconfigure(encoding="utf-8")  # type: ignore[attr-defined]
except Exception:
    pass


def pct(n: int, d: int) -> str:
    return "-" if d == 0 else f"{100.0 * n / d:.1f}%"


def fmt_ms(values: list[float]) -> str:
    if not values:
        return "- (no timed releases)"
    mean = statistics.mean(values)
    med = statistics.median(values)
    p90 = sorted(values)[min(len(values) - 1, int(0.9 * len(values)))]
    return f"mean {mean:6.0f} ms   median {med:6.0f} ms   p90 {p90:6.0f} ms   (n={len(values)})"


def fmt_bytes(n: float) -> str:
    for unit in ("B", "KB", "MB", "GB", "TB"):
        if abs(n) < 1024.0:
            return f"{n:,.1f} {unit}"
        n /= 1024.0
    return f"{n:,.1f} PB"


def main() -> int:
    if len(sys.argv) != 2:
        print(__doc__)
        return 2
    with open(sys.argv[1], "r", encoding="utf-8") as fh:
        doc = json.load(fh)

    events = doc.get("events", [])
    predictions = [e for e in events if e.get("type") == "prediction"]
    releases = [e for e in events if e.get("type") == "release"]
    prestages = [e for e in events if e.get("type") == "prestage"]
    evictions = [e for e in events if e.get("type") == "eviction"]

    print(f"\nVORP predictor analysis  |  install {doc.get('installId', '?')}  |  schema v{doc.get('schemaVersion', '?')}")
    print(f"{len(events)} events  |  {len(predictions)} predictions  |  {len(releases)} releases  |  {len(prestages)} prestages\n")

    has_filekey = any("fileKeyHash" in p for p in predictions) and any("fileKeyHash" in r for r in releases)
    if not has_filekey:
        print("!! This export predates the measurement fix (no fileKeyHash). Falling back to")
        print("!! the app's own coveredBy field, which on pre-fix exports is always 'none'.")
        print("!! Take a fresh export from a build with the join fix to get real numbers.\n")

    # -- Independent re-join: release -> most recent prior prediction, by file --
    # Index predictions by recipient-independent file identity.
    preds_by_file: dict[str, list[dict]] = defaultdict(list)
    for p in predictions:
        preds_by_file[p.get("fileKeyHash", "")].append(p)
    for lst in preds_by_file.values():
        lst.sort(key=lambda e: e.get("ts", 0))

    armed_ms: list[float] = []
    held_ms: list[float] = []
    covered = 0
    recipient_guesses = 0
    recipient_correct = 0
    armed_ms_by_ext: dict[str, list[float]] = defaultdict(list)
    held_ms_by_ext: dict[str, list[float]] = defaultdict(list)

    for r in releases:
        fk = r.get("fileKeyHash")
        prior = None
        if has_filekey and fk:
            cands = [p for p in preds_by_file.get(fk, []) if p.get("ts", 0) <= r.get("ts", 0)]
            prior = cands[-1] if cands else None
            covered_by = "armed" if (prior and prior.get("armed")) else ("held" if prior else "none")
        else:
            covered_by = r.get("coveredBy", "none")  # trust the app on pre-fix exports

        if covered_by != "none":
            covered += 1
        ms = r.get("msToComplete")
        ext = r.get("fileExt") or "(none)"
        if isinstance(ms, (int, float)):
            if covered_by == "armed":
                armed_ms.append(float(ms))
                armed_ms_by_ext[ext].append(float(ms))
            elif covered_by == "held":
                held_ms.append(float(ms))
                held_ms_by_ext[ext].append(float(ms))

        # Recipient accuracy uses the in-app predictedCorrect flag: recomputing
        # offline would require knowing the pseudonym of the empty-guess string.
        pc = r.get("predictedCorrect")
        if isinstance(pc, bool):
            recipient_guesses += 1
            if pc:
                recipient_correct += 1

    # -- Headline: the causal win --
    print("-- Causal pre-staging win -----------------------------------------")
    print(f"  armed (pre-staged): {fmt_ms(armed_ms)}")
    print(f"  held  (baseline)  : {fmt_ms(held_ms)}")
    if armed_ms and held_ms:
        delta = statistics.mean(held_ms) - statistics.mean(armed_ms)
        verdict = "HELPS" if delta > 0 else "HURTS"
        print(f"  delta (held - armed): {delta:+.0f} ms  ->  pre-staging {verdict}")
    else:
        print("  delta: not computable - need timed releases in BOTH arms.")
        print("         (hold-out rate is 5%, so held samples accrue slowly.)")
    print()

    # -- Coverage / waste / recipient accuracy --
    print("-- Predictor quality ----------------------------------------------")
    print(f"  hit rate (sends foreseen)   : {pct(covered, len(releases))}  ({covered}/{len(releases)})")
    print(f"  recipient accuracy          : {pct(recipient_correct, recipient_guesses)}  ({recipient_correct}/{recipient_guesses})")

    ok_prestages = [e for e in prestages if e.get("ok")]
    bytes_staged = sum(e.get("bytesSent", 0) for e in ok_prestages)
    # Sanitized prestage events carry no fileKeyHash, so offline we can't subtract
    # the released bytes per-file; report total staged as the waste ceiling. The
    # in-app bytesPrestagedOrphan does the precise split (it has the un-hashed key).
    print(f"  bytes pre-staged            : {fmt_bytes(bytes_staged)}")
    print(f"  wasted-byte ceiling         : {fmt_bytes(bytes_staged)}  (staged bytes; see in-app panel for the released/orphan split)")
    print(f"  bytes evicted               : {fmt_bytes(sum(e.get('bytesEvicted', 0) for e in evictions))}")
    print()

    # -- Per-extension segmentation: where does pre-staging pay off? --
    exts = sorted(set(armed_ms_by_ext) | set(held_ms_by_ext))
    if exts:
        print("-- Armed vs held by file type -------------------------------------")
        print(f"  {'ext':<8} {'armed (n)':>14} {'held (n)':>14} {'delta':>10}")
        for ext in exts:
            a = armed_ms_by_ext.get(ext, [])
            h = held_ms_by_ext.get(ext, [])
            a_s = f"{statistics.mean(a):.0f}ms ({len(a)})" if a else "- (0)"
            h_s = f"{statistics.mean(h):.0f}ms ({len(h)})" if h else "- (0)"
            d_s = f"{statistics.mean(h) - statistics.mean(a):+.0f}ms" if a and h else "-"
            print(f"  {ext:<8} {a_s:>14} {h_s:>14} {d_s:>10}")
        print()

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
