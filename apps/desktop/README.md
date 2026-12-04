# @vorp/desktop

The VORP desktop application. Built with Tauri 2 (Rust shell) and React 18 (TypeScript frontend). Ships as a native app on Windows, macOS, and Linux, and also builds as a plain web app served via Netlify.

## Stack

- **Tauri 2** — native window, OS file system access, clipboard, transparent frameless chrome
- **React 18 + Vite** — frontend bundler and dev server
- **Three.js / React Three Fiber** — animated dither background on the landing page
- **Framer Motion** — UI transitions
- **@vorp/core** — shared P2P transfer engine (workspace dependency)

## Commands

| Command | What it does |
|---|---|
| `pnpm dev` | Start Vite dev server only (browser, port 1420) |
| `pnpm tauri dev` | Start Vite + launch Tauri desktop window |
| `pnpm build` | TypeScript check + Vite production build |
| `pnpm tauri build` | Full native binary build (runs `pnpm build` first) |

## Directory Structure

```
apps/desktop/
├── src/
│   ├── App.tsx             # Root component, routing, WebRTC/signaling wiring
│   ├── main.tsx            # React entry point
│   ├── components/
│   │   ├── Dither.tsx      # Three.js dither background
│   │   ├── FloatingLines.tsx
│   │   ├── Hyperspeed.tsx
│   │   └── DecryptedText.tsx
│   └── vite-env.d.ts       # Vite env type declarations
├── src-tauri/
│   ├── tauri.conf.json     # App identifier, window config, bundle targets
│   ├── Cargo.toml          # Rust manifest
│   ├── src/
│   │   └── main.rs         # Tauri entrypoint
│   └── icons/              # App icons (PNG, ICNS, ICO)
├── index.html
├── vite.config.ts
└── tsconfig.json
```

## Environment Variables

Create `apps/desktop/.env` for local overrides. All variables are optional — sensible defaults are applied at runtime.

| Variable | Default | Description |
|---|---|---|
| `VITE_SIGNAL_URL` | `ws://localhost:8080` in dev, `wss://vorp-signal.adtyapnda.workers.dev` in prod | WebSocket signaling server (Cloudflare Workers Durable Object) |
| `VITE_API_URL` | `/api` (web build), Netlify URL (Tauri build) | REST API base URL |
| `VITE_WAITLIST_MODE` | `false` | If `"true"`, renders the waitlist screen instead of the app |

## Tauri Window Configuration

The window runs at 950x593, transparent background, no native decorations (custom title bar). Defined in `src-tauri/tauri.conf.json`.

## Building for Production

```bash
# Web only (outputs to dist/)
pnpm build

# Native binary (outputs to src-tauri/target/release/bundle/)
pnpm tauri build
```

Tauri targets all platforms by default (`"targets": "all"` in `tauri.conf.json`). Cross-compilation requires the target platform's toolchain.
