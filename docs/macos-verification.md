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
