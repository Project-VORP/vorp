# VORP

Send files to your friends, straight from your computer to theirs. VORP watches for the file you're about to send, guesses who it's for, and has it moving before you click.

- Website: https://vorpit.com
- Download (Windows): https://github.com/Project-VORP/vorp-releases/releases/latest
- License: [AGPL-3.0](LICENSE)

VORP is a Windows desktop app (Tauri 2: Rust + React) backed by a small API and a signaling server, both on Cloudflare Workers. It's free, and this repo is the whole thing apart from the marketing website.

---

## What's different about it

Most file sharing is "upload to a server, send a link, the other person downloads it". VORP skips the server whenever it can, and tries to start before you ask.

| | Typical file sharing | VORP |
|---|---|---|
| Where the bytes go | Up to a cloud server, then down again | Directly between the two computers (WebRTC). A server is only used when a direct path can't be made, or the friend is offline. |
| When it starts | When you click send | Often earlier. An on-device predictor spots a likely send and pre-stages it, so the click just releases it. |
| Size limit | Usually a few GB | None for direct sends. Big files are streamed from disk in chunks, so memory use stays flat. |
| Who you send to | Anyone with the link | Only accepted friends. There are no public links. |
| Re-sending a changed file | The whole file again | Content-defined chunks (FastCDC + BLAKE3) let the receiver skip chunks it already has. Used today by pre-staging; general re-send dedup is still being wired up. |

Two extras sit on the same P2P plumbing:

- **Shared Claude terminal.** The host runs their own `claude` (Claude Code) in a pseudo terminal; friends watch it live in a real terminal window, and can type only if the host allows it.
- **AI workspaces.** A shared space with files on one side and one AI thread on the other. Files still move P2P between members; the server keeps a readable copy only for the AI.

---

## How a send works

When you send a file, VORP walks down this ladder and uses the first path that works. Each step falls through to the next on failure.

| # | Path | When | What happens |
|---|---|---|---|
| 1 | **Pre-staged release** | The predictor already staged this file for this friend | The receiver already holds the bytes (pushed P2P into their chunk store, or encrypted in the short-lived S3 pre-warm area). Clicking send just releases it. |
| 2 | **Small file over signaling** | Friend online, file ≤ 700 KB | Sent inside the existing signaling WebSocket. No WebRTC setup, so it lands in well under a second. |
| 3 | **Warm P2P** | A WebRTC connection to this friend is already open | Sent on the already-negotiated data channels. |
| 4 | **Cold P2P** | Friend online, no warm connection | A fresh WebRTC connection: direct first, then through a TURN relay if NAT gets in the way. |
| 5 | **Local outbox** | Friend offline, file on disk, ≤ 100 MB | Nothing is uploaded. VORP keeps a reference to the file and sends it P2P the moment the friend comes online. |
| 6 | **Offline relay (queue)** | Everything else (friend offline and file big, or P2P failed) | The file is encrypted in chunks on your machine and uploaded to S3. The friend's app downloads and decrypts it when they're back. Relay copies expire after 2 days. |

Folders are packed into a single archive first, so a folder of 30,000 small files is one transfer instead of 30,000 handshakes. Received folders are unpacked with strict path checks.

---

## The transfer engine

`packages/core/src/engine.ts` moves bytes over WebRTC data channels. The idea is to stop re-implementing TCP in userspace and let the data channel's own buffer do flow control.

- **Four channels, our own reliability.** Each transfer opens 4 unordered data channels with retransmits turned off (`maxRetransmits: 0`), and stripes chunks across them. The engine handles loss itself, so one slow or lost packet doesn't stall the others (no head-of-line blocking).
- **Backpressure from the browser.** Send until `bufferedAmount` is full, resume on `bufferedamountlow`. No congestion windows or polling loops.
- **Batched SACKs.** The receiver acknowledges with one bitmap every 50 ms (or every 64 chunks) instead of one ACK per chunk. Missing chunks are resent on an adaptive timeout (Jacobson/Karels over measured RTT).
- **Forward error correction.** One XOR parity chunk per 8 data chunks, so a single lost chunk in a stripe is rebuilt without a round trip.
- **Write in place.** The receiver writes each chunk straight to its offset in the output, so there's no reassembly copy. Large files stream to and from disk, which is why there's no size cap.

`packages/core` also contains pieces that aren't switched on in the app yet: an adaptive tuner for chunk size and channel count (`adaptive.ts`) and a bridge for running the sender in a Web Worker (`engineWorkerBridge.ts`).

The engine has its own test suite (`pnpm -C packages/core test`): delivery, scale, regressions (zero-byte files, closes during flush, bad parity) and timing under throttled timers and slow links.

---

## Prediction and pre-staging

This is the "guesses what you're sending" part. It runs entirely on your machine.

