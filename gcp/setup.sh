#!/usr/bin/env bash
# One-time Google Cloud setup for reporecommender.com and its unprotected copy,
# gcp.reporecommender.com. Run from the repo root:
#   bash gcp/setup.sh
# Uses (or creates) the project, links billing, then builds:
#   rr-net, rr-subnet   a VPC with one subnet in us-west1
#   rr-g                public e2-micro VM on a static IP, ports 80 and 443 open (gcp.)
#   rr-c-origin         private e2-micro VM, no public IP, no inbound ports (reporecommender.com)
#   rr-router, rr-nat   Cloud NAT, so the private VM can reach out for apt, git, Cloudflare
#   firewall rules      80/443 to rr-g only, SSH only through Identity-Aware Proxy
# Safe to re-run. Anything that already exists is skipped.
set -euo pipefail
cd "$(dirname "$0")/.."

PROJECT_ID="${PROJECT_ID:-reporecommender}"
REGION="${REGION:-us-west1}"
ZONE="${ZONE:-us-west1-b}"

have() { "$@" >/dev/null 2>&1; }
step() { printf '\n==> %s\n' "$*"; }

command -v gcloud >/dev/null || { echo "Install the Google Cloud CLI first: brew install --cask google-cloud-sdk"; exit 1; }

step "Project $PROJECT_ID"
have gcloud projects describe "$PROJECT_ID" || gcloud projects create "$PROJECT_ID" --name="RepoRecommender"
gcloud config set project "$PROJECT_ID" >/dev/null

step "Billing"
if [ "$(gcloud billing projects describe "$PROJECT_ID" --format='value(billingEnabled)')" != "True" ]; then
  gcloud billing accounts list
  read -rp "Billing account ID to link (looks like 0X0X0X-0X0X0X-0X0X0X): " BILLING
  gcloud billing projects link "$PROJECT_ID" --billing-account="$BILLING"
fi

step "APIs (this one takes a minute)"
gcloud services enable compute.googleapis.com iap.googleapis.com

step "Network and firewall"
have gcloud compute networks describe rr-net || gcloud compute networks create rr-net --subnet-mode=custom
have gcloud compute networks subnets describe rr-subnet --region "$REGION" ||
  gcloud compute networks subnets create rr-subnet --network rr-net --region "$REGION" --range 10.10.0.0/24
have gcloud compute firewall-rules describe rr-allow-web ||
  gcloud compute firewall-rules create rr-allow-web --network rr-net --direction INGRESS \
    --allow tcp:80,tcp:443 --source-ranges 0.0.0.0/0 --target-tags rr-public
have gcloud compute firewall-rules describe rr-allow-iap-ssh ||
  gcloud compute firewall-rules create rr-allow-iap-ssh --network rr-net --direction INGRESS \
    --allow tcp:22 --source-ranges 35.235.240.0/20

step "Cloud NAT for the private VM"
have gcloud compute routers describe rr-router --region "$REGION" ||
  gcloud compute routers create rr-router --network rr-net --region "$REGION"
have gcloud compute routers nats describe rr-nat --router rr-router --region "$REGION" ||
  gcloud compute routers nats create rr-nat --router rr-router --region "$REGION" \
    --auto-allocate-nat-external-ips --nat-all-subnet-ip-ranges

step "Static IP for gcp."
have gcloud compute addresses describe rr-g-ip --region "$REGION" ||
  gcloud compute addresses create rr-g-ip --region "$REGION"
G_IP="$(gcloud compute addresses describe rr-g-ip --region "$REGION" --format='value(address)')"

COMMON=(--zone "$ZONE" --machine-type e2-micro --image-family debian-12 --image-project debian-cloud
  --boot-disk-type pd-standard --boot-disk-size 10GB --subnet rr-subnet)

step "VM rr-g (public, serves gcp.)"
have gcloud compute instances describe rr-g --zone "$ZONE" ||
  gcloud compute instances create rr-g "${COMMON[@]}" --address "$G_IP" --tags rr-public \
    --metadata-from-file startup-script=gcp/startup-public.sh,origin-server=gcp/origin-server.mjs,caddyfile=gcp/Caddyfile

step "VM rr-c-origin (private, serves reporecommender.com through the tunnel)"
have gcloud compute instances describe rr-c-origin --zone "$ZONE" ||
  gcloud compute instances create rr-c-origin "${COMMON[@]}" --no-address \
    --metadata-from-file startup-script=gcp/startup-private.sh,origin-server=gcp/origin-server.mjs

step "Done"
echo "gcp. static IP: $G_IP  (send this to Claude for the gcp. DNS record)"
echo "Both VMs finish installing in 3 to 5 minutes. Then run: bash gcp/connect-tunnel.sh"
