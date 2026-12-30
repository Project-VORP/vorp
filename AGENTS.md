# Repository Guidelines

## Project Structure

- `apps/desktop/src/` contains the React and Vite UI. Native Tauri code lives in `apps/desktop/src-tauri/src/`. Web assets live in `apps/desktop/public/` and native icons in `apps/desktop/src-tauri/icons/`.
- `packages/core/src/` owns the transfer engine and delta sync. Its tests and benchmarks live in `packages/core/test/` and `packages/core/bench/`.
- `apps/api/src/` contains the Express API routes. `workers/api/` adapts them for Cloudflare Workers, and `apps/signaling/` runs the signaling Worker and Durable Object. Use `docs/` for design notes and `tools/models/` for ONNX predictor tooling.

## Build and Run

Use Node 22 and pnpm 10 to match CI. Native desktop builds also require Rust and the MSVC toolchain on Windows. Run these commands from the repository root.

- `pnpm install --frozen-lockfile` installs workspace dependencies. Run `pnpm build:core` before building or running apps that import `@vorp/core`.
- `pnpm dev:desktop` starts Vite; open `http://localhost:1420/app.html` in a browser. `pnpm -C apps/desktop tauri dev` launches the native window. `pnpm build:desktop` builds the web UI.
- `pnpm -C apps/api dev` starts the local Express API. `pnpm dev:signaling` starts the local signaling Worker through Wrangler.
- Dev builds use the live API and signaling server by default. To test against local ones, set `VITE_API_URL=http://localhost:3001` and `VITE_SIGNAL_URL=ws://localhost:8787` in `apps/desktop/.env.local`.
- The local API and signaling Worker need the same `JWT_SECRET`. Set it as an environment variable for the API and in `apps/signaling/.dev.vars` for signaling. The API also needs AWS credentials and its DynamoDB tables. Never commit these secrets.

## Coding Style

Match neighboring code. Use two-space indentation in TypeScript and four in Rust. Use PascalCase for React components such as `ToggleSwitch.tsx`, camelCase for TypeScript functions, and snake_case for Rust functions. Check TypeScript with `pnpm -C apps/api exec tsc --noEmit` and the equivalent command for `apps/desktop`.

## Testing

- `pnpm -C packages/core test` compiles core and runs the Node assertion scripts in `test/*.test.mjs`. Extend the relevant script to cover transfer and delta-sync regressions.
- `pnpm -C apps/desktop test` runs the standalone `src/predictor.test.ts` assertions. `pnpm -C apps/desktop test:rust` runs Rust library tests declared with `#[test]`. CI sets no coverage threshold.

## Commits and Pull Requests

Use short, descriptive subjects in plain language, following examples like “Replace the release workflow with a CI check.” Run the checks in `.github/workflows/ci.yml` before opening a PR. Describe the change and verification, link related issues, and include screenshots for visible UI changes. See [SECURITY.md](SECURITY.md) for private vulnerability reporting.
