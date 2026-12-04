# VORP API on Cloudflare Workers

Port of the Express API (`apps/api`) off Netlify Functions (hit the monthly
function cap) onto Cloudflare Workers + Hono. Consolidates with the existing
signaling Worker. Free tier: 100k req/day.

## How it works

- `src/index.ts` — Hono app. Mounts all 19 route modules from
  `apps/api/src/routes/*` **unchanged**, at both `/api/*` and `/*` (matching the
  Netlify mount map).
- `src/express-shim.ts` — a tiny Express-compatible `Router` + req/res adapter on
  top of Hono. The `[alias] express = "./src/express-shim.ts"` in
  `wrangler.toml` makes the route files' `import { Router } from "express"`
  resolve to this shim, so **no route logic is rewritten**.
- `db.ts` / `auth.ts` read config via `process.env`, which `nodejs_compat`
  populates from the wrangler `[vars]` + secrets below.

Validated: `pnpm smoke` bundles the whole thing (all routes + shim + aws-sdk +
jwt) cleanly (~2.5 MB unminified).

## Deploy steps (needs the Cloudflare account)

1. `cd workers/api && pnpm install`
2. Set secrets (do NOT put these in wrangler.toml):
   ```
   npx wrangler secret put JWT_SECRET
   npx wrangler secret put VORP_AWS_KEY_ID
   npx wrangler secret put VORP_AWS_SECRET
   npx wrangler secret put CF_TURN_KEY_ID
   npx wrangler secret put CF_TURN_API_KEY
   ```
   (Use the same values currently set on Netlify.)
3. Non-secret table names / region / bucket are already in `wrangler.toml`
   `[vars]`. Add any other `*_TABLE` your routes reference (see
   `grep process.env apps/api`) if they differ from the DynamoDB defaults.
4. Deploy to the workers.dev URL first and smoke-test:
   `npx wrangler deploy` → hit `https://vorp-api.<acct>.workers.dev/api/health`.
5. **Cutover:** uncomment the `[[routes]]` block in `wrangler.toml`
   (`projectvorp.com/api/*`), redeploy. Requires `projectvorp.com` to be on
   Cloudflare DNS. The desktop app + site keep calling the same URLs — no client
   change. Roll back instantly by removing the route (traffic falls back to
   Netlify) if anything misbehaves.

## Known risks to verify on first deploy

1. **process.env at module load.** `db.ts` builds the DynamoDB client and
   `auth.ts` reads `JWT_SECRET` at *import* time. `nodejs_compat` +
   `compatibility_date = 2025-04-01` populates `process.env` before module
   evaluation, so this should work — but **confirm `/api/health` and one
   authed call** right after deploy. If env is empty at module scope, make
   `db.ts`'s client and `auth.ts`'s secret **lazily initialized** (first-use),
   which is backward-compatible with the Node/Netlify build too.
2. **Bundle size.** AWS SDK v3 is large. Free Workers allow 3 MB compressed;
   the smoke bundle is 2.5 MB *un*compressed, so it should fit. If it doesn't,
   swap the DynamoDB/S3 calls to `aws4fetch` (tiny fetch-based signer).
3. **In-memory rate limiting** (`auth.ts` loginAttempts Map) resets per isolate
   — same as Netlify's per-cold-start reset. Fine.

## Not migrated here

Signaling is already a separate Cloudflare Worker (`vorp-signal...workers.dev`).
This Worker is only the REST API.
