#!/usr/bin/env bash
# Puts the current site on both Google Cloud VMs. Run from the repo root:
#   bash gcp/update-site.sh           serve GitHub main (after you push)
#   bash gcp/update-site.sh --local   serve the public/ folder on this machine, no push needed
# Also refreshes origin-server.mjs from gcp/ and restarts the origin on each VM.
#
# Cloudflare caches c. pages for up to 5 minutes. To see a change on c. right
# away, purge c.reporecommender.com (Caching > Configuration > Purge by hostname).
set -euo pipefail
cd "$(dirname "$0")/.."

PROJECT_ID="${PROJECT_ID:-reporecommender}"
ZONE="${ZONE:-us-west1-b}"
MODE="${1:-github}"
MD=http://metadata.google.internal/computeMetadata/v1/instance/attributes

for VM in rr-g rr-c-origin; do
  echo "==> $VM"
  SSH=(gcloud compute ssh "$VM" --project "$PROJECT_ID" --zone "$ZONE" --tunnel-through-iap --quiet)
  gcloud compute instances add-metadata "$VM" --project "$PROJECT_ID" --zone "$ZONE" \
    --metadata-from-file origin-server=gcp/origin-server.mjs >/dev/null
  if [ "$MODE" = "--local" ]; then
    # No macOS metadata in the archive, and files land world-readable whatever
    # their mode is on this machine, so the origin service can always read them.
    COPYFILE_DISABLE=1 tar --no-xattrs -C public -czf - . |
      "${SSH[@]}" --command 'sudo tar --warning=no-unknown-keyword --no-same-owner --no-same-permissions -C /srv/rr/public -xzf - && sudo chmod -R a+rX /srv/rr/public'
  else
    "${SSH[@]}" --command 'sudo git -C /srv/rr fetch --depth 1 origin main && sudo git -C /srv/rr reset --hard FETCH_HEAD && sudo chmod -R a+rX /srv/rr/public'
  fi
  "${SSH[@]}" --command "sudo curl -fsS -H 'Metadata-Flavor: Google' $MD/origin-server -o /opt/rr/origin-server.mjs && sudo systemctl restart rr-origin && systemctl is-active rr-origin"
done
echo "Both VMs updated."
