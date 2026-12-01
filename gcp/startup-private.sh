#!/bin/bash
# Boot script for rr-c-origin, the private Google Cloud VM behind
# reporecommender.com. It has no public IP and no open inbound ports. The Node
# origin listens only on 127.0.0.1:8080, and cloudflared carries Cloudflare's
# traffic to it over an outbound tunnel. Run gcp/connect-tunnel.sh once to give
# cloudflared its token. Runs on every boot and is safe to re-run.
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
MD=http://metadata.google.internal/computeMetadata/v1/instance/attributes

if ! command -v cloudflared >/dev/null || ! command -v node >/dev/null; then
  apt-get update
  apt-get install -y git curl gpg nodejs
  mkdir -p --mode=0755 /usr/share/keyrings
  curl -fsSL https://pkg.cloudflare.com/cloudflare-main.gpg -o /usr/share/keyrings/cloudflare-main.gpg
  echo 'deb [signed-by=/usr/share/keyrings/cloudflare-main.gpg] https://pkg.cloudflare.com/cloudflared any main' > /etc/apt/sources.list.d/cloudflared.list
  apt-get update
  apt-get install -y cloudflared || {
    curl -fsSL -o /tmp/cloudflared.deb https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64.deb
    dpkg -i /tmp/cloudflared.deb
  }
fi

if [ -d /srv/rr/.git ]; then
  git -C /srv/rr pull --ff-only || true
else
  git clone --depth 1 https://github.com/motozero/reporecommender /srv/rr
fi

mkdir -p /opt/rr
curl -fsS -H "Metadata-Flavor: Google" "$MD/origin-server" -o /opt/rr/origin-server.mjs

cat > /etc/systemd/system/rr-origin.service <<'UNIT'
[Unit]
Description=RepoRecommender static origin
After=network-online.target
Wants=network-online.target

[Service]
ExecStart=/usr/bin/node /opt/rr/origin-server.mjs
Environment=PUBLIC_DIR=/srv/rr/public
Environment=HOST=127.0.0.1
Environment=PORT=8080
Environment=SITE=private
DynamicUser=yes
Restart=always

[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable rr-origin
systemctl restart rr-origin