1. **Watch.** `watcher.rs` watches Downloads, Desktop, Documents and the folders you send from most, and reports new or changed files.
2. **Score.** `predictor.ts` ranks which friend a file is likely for, using how often you send to them, which file types you send them, time of day, and how recently you sent. An optional small ONNX model (run with the pure-Rust `tract-onnx`) can replace the hand-tuned scoring; without one, the heuristic is used.
3. **Stage.** On a confident guess, VORP prepares the send ahead of time:
   - **P2P push:** the file is split into content-defined chunks (FastCDC, BLAKE3 hashes) and the missing chunks are pushed over a warm WebRTC connection into the friend's local chunk store. At send time only a small manifest is sent, and the friend assembles the file from chunks they already have.
   - **Pre-warm upload:** for friends without a warm connection, the file is encrypted (AES-256-GCM, fresh key per file) and uploaded to a short-lived S3 area that is deleted after a day. The send click hands over the key.
4. **Measure.** Every prediction, release and eviction is logged locally so hit rate and wasted bytes can be measured.

A "sealed" variant (push ciphertext early and only release the key on click) is built and tested in `prestage_seal.rs` but isn't switched on yet. See `docs/sealed-prestage-design.md`.

---

## Security model

What VORP does today, and where its limits are. If you find something wrong, see [SECURITY.md](SECURITY.md).

**In place**

- **Encryption in transit.** Direct and TURN-relayed transfers use WebRTC, which encrypts every data channel with DTLS. Everything else is HTTPS/WSS.
- **Offline relay files are encrypted on your machine** (chunked AES-256-GCM) before upload, and the relay copies expire after 2 days.
- **Friends only.** The API and signaling server only let accepted friends send to, see the presence of, or connect to each other. Blocks are enforced server-side.
- **Signed-in sockets.** The signaling server checks each connection's session token (HS256 JWT) and stamps the real sender on every relayed message, so nobody can act as another user.
- **Accounts:** bcrypt passwords, single-use email codes, TOTP two-factor with single-use backup codes, passkeys, rate limits on login, codes and uploads.
- **Receiving safely.** Received names are sanitized (no `..`, drive letters, alternate data streams or reserved Windows names), files land in `~/VORP` without overwriting anything, chunk layouts and free disk space are checked before assembly, and files are tagged with Mark-of-the-Web. Only plainly safe types (photos, video, audio, documents) open directly; anything else is shown in its folder.
- **The app asks first** before a friend can type into your shared terminal (which means they can run commands through Claude), and before any send started by the Claude plugin.
- **Signed updates.** Updates are signed (minisign / Ed25519) and verified by the app before install. The release script re-downloads the hosted installer and checks it against the signature.

