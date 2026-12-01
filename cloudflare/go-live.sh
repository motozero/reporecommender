#!/usr/bin/env bash
# Turns on the c. and g. demo code. Run from the repo root on your Mac:
#   bash cloudflare/go-live.sh
#
#   1. Typecheck and tests
#   2. Turnstile secret key, pasted at wrangler's hidden prompt
#   3. Pass signing key, loaded from the gitignored file that
#      scripts/new-pass-key.mjs made, then that local copy is deleted
#   4. wrangler deploy. reporecommender.com behaves exactly as before. The new
#      code only runs for c.reporecommender.com.
#   5. The new pages onto both Google Cloud VMs, straight from this folder
#
# Safe to re-run. Secrets never print, and nothing is committed or pushed.
set -euo pipefail
cd "$(dirname "$0")/.."

step() { printf '\n==> %s\n' "$*"; }

step "Typecheck and tests"
npm run typecheck
npm test >/tmp/rr-test.log 2>&1 || { tail -40 /tmp/rr-test.log; exit 1; }
# Node 22 prints "# pass 57", newer Node prints "ℹ pass 57". Either way, show the counts.
grep -E '(pass|fail) [0-9]+$' /tmp/rr-test.log || echo "Tests passed."

step "Turnstile secret key"
echo "Copy the Secret key of the 'RepoRecommender c. and g.' widget from"
echo "https://dash.cloudflare.com/8eed363c07a698cda288e143e9496070/turnstile and paste it below."
npx wrangler secret put TURNSTILE_SECRET

step "Pass signing key"
if [ -f cloudflare/pass-signing.private.json ]; then
  npx wrangler secret put PASS_SIGNING_JWK < cloudflare/pass-signing.private.json
  rm cloudflare/pass-signing.private.json
  echo "Loaded into the Worker. Deleted the local copy."
else
  echo "No cloudflare/pass-signing.private.json here, so leaving PASS_SIGNING_JWK as it is."
fi

step "Deploy the Worker"
npx wrangler deploy

step "Put the new pages on both Google Cloud VMs"
bash gcp/update-site.sh --local

step "Done"
echo "Tell Claude it's live. Claude purges c.'s cache and runs the end-to-end checks."
