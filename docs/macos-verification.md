# Apple Silicon verification

The Mac client is experimental. Windows remains the supported release. See the
[capability table](../README.md#desktop-platform-readiness) for unavailable integrations.

## Local run on 31 December 2026

Upstream main was `15cc32ed88d4ea56cfd4b3685fc1828aa692917e`.
The baseline includes [readiness PR #5](https://github.com/Project-VORP/vorp/pull/5)
at `d2100faf0d04eae6211a1ace18337404881f26fe`. This run used an Apple M5,
macOS 27.3 (26C62), Node 22.24.0, pnpm 10.33.0 and Rust 1.101.0
(`aarch64-apple-darwin`). Only this OS version was exercised locally.
No minimum supported OS has been established.

| Gate | Result | Evidence and outstanding work |
| --- | --- | --- |
| G0 Baseline | BLOCKED | Mac baseline passed 50 native tests. No Windows build or test device was available. |
| G1 Native build and launch | PASS | The commands below passed. WKWebView rendered sign-in and both synthetic chat windows. IPC returned the expected unsupported login-item error. The Windows integration flag was absent and the native updater plugin is Windows-only. |
| G2 Account and presence | BLOCKED | Requires a controlled API and signaling service with two accepted test accounts. Verify login, relaunch, presence, reconnect, expiry, revocation and logout. Check that only one authenticated socket survives. Exercise passkeys and deep links separately. |
| G3 Transfers | BLOCKED | No real Windows peer. The local channel check below only exercises WKWebView. |
| G4 Recovery and receive safety | BLOCKED | Local streaming and archive checks passed. Live folder permission revocation, device interruption and retry, session expiry, Finder behavior and quarantine integration remain open. |
| G5 Native lifecycle and optional features | BLOCKED | Deferred until two-device testing passes. Terminal and bridge require separate review. |
| G6 Distribution | BLOCKED | No packaged install, Developer ID signing, notarization, update selection, rollback or approval for public distribution. Keep Mac updates disabled. |

## Reproduce the build

Run from the repository root on Apple Silicon. The loopback addresses below
isolate the shell check. For sign-in use controlled test services and verify
the effective URLs first. Omitting the overrides can select live services.

```sh
export VITE_API_URL=http://127.0.0.1:39401
export VITE_SIGNAL_URL=ws://127.0.0.1:39402
pnpm install --frozen-lockfile
pnpm build:core
pnpm -C packages/core test
pnpm -C apps/desktop test
pnpm -C apps/desktop exec tsc --noEmit
pnpm -C apps/api exec tsc --noEmit
npx -y -p typescript@5.9.3 tsc --noEmit -p apps/signaling
pnpm build:desktop
cargo check --locked --manifest-path apps/desktop/src-tauri/Cargo.toml
pnpm -C apps/desktop test:rust
cargo test --locked --lib --manifest-path apps/desktop/src-tauri/Cargo.toml
pnpm -C apps/desktop tauri dev
```

The baseline debug binary had SHA-256
`133014feae2360e237f13022b996fc894dc1871a7a96fab9f37a750981b0f344`.
A local development probe in the same binary checked both endpoint values,
opened both chat windows through IPC and confirmed that each rendered the
fixture name. Two local peer connections with no ICE servers transferred
32 × 16,384 bytes on an unordered channel with zero retransmissions.
The queue reached 524,288 bytes and fired `bufferedamountlow` at a 65,536-byte
threshold. Web Crypto returned a 32-byte SHA-256 digest. The passkey API was
present. Credential use and drag and drop still require interactive checks.

## Receive checks

On the port branch, the full Rust suite passed 61 tests. Before the fix,
eight new assertions reproduced failures involving incomplete receives,
changed destinations, collisions, disk space, and archive extraction.
Native IPC confirmed that the baseline accepted a one-byte write for an
announced ten-byte receive. The patched build rejected it and removed the
staging output.

Both the default and a user-selected directory passed native IPC checks.
The original collision file survived, the 0-byte and 102400-byte files
matched, abort left no partial output, and all 128 nested Unicode file
hashes matched. A truncated archive and an oversized disk allocation were
rejected. The archive failure regression also verifies that an extraction
error reaches the receiver and leaves the original archive available.

Two baseline 2 GiB local IPC runs stalled at 1165754368 and 1183318016
bytes. Changing the Mac window policy to throttle inactive WebViews let a
baseline build finish in an isolated run. The patched debug binary
(SHA-256 `3de3bf9e8977a8ab2ba92d9766f41ceff3316b0d2e874d2890f951a8c857f8f8`)
also completed the receive in 5.575 seconds with the expected SHA-256
`0d6720ee604b674dc80514a9b6e539a17321af8b7b634a65240042d2aa3dfc8c`.
Its native host RSS was 114224 KiB before the 2 GiB case and peaked at
114848 KiB during that case. These are local IPC results. End-to-end
memory on both peers and the WebKit subprocess still need measurement.

Use disposable directories. Run the Rust tests filtered by
`receive_stays_in_selected_directory`, `receive_collision_preserves_original`
and `receive_abort_cleans_partial_output`. Also run the full suite for
archive extraction, out-of-order writes, free space and open policy.

Inert .command, .sh, .exe and .app fixtures all selected reveal. The current
Mac download marker left their metadata unchanged. A separate Foundation
probe on the same volume set and read back quarantine properties on all four
fixtures. A missing file produced Cocoa errors 4 on write and 260 on read.
The bundle's nested file retained its original attributes. No fixture ran.
Before release, integrate marking across receive paths, verify fresh readback
and surface failures. Confirm behavior on packaged builds and external volumes.

## Two-device run sheet

Generate zero-filled files with the final byte set to 0x21 for nonempty
files. Include 128 nested UTF-8 filenames and a pre-existing same-name
file with different content. Compare relative paths and each file's SHA-256
using `shasum -a 256` and PowerShell `Get-FileHash -Algorithm SHA256`.

| Direction | Bytes per fixture | Route, hashes, elapsed time, memory, final state |
| --- | --- | --- |
| Mac → Windows | 0, 102400, 716799, 716800, 716801, 10485760, 104857599, 104857600, 104857601, 1073741824, 2147483648, folder | BLOCKED, no paired run |
| Windows → Mac | Same set | BLOCKED, no paired run |

Signaling requires a connected socket, an online friend and 1–716800 bytes.
The offline local outbox accepts up to 104857600 bytes with a source path
on a native client outside an outbox retry. Record the actual route for each
run, including warm and cold direct WebRTC, forced TURN, encrypted relay and
pre-staged release when enabled. Leave any unavailable route blocked.

For each attempt record the gate, both commit and binary hashes, machines,
OS versions, direction, route, byte count, sender and receiver SHA-256,
elapsed time, expected and observed UI states, evidence location and
PASS, FAIL or BLOCKED. Sample baseline and peak resident memory on both
devices across sizes through 2 GiB. Confirm delivery only after checking
the final bytes. Keep account details and raw logs local.
