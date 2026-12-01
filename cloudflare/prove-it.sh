#!/usr/bin/env bash
# Live proof for the c. controls, from your terminal. Every request is harmless.
# Each block prints its Ray ID, so you can find the same event in Security Events.
#   bash cloudflare/prove-it.sh
# Needs curl 7.84 or newer (macOS has it) and, for the origin check, gcloud.
set -uo pipefail

C=https://c.reporecommender.com
G=https://g.reporecommender.com
PROJECT_ID="${PROJECT_ID:-reporecommender}"
ZONE="${ZONE:-us-west1-b}"

say() { printf '\n== %s\n' "$*"; }
# hit METHOD PATH [BODY] prints the status and the Ray ID
hit() {
  local m=$1 p=$2 b=${3:-}
  local args=(-s -o /dev/null -m 20 -w '%{http_code}  Ray %header{cf-ray}' -X "$m" "$C$p" -H 'content-type: application/json')
  [ -n "$b" ] && args+=(--data "$b")
  printf '   %-6s %-16s -> %s\n' "$m" "$p" "$(curl "${args[@]}")"
}

say "1. Pages come from the private VM, cached at the edge (run twice: MISS, then HIT)"
for i in 1 2; do curl -sI "$C/" | grep -iE '^(server|cf-cache-status|x-served-by):' | tr -d '\r' | sed 's/^/   /'; echo; done

say "2. g. is the same VM type with nothing in front of it"
curl -sI "$G/" | grep -iE '^(server|x-served-by):' | tr -d '\r' | sed 's/^/   /'
printf '   g. resolves to %s (the origin itself)\n' "$(dig +short g.reporecommender.com | tr '\n' ' ')"
printf '   c. resolves to %s (Cloudflare)\n' "$(dig +short c.reporecommender.com | tr '\n' ' ')"

say "3. The origin behind c. has no public IP at all"
NAT=$(gcloud compute instances describe rr-c-origin --project "$PROJECT_ID" --zone "$ZONE" \
  --format='value(networkInterfaces[0].accessConfigs[0].natIP)' 2>/dev/null)
printf '   rr-c-origin external IP: %s\n' "${NAT:-none}"

say "4. What the origin learns from Cloudflare (your curl gets a very low bot score)"
curl -s "$C/headers" | grep -E '"(x-bot-score|x-visitor-country|x-visitor-asn|cf-warp-tag-id)"' | sed 's/^ */   /'

say "5. WAF custom rules (expect 403 for each)"
hit PUT /api/chat '{}'
hit POST /api/chat "$(head -c 20000 /dev/zero | tr '\0' 'a' | sed 's/.*/{"message":"&"}/')"
hit POST /api/recommend '{"repoUrl":"http://169.254.169.254/latest/meta-data","goal":"x"}'
printf '   (wrong method, a 20 KB body, then an SSRF attempt at cloud metadata)\n'

say "6. Bot Management. A script calling the paid search API (expect 403)"
hit POST /api/recommend '{"repoUrl":"github.com/cloudflare/workers-sdk","goal":"add tests"}'

say "7. Health checks stay open (expect 200)"
printf '   %s\n' "$(curl -s "$C/api/health")"

say "8. Managed WAF on the pages, with payload logging (expect 403 for each)"
probe() { printf '   %-18s -> %s\n' "$1" "$(curl -s -o /dev/null -m 20 -w '%{http_code}  Ray %header{cf-ray}' "$C/?$2")"; }
probe "script injection" "q=%3Cscript%3Ealert(document.cookie)%3C%2Fscript%3E"
probe "SQL injection" "id=1%27%20UNION%20SELECT%20username%2C%20password%20FROM%20users--"
printf '   Look up either Ray in Security Events and decrypt its payload to see the exact string.\n'

say "9. /admin needs an identity (expect 302 to Cloudflare Access)"
printf '   %s\n' "$(curl -s -o /dev/null -w '%{http_code} -> %{redirect_url}' "$C/admin" | cut -c1-90)"

cat <<'EOF'

== In the browser, on https://c.reporecommender.com
   API Shield JWT validation. Open DevTools and run
     fetch('/api/chat',{method:'POST',headers:{'content-type':'application/json'},body:'{"repo":"a/b","message":"hi"}'}).then(r=>r.status)
   It returns 403. Security Events shows Token Validation.
   Rate limiting. Run six searches inside a minute. The sixth shows
   "Cloudflare blocked that request (HTTP 429, Ray ID ...)" under the form.
EOF
