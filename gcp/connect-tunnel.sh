#!/usr/bin/env bash
# Gives cloudflared on rr-c-origin its tunnel token, typed at a hidden prompt so
# it never lands in your shell history, the repo, or the chat. Run from the repo
# root once the tunnel exists in Cloudflare:
#   bash gcp/connect-tunnel.sh
set -euo pipefail
PROJECT_ID="${PROJECT_ID:-reporecommender}"
ZONE="${ZONE:-us-west1-b}"
SSH=(gcloud compute ssh rr-c-origin --project "$PROJECT_ID" --zone "$ZONE" --tunnel-through-iap)

echo "Checking the VM over SSH through Identity-Aware Proxy (the first run creates an SSH key)..."
"${SSH[@]}" --command 'command -v cloudflared && systemctl is-active rr-origin'

read -rsp "Paste the Cloudflare Tunnel token (input hidden): " TOKEN
echo
printf '%s\n' "$TOKEN" | "${SSH[@]}" --command 'read -r T; sudo cloudflared service install "$T" && sleep 3 && systemctl is-active cloudflared'
unset TOKEN
echo "cloudflared is running. The tunnel should show as Healthy in Cloudflare within a minute."
