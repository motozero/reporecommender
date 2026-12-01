#!/bin/bash
# Boot script for rr-g, the public Google Cloud VM behind gcp.reporecommender.com
# (g.reporecommender.com redirects there). Caddy gets Let's Encrypt certificates
# and proxies to the Node origin on 127.0.0.1:8080. Runs on every boot and is
# safe to re-run.
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
MD=http://metadata.google.internal/computeMetadata/v1/instance/attributes

if ! command -v caddy >/dev/null || ! command -v node >/dev/null; then
  apt-get update
  apt-get install -y git curl gpg nodejs debian-keyring debian-archive-keyring apt-transport-https
  curl -1sLf https://dl.cloudsmith.io/public/caddy/stable/gpg.key | gpg --dearmor --yes -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -1sLf https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt > /etc/apt/sources.list.d/caddy-stable.list
  apt-get update
  apt-get install -y caddy
fi

# Site files come from the public GitHub repo.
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
Environment=SITE=g
DynamicUser=yes
Restart=always

[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable rr-origin
systemctl restart rr-origin

# The Caddyfile lives in the repo (gcp/Caddyfile) and arrives as metadata, so
# update-site.sh can change it without a reboot.
curl -fsS -H "Metadata-Flavor: Google" "$MD/caddyfile" -o /etc/caddy/Caddyfile
systemctl restart caddy
