#!/usr/bin/env bash
# Puts the current site on both Google Cloud VMs. Run from the repo root:
#   bash gcp/update-site.sh           serve GitHub main (after you push)
#   bash gcp/update-site.sh --local   serve the public/ folder on this machine, no push needed
# Also refreshes origin-server.mjs and the boot script from gcp/, restarts the
# origin on each VM, and puts gcp/Caddyfile on rr-g.
#
# Cloudflare keeps pages and static files for reporecommender.com at the edge
# for 24 hours (browsers keep them for 5 minutes), so a change only shows after
# a purge. Set CF_PURGE_TOKEN to an API token with Cache Purge permission on the
# zone and this script purges at the end. Without it, purge reporecommender.com
# yourself (Caching > Configuration > Purge Everything).
set -euo pipefail
cd "$(dirname "$0")/.."

PROJECT_ID="${PROJECT_ID:-reporecommender}"
ZONE="${ZONE:-us-west1-b}"
MODE="${1:-github}"
MD=http://metadata.google.internal/computeMetadata/v1/instance/attributes

for VM in rr-g rr-c-origin; do
  echo "==> $VM"
  SSH=(gcloud compute ssh "$VM" --project "$PROJECT_ID" --zone "$ZONE" --tunnel-through-iap --quiet)
  # rr-g is the public VM behind gcp., rr-c-origin the private one behind production.
  if [ "$VM" = rr-g ]; then LABEL=public; FILES="startup-script=gcp/startup-public.sh,caddyfile=gcp/Caddyfile"; else LABEL=private; FILES="startup-script=gcp/startup-private.sh"; fi
  gcloud compute instances add-metadata "$VM" --project "$PROJECT_ID" --zone "$ZONE" \
    --metadata-from-file "origin-server=gcp/origin-server.mjs,$FILES" >/dev/null
  if [ "$MODE" = "--local" ]; then
    # No macOS metadata in the archive, and files land world-readable whatever
    # their mode is on this machine, so the origin service can always read them.
    COPYFILE_DISABLE=1 tar --no-xattrs -C public -czf - . |
      "${SSH[@]}" --command 'sudo tar --warning=no-unknown-keyword --no-same-owner --no-same-permissions -C /srv/rr/public -xzf - && sudo chmod -R a+rX /srv/rr/public'
  else
    "${SSH[@]}" --command 'sudo git -C /srv/rr fetch --depth 1 origin main && sudo git -C /srv/rr reset --hard FETCH_HEAD && sudo chmod -R a+rX /srv/rr/public'
  fi
  # The x-served-by header reads gcp-public or gcp-private.
  "${SSH[@]}" --command "sudo curl -fsS -H 'Metadata-Flavor: Google' $MD/origin-server -o /opt/rr/origin-server.mjs && sudo sed -i 's/^Environment=SITE=.*/Environment=SITE=$LABEL/' /etc/systemd/system/rr-origin.service && sudo systemctl daemon-reload && sudo systemctl restart rr-origin && systemctl is-active rr-origin"
  if [ "$VM" = rr-g ]; then
    "${SSH[@]}" --command "sudo curl -fsS -H 'Metadata-Flavor: Google' $MD/caddyfile -o /etc/caddy/Caddyfile && sudo systemctl reload caddy && systemctl is-active caddy"
  fi
done
echo "Both VMs updated."

ZONE_ID=9644b7a95d8834179d88e6a4106af1a7  # reporecommender.com
if [ -n "${CF_PURGE_TOKEN:-}" ]; then
  if curl -fsS -X POST "https://api.cloudflare.com/client/v4/zones/$ZONE_ID/purge_cache" \
      -H "Authorization: Bearer $CF_PURGE_TOKEN" -H "Content-Type: application/json" \
      --data '{"purge_everything":true}' >/dev/null; then
    echo "Purged the reporecommender.com cache."
  else
    echo "Cache purge failed. Purge reporecommender.com in the dashboard instead."
  fi
else
  echo "Now purge the reporecommender.com cache (Caching > Configuration > Purge Everything), or set CF_PURGE_TOKEN so this script does it."
fi
