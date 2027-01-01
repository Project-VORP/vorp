# Apple Silicon verification

The Mac client is experimental. Windows remains the supported release. See the
[capability table](../README.md#desktop-platform-readiness) for unavailable integrations.

## Native retest on 1 January 2027

At `4bde256` on Apple Silicon macOS 27.3 (26C62), Node 22.24.0 and
pnpm 10.33.0, all 63 Rust tests, 48 predictor tests, 8 desktop integration
tests and all five core suites passed. The desktop build produced an arm64
debug executable with `cargo build --locked --no-default-features` in
`apps/desktop/src-tauri`. Both hosted checks passed for this revision.

A temporary Vite probe ran in the native WKWebView with loopback API and
signaling URLs. Submitting the empty sign-in form displayed “Email and
password required”. The probe then called the native receive commands
directly in the default receive folder.

- A zero-byte file and a 100 KiB file written second half first matched
  their expected bytes. A same-name receive preserved both files.
- Closing after one of ten bytes failed. Neither that receive nor a
  cancelled receive left a partial file.
- All 128 nested Unicode files matched the source bytes after extraction.
  The 2 GiB stream matched SHA-256
  `0d6720ee604b674dc80514a9b6e539a17321af8b7b634a65240042d2aa3dfc8c`.
- `xattr -p com.apple.quarantine` returned a nonempty value for all 133
  outputs (four standalone files, the extracted root and 128 nested files).
  The receive fixtures were removed after verification.

Authenticated sign-in, Windows peer transfers and packaged updates remain open.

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
| G4 Recovery and receive safety | BLOCKED | Local streaming and archive checks passed. Live folder permission revocation, device interruption and retry, session expiry, Finder behavior and quarantine on packaged builds and external volumes remain open. |
| G5 Native lifecycle and optional features | BLOCKED | Deferred until two-device testing passes. Terminal and bridge require separate review. |
| G6 Distribution | BLOCKED | No packaged install, Developer ID signing, notarization, update selection, rollback or approval for public distribution. Keep Mac updates disabled. |

## PR and implementation plan audit

The user story runs from choosing a file or folder for an accepted friend,
through the API and signaling service, to the receiver publishing the expected
bytes and both clients showing the outcome. A local IPC receive proves the
disk boundary. It does not exercise an authenticated sender or the signaling
and fallback routes.

PR #5 at `d2100fa` provides desktop platform gating and unsigned arm64 CI.
PR #7 is based on #5 and adds receive hardening. Review #5 first. While
both upstream PRs target `main`, use [the fork comparison](https://github.com/maybemnv/vorp/compare/fix/cross-platform-readiness...feat/macos-arm64-port)
for the port-only diff.

| Plan task | Audit result |
| --- | --- |
| 1. Native baseline | Apple Silicon build and 50 baseline Rust tests passed. Earlier local WKWebView launch evidence covers sign-in rendering, synthetic chat windows, IPC and loopback configuration. Windows baseline remains open. |
| 2. Account and peer lifecycle | No authenticated two-account run. Login, presence, reconnect, expiry, revocation, logout, passkeys and deep links remain open. |
| 3. Transfer parity and route selection | Local WKWebView channel and native IPC evidence only. Both directions with a real Windows peer, actual route selection, drag/drop and peer memory measurements remain open. |
| 4. Receive and recovery | 61 port Rust tests passed, including the named receive regressions. The earlier native IPC run covered colliding names, partial files, nested archives and the 2 GiB hash. Live recovery, permission revocation and packaged quarantine behavior remain open. |
| 5–7. Native lifecycle and advanced features | Post-MVP. macOS login items, sleep assertions, notifications, watcher and pre-stage behavior, and the shared terminal/bridge workflow still need implementation or native verification as specified in the plan. |
| 8. Distribution | Unsigned arm64 CI is configured. Packaged install, signing, notarization, update selection and rollback remain open. |

### Fresh checks on Apple Silicon

- PR #5: 50 Rust library tests passed at `d2100fa`.
- PR #7: at the audited head `a643bdc` plus the delta fixture correction,
  frozen installation, core and desktop builds, desktop tests, TypeScript
  checks for desktop/API/signaling, and locked Cargo check passed. The native
  Rust library suite passed 61 tests at `a643bdc`.
- The delta fixture failed on Node 26.15.1 before the correction. It sliced a
  pooled Buffer's backing allocation without its byte offset. After applying
  the offset, the complete core suite passed on Node 22.24.0 and Node 26.15.1.
  This correction changes test data only.
- In a fresh Chrome context with nonlocal requests blocked, the dev
  `/app.html` redirected to `/` on the unauthenticated web path. This checkout
  has no landing `index.html`, so that route returned 404. Use the native
  app for sign-in verification. No authenticated API or data result was
  observed during this audit.

**Gate verdict:** Apple Silicon build and local receive checks pass within
their tested scope. The port remains below the MVP gate until the Windows
baseline, authenticated peer flow, real transfers and live safety checks
pass. Public distribution remains blocked separately.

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

### Receive follow-up on macOS 27.3

The initial probe selected reveal for inert .command, .sh, .exe and .app
fixtures and found missing quarantine metadata. At `579c32d`, the native
suite passed 63 tests, desktop tests passed 48 predictor and 8 integration
cases, and the desktop build and locked Cargo check passed.

- Foundation writes the VORP download marker and reads it back from a
  fresh URL. Tests covered an inert app directory, a Unicode script, missing
  paths, symlinks, direct file writes, streamed publication, the extracted
  root and a nested file. Three receive tests failed before integration and
  passed after it. Check Gatekeeper on a packaged build and test external
  volumes before release.
- A loopback server returned one byte with a valid HTTP length. The native
  download previously accepted it for a ten-byte queue item. The test now
  accepts an announced size of one and rejects ten and zero.
- Native Inbox Accept and polling share download, extraction and acknowledgment.
  Tests cover retry after failed extraction and acknowledgment. Checkpoints
  last for the current session. Restart during acknowledgment or a lost
  server reply still requires a live recovery test.

## Two-device run sheet

Run `node tools/macos-transfer-fixtures.mjs generate SOURCE_DIR` with a new
directory. Send the files under `sizes/` individually and the `nested/`
folder as an archive. Recreate the same layout in a disposable receiver
directory and copy the trusted sender's `.macos-transfer-manifest.json`
into its root. Run `node tools/macos-transfer-fixtures.mjs verify RECEIVED_DIR`.
Test collisions in a separate directory so the original file and renamed
copy can be checked independently. Local generation and verification passed
for all 139 files on Node 22 and 26. A one-byte change failed verification.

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
