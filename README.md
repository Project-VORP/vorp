# VORP

Peer-to-peer encrypted file transfer — no cloud storage, files go directly between devices.

## Architecture

```
  ┌─────────────────┐        WebSocket         ┌──────────────────┐
  │  Desktop App    │ ──── offer/answer/ICE ──> │ Signaling Server │
  │  (Tauri+React)  │ <── peer-joined/evts ──── │  (Render.com)    │
  └────────┬────────┘                           └──────────────────┘
           │  RTCDataChannel (AES-256-GCM)
           │  (direct P2P, no server relay)
           v
  ┌─────────────────┐
  │   Peer Device   │
  └─────────────────┘

  ┌─────────────────┐        HTTPS             ┌──────────────────┐
  │  Desktop App    │ ──── auth / accounts ──> │  Netlify API     │
  │                 │ <── JWT / profile ─────── │  (Express/TS)    │
  └─────────────────┘                           └────────┬─────────┘
                                                         │
                                               ┌─────────┴─────────┐
                                               │  AWS DynamoDB     │
                                               │  (users, friends, │
                                               │   transfers)      │
                                               └───────────────────┘
```

## Tech Stack

| Layer | Technology |
|---|---|
| Desktop shell | Tauri 2 (Rust) |
| Frontend | React 18, Vite, TypeScript |
| 3D background | Three.js + React Three Fiber |
| P2P transport | WebRTC DataChannels |
| Encryption | AES-256-GCM (Web Crypto API) |
| Signaling | WebSocket (Node.js, hosted on Render) |
| API | Express.js, serverless via Netlify Functions |
| Database | AWS DynamoDB |
| Hosting | Netlify (web + API), Render (signaling) |

## Monorepo Structure

```
vorp/
├── apps/
│   ├── desktop/          # Tauri + React desktop application
│   │   ├── src/          # React source (components, context, pages)
│   │   └── src-tauri/    # Rust shell, Tauri config, icons
│   ├── api/              # Express REST API
│   │   └── src/
│   │       ├── routes/   # auth, friends, transfers, payments, ...
│   │       └── db.ts     # DynamoDB client
│   └── signaling/        # WebSocket signaling server
│       └── src/
│           └── index.js
├── packages/
│   └── core/             # Shared P2P transfer logic (TypeScript)
│       └── src/
│           ├── transfer.ts
│           ├── chunker.ts
│           ├── crypto.ts
│           ├── peer.ts
│           ├── signaling.ts
│           ├── adaptive.ts
│           └── room.ts
├── netlify/
│   └── functions/
│       └── api.mts       # Netlify Function wrapper for Express app
└── deploy.mjs            # One-command deploy script
```

## Prerequisites

- Node.js >= 18
- pnpm >= 9
- Rust + Cargo (for Tauri desktop builds)

## Local Development

**Install dependencies**

```bash
pnpm install
```

**Build the core package first** (desktop depends on it)

```bash
pnpm build:core
```

**Start the signaling server**

```bash
pnpm dev:signaling
# Listens on ws://localhost:8080
```

**Start the desktop app**

```bash
pnpm dev:desktop
# Vite dev server on http://localhost:1420
# or, for the full Tauri window:
cd apps/desktop && pnpm tauri dev
```

## Environment Variables

### Desktop (`apps/desktop/.env`)

| Variable | Default | Description |
|---|---|---|
| `VITE_SIGNAL_URL` | `ws://localhost:8080` (dev) | WebSocket signaling server URL |
| `VITE_API_URL` | `/api` (web) or Netlify URL (Tauri) | REST API base URL |
| `VITE_WAITLIST_MODE` | `false` | Show waitlist screen instead of full app |

### API (`apps/api/` — set on Netlify)

| Variable | Description |
|---|---|
| `VORP_AWS_KEY_ID` | AWS access key ID |
| `VORP_AWS_SECRET` | AWS secret access key |
| `VORP_AWS_REGION` | AWS region (e.g. `us-east-1`) |
| `JWT_SECRET` | Secret for signing JWT tokens |

## Deploy

```bash
node deploy.mjs
```

Pre-bundles the Netlify function with esbuild, builds the Vite frontend, then deploys to Netlify production.

## License

VORP is open source under the [GNU AGPL-3.0](LICENSE). You can use, change and share the code. If you run a changed version as a service for other people, you have to share your changes too.

Found a security problem? See [SECURITY.md](SECURITY.md).
