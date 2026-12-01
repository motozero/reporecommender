#!/usr/bin/env bash
# Live proof for the controls on reporecommender.com, from your terminal, with
# gcp.reporecommender.com as the unprotected comparison. Every request is harmless.
# Each block prints its Ray ID, so you can find the same event in Security Events.
#   bash cloudflare/prove-it.sh
# Needs curl 7.84 or newer (macOS has it) and, for the origin check, gcloud.
set -uo pipefail

P=https://reporecommender.com
G=https://gcp.reporecommender.com
GAPI=https://reporecommender-gcp.let-s-go-christo.workers.dev
PROJECT_ID="${PROJECT_ID:-reporecommender}"
ZONE="${ZONE:-us-west1-b}"

say() { printf '\n== %s\n' "$*"; }
# hit BASE METHOD PATH [BODY] prints the status and the Ray ID
hit() {
  local base=$1 m=$2 p=$3 b=${4:-}
  local args=(-s -o /dev/null -m 20 -w '%{http_code}  Ray %header{cf-ray}' -X "$m" "$base$p" -H 'content-type: application/json')
  [ -n "$b" ] && args+=(--data "$b")
  printf '   %-6s %-16s -> %s\n' "$m" "$p" "$(curl "${args[@]}")"
}

say "1. Pages come from the private VM, cached at the edge (run twice: MISS, then HIT)"
for i in 1 2; do curl -sI "$P/" | grep -iE '^(server|cf-cache-status|x-served-by):' | tr -d '\r' | sed 's/^/   /'; echo; done

say "2. gcp. is the same VM type with nothing in front of it"
curl -sI "$G/" | grep -iE '^(server|x-served-by):' | tr -d '\r' | sed 's/^/   /'
printf '   gcp. resolves to %s (the origin itself)\n' "$(dig +short gcp.reporecommender.com | tr '\n' ' ')"
printf '   reporecommender.com resolves to %s (Cloudflare)\n' "$(dig +short reporecommender.com | tr '\n' ' ')"

say "3. The origin behind reporecommender.com has no public IP at all"
NAT=$(gcloud compute instances describe rr-c-origin --project "$PROJECT_ID" --zone "$ZONE" \
  --format='value(networkInterfaces[0].accessConfigs[0].natIP)' 2>/dev/null)
printf '   rr-c-origin external IP: %s\n' "${NAT:-none}"

say "4. What the origin learns from Cloudflare (your curl gets a very low bot score)"
curl -s "$P/headers" | grep -E '"(x-bot-score|x-visitor-country|x-visitor-asn|cf-warp-tag-id)"' | sed 's/^ */   /'

say "5. WAF custom rules (expect 403 for each)"
hit "$P" PUT /api/chat '{}'
hit "$P" POST /api/chat "$(head -c 20000 /dev/zero | tr '\0' 'a' | sed 's/.*/{"message":"&"}/')"
hit "$P" POST /api/recommend '{"repoUrl":"http://169.254.169.254/latest/meta-data","goal":"x"}'
printf '   (wrong method, a 20 KB body, then an SSRF attempt at cloud metadata)\n'

say "6. Bot Management. A script calling the paid search API (expect 403)"
hit "$P" POST /api/recommend '{"repoUrl":"github.com/cloudflare/workers-sdk","goal":"add tests"}'

say "7. The same script against gcp.'s API reaches the app (expect 400, the app's own input check)"
hit "$GAPI" POST /api/recommend '{}'
printf '   Nothing at the edge stopped it. It counts against the gcp. API'"'"'s daily cap of 100.\n'

say "8. Health checks and MCP stay open on production (expect 200 for each)"
printf '   %s\n' "$(curl -s "$P/api/health")"
printf '   POST /mcp initialize -> %s\n' "$(curl -s -o /dev/null -m 20 -w '%{http_code}' -X POST "$P/mcp" \
  -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' \
  --data '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"prove-it","version":"0"}}}')"

say "9. Managed WAF on the pages, with payload logging (expect 403 for each)"
probe() { printf '   %-18s -> %s\n' "$1" "$(curl -s -o /dev/null -m 20 -w '%{http_code}  Ray %header{cf-ray}' "$P/?$2")"; }
probe "script injection" "q=%3Cscript%3Ealert(document.cookie)%3C%2Fscript%3E"
probe "SQL injection" "id=1%27%20UNION%20SELECT%20username%2C%20password%20FROM%20users--"
printf '   Look up either Ray in Security Events and decrypt its payload to see the exact string.\n'

say "10. /admin needs an identity (expect 302 to Cloudflare Access)"
printf '   %s\n' "$(curl -s -o /dev/null -w '%{http_code} -> %{redirect_url}' "$P/admin" | cut -c1-90)"

say "11. No side door. Production's workers.dev URL is off (expect 404)"
printf '   %s\n' "$(curl -s -o /dev/null -m 20 -w '%{http_code}' https://reporecommender.let-s-go-christo.workers.dev/api/health)"

cat <<'EOF'

== In the browser, on https://reporecommender.com
   API Shield JWT validation. Open DevTools and run
     fetch('/api/chat',{method:'POST',headers:{'content-type':'application/json'},body:'{"repo":"a/b","message":"hi"}'}).then(r=>r.status)
   It returns 403. Security Events shows Token Validation.
   Rate limiting. Run six searches inside a minute. The sixth shows
   "Cloudflare blocked that request (HTTP 429, Ray ID ...)" under the form.
   On https://gcp.reporecommender.com the same searches run with no human
   check and no rate limit, until the gcp. API's daily cap of 100.
EOF
