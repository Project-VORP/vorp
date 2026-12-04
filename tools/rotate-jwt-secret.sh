#!/usr/bin/env bash
# Sets one new random JWT_SECRET on both the API worker and the signaling
# worker. Everyone gets signed out once. The secret is never printed.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SECRET="$(node -e 'process.stdout.write(require("crypto").randomBytes(64).toString("hex"))')"
echo "Setting JWT_SECRET on vorp-api..."
(cd "$ROOT/workers/api" && printf '%s' "$SECRET" | npx wrangler secret put JWT_SECRET)
echo "Setting JWT_SECRET on vorp-signal..."
(cd "$ROOT/apps/signaling" && printf '%s' "$SECRET" | npx wrangler secret put JWT_SECRET)
unset SECRET
echo "Done. Both workers now share the new secret."
