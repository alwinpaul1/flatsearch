#!/bin/sh
set -eu
SRC=$(cd "$(dirname "$0")/.." && pwd)
LIB=/usr/local/lib/flatsearch-login
ETC=/etc/flatsearch-login
CLOUDFLARED_IMAGE=${CLOUDFLARED_IMAGE:-cloudflare/cloudflared:latest}

getent passwd fsbroker >/dev/null || useradd --system --uid 64100 --user-group --no-create-home --shell /usr/sbin/nologin fsbroker
install -d -m 0755 "$LIB"
install -d -m 0700 "$ETC"
cd "$SRC"
DOCKER_BUILDKIT=1 docker build --target check -t fsb-check .
DOCKER_BUILDKIT=1 docker build --target broker -t fsb-broker .
DOCKER_BUILDKIT=1 docker build --target browser -t fsb-browser .
DOCKER_BUILDKIT=1 docker build --target ctl -t fsb-ctl-bin .
id=$(docker create fsb-ctl-bin /fsb-ctl)
docker cp "$id:/fsb-ctl" "$LIB/fsb-ctl.new"
docker rm "$id" >/dev/null
chown root:root "$LIB/fsb-ctl.new"
chmod 0755 "$LIB/fsb-ctl.new"
mv "$LIB/fsb-ctl.new" "$LIB/fsb-ctl"
docker pull -q "$CLOUDFLARED_IMAGE"
docker tag "$CLOUDFLARED_IMAGE" fsb-cloudflared

install -m 0755 host/fsb-firewall host/fsb-verify "$LIB/"
install -m 0644 docker/browser/seccomp-chrome.json "$LIB/"
install -m 0644 host/apparmor-fsb-chrome /etc/apparmor.d/fsb-chrome
apparmor_parser -r /etc/apparmor.d/fsb-chrome
[ -f "$ETC/slot.conf" ] || install -m 0644 host/slot.conf "$ETC/slot.conf"
[ -f "$ETC/broker.conf" ] || install -m 0644 host/broker.conf "$ETC/broker.conf"
install -m 0644 host/tmpfiles-fsb.conf /etc/tmpfiles.d/fsb.conf
systemd-tmpfiles --create /etc/tmpfiles.d/fsb.conf
for unit in fsb.slice fsb-firewall.service fsb-ctl.socket fsb-ctl@.service fsb-slot@.service fs-broker.service fs-tunnel.service fsb-reaper.service fsb-reaper.timer; do
  install -m 0644 "host/$unit" "/etc/systemd/system/$unit"
done
systemctl daemon-reload

docker network inspect fsb-edge >/dev/null 2>&1 || docker network create --driver bridge --subnet 172.31.249.0/24 \
  -o com.docker.network.bridge.name=fsb-edge0 fsb-edge >/dev/null
docker network inspect fsb-slots >/dev/null 2>&1 || docker network create --driver bridge --internal --subnet 172.31.250.0/24 \
  -o com.docker.network.bridge.name=fsb-slots0 fsb-slots >/dev/null

systemctl enable --now fsb-firewall.service fsb-ctl.socket fsb-reaper.timer
for secret in broker.env tunnel.env; do
  if [ ! -f "$ETC/$secret" ]; then
    echo "missing $ETC/$secret (root-owned, mode 0400); the services are installed but not started"
    exit 0
  fi
  chown root:root "$ETC/$secret"
  chmod 0400 "$ETC/$secret"
done
systemctl enable fs-broker.service fs-tunnel.service
systemctl restart fs-broker.service fs-tunnel.service
echo installed