**Known limits** (we'd rather say so than over-claim)

- **Not yet end-to-end against the server.** WebRTC encryption keys are exchanged through the signaling server without independent identity checks, so a compromised signaling server could in principle sit in the middle. The fix is per-device identity keys with fingerprint checks, which isn't built yet.
- **Small files (≤ 700 KB) sent over signaling** are protected by TLS in transit but are not separately encrypted, so the signaling server can read them.
- **Offline relay keys are stored by the API** next to the queue entry, so someone with access to both the database and the bucket could decrypt relayed files. Wrapping keys to the recipient's device key is planned.
- **AI workspaces** keep a readable copy of workspace files (text or images) on the server so the AI can answer questions. Questions are answered by a hosted model (NVIDIA API).

---

## Architecture

```
                         HTTPS                       ┌────────────────────────────┐
   ┌──────────────┐ ───────────────────────────────> │  API (Cloudflare Worker)   │
   │              │   accounts, friends, presence,   │  apps/api routes on Hono   │──> DynamoDB
   │  VORP app    │   relay queue, workspaces, TURN  │  via an Express-style shim │──> S3 (relay, pre-warm)
   │  (Tauri 2)   │                                  └────────────────────────────┘──> NVIDIA API (workspaces)
   │              │        WSS (signed in)           ┌────────────────────────────┐
   │  Rust + React│ <──────────────────────────────> │  Signaling (Worker +       │
   │              │   offers, answers, ICE, small    │  Durable Object)           │
   └──────┬───────┘   files, presence, invites       └────────────────────────────┘
          │
          │  WebRTC data channels (DTLS), direct or via Cloudflare TURN
          v
   ┌──────────────┐
   │ Friend's app │
   └──────────────┘
```

| Part | Where | What it does |
|---|---|---|
| Desktop app | `apps/desktop` | React UI in a Tauri 2 WebView2 window; Rust for disk I/O, chunking, encryption, file watching, the local plugin bridge, the shared terminal, Windows toasts and auto-update. |
| Transfer engine | `packages/core` | WebRTC transfer engine and the delta-sync protocol. Framework-agnostic TypeScript. |
| API | `apps/api`, served by `workers/api` | Express-style routes run on Cloudflare Workers through `workers/api/src/express-shim.ts` (on Hono). DynamoDB for data, S3 for relay files. |
| Signaling | `apps/signaling` | WebSocket server on a Cloudflare Durable Object: presence, WebRTC negotiation, small files, invites. |
| Claude plugin bridge | `apps/desktop/src-tauri/src/bridge.rs`, `assets/vorp-mcp.mjs` | A loopback-only HTTP endpoint (random port, bearer token) so your own Claude Code can send files to friends through VORP. Every such send needs your OK in the app. |

### Tech stack

| Layer | Technology |
|---|---|
| Desktop shell | Tauri 2 (Rust), WebView2 |
| UI | React 18, Vite, TypeScript, Tailwind |
| P2P transport | WebRTC data channels, Cloudflare TURN (public TURN as a fallback) |
| Chunking / hashing | FastCDC, BLAKE3 |
| Encryption at rest / relay | AES-256-GCM (Rust `aes-gcm`, Web Crypto) |
| On-device model | ONNX via `tract-onnx` (optional) |
| API | Cloudflare Workers, Hono, Express-compatible shim |
| Signaling | Cloudflare Workers + Durable Objects |
| Storage | AWS DynamoDB, AWS S3 |
| Email | Resend |

---

## Repo layout

```
apps/
  desktop/            Tauri app
    src/              React UI (App.tsx, workspaces, shared terminal, predictor)
    src-tauri/src/    Rust: transfers, chunk store, queue crypto, watcher, bridge, terminal
  api/                API routes (accounts, friends, queue, storage, workspaces, ...)
  signaling/          Signaling Worker + Durable Object
packages/
  core/               Transfer engine, delta-sync protocol + tests
workers/
  api/                Cloudflare Worker entry for the API (+ express shim)
tools/
  models/             Training/export scripts for the optional ONNX predictor
  p2p-transfer/       Standalone browser P2P transfer experiment
docs/                 Design notes (delta sync, sealed pre-staging, ...)
```

---

## Build and run

**Needs:** Node 22, pnpm 10, and (for the desktop app) Rust with the MSVC toolchain on Windows.

```bash
pnpm install
pnpm build:core            # the apps import @vorp/core, so build it first
```

**Desktop app**

```bash
cd apps/desktop
pnpm tauri dev             # full app window
# or: pnpm dev             # just the UI in a browser at http://localhost:1420/app.html
```

By default the app talks to the hosted API and signaling server. To point it at your own, set `VITE_API_URL` and `VITE_SIGNAL_URL` in `apps/desktop/.env.local`.

**Signaling server (local)**

```bash
pnpm dev:signaling         # wrangler dev
```

**Tests and checks** (the same ones CI runs)

```bash
pnpm -C packages/core test                 # transfer engine + delta sync
pnpm -C apps/desktop test                  # predictor and desktop integration tests
pnpm -C apps/desktop test:rust             # Rust unit tests (cargo test --lib)
pnpm -C apps/api exec tsc --noEmit
pnpm -C apps/desktop exec tsc --noEmit
```

### Desktop platform readiness

Windows is the supported desktop release. The Apple Silicon CI job compiles and tests the native host without release credentials. A macOS release also needs runtime verification with a Windows peer and signed Mac update artifacts.

| Integration | Windows | macOS and other non-Windows builds | Required for basic transfer |
| --- | --- | --- | --- |
| Launch at login | Registers the app through the Run registry | Unavailable | No |
| Transfer sleep prevention | Requests a Windows idle-sleep assertion during active transfers | Unavailable. Transfers can run while the system is awake | No |
| Shared-terminal viewer | Opens a native console window | Unavailable | No |
| Shell and notifications | Explorer Quick Send, taskbar badges and interactive toast actions | Receive in the app. Native notifications depend on OS permissions | No |
| Received-file provenance | Writes Mark of the Web on filesystems that support it | macOS writes and verifies quarantine metadata on native receives. Packaged builds and external volumes still need testing. Finder reveals folders and files outside the safe-open allowlist | Safe handling is required |
| Automatic and manual updates | Uses the official signed Windows update feed | Unavailable until platform artifacts are verified | No |

See [Apple Silicon verification](docs/macos-verification.md) for local results and the remaining Windows interoperability checks.

### Running your own servers

Both servers deploy with `wrangler deploy` from `workers/api` and `apps/signaling`. Non-secret settings (table names, bucket, region) live in their `wrangler.toml`. Secrets are set with `wrangler secret put`:

| Worker | Secret | What for |
|---|---|---|
| API | `JWT_SECRET` | Signs session tokens. Must match the signaling server's. |
| API | `VORP_AWS_KEY_ID`, `VORP_AWS_SECRET` | DynamoDB and S3 access |
| API | `CF_TURN_KEY_ID`, `CF_TURN_API_KEY` | Minting Cloudflare TURN credentials |
| API | `RESEND_API_KEY` | Sending email codes |
| API | `NVIDIA_API_KEY` | AI workspaces |
| API | `ADMIN_SECRET` | The owner console |
| Signaling | `JWT_SECRET` | Verifying session tokens (with `SIGNAL_REQUIRE_AUTH = "1"`) |

`tools/rotate-jwt-secret.sh` sets a fresh shared `JWT_SECRET` on both workers.

---

## Contributing

Issues and pull requests are welcome. Please run the checks above before opening a PR. For security problems, email instead of opening an issue (see [SECURITY.md](SECURITY.md)).

## License

VORP is open source under the [GNU AGPL-3.0](LICENSE). You can use, change and share the code. If you run a changed version as a service for other people, you have to share your changes too. The VORP name and logo aren't covered by the license.
