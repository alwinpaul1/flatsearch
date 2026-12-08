#!/bin/sh
set -eu
SRC=$(cd "$(dirname "$0")/.." && pwd)
LIB=/usr/local/lib/flatsearch-login
ETC=/etc/flatsearch-login
IMAGES=/var/lib/flatsearch-login
CLOUDFLARED_IMAGE=${CLOUDFLARED_IMAGE:-cloudflare/cloudflared:latest}
FC_VERSION=v1.18.0
FC_ARCHIVE_SHA256=1ac8eec866dd5eea14efecf6323e22b23eea24054545338a5b34bc5bca6623cd
FC_URL=https://github.com/firecracker-microvm/firecracker/releases/download/$FC_VERSION/firecracker-$FC_VERSION-x86_64.tgz
KERNEL=vmlinux-6.18.62
KERNEL_SHA256=2e818477d7d6a7af007af7c3617c18da3ba23d146cfe08aee1c2ee604ec02aa7
KERNEL_URL=https://s3.amazonaws.com/spec.ccfc.min/firecracker-ci/20261202-5d68cf7f7993-0/x86_64/$KERNEL

[ -c /dev/kvm ] || { echo "no /dev/kvm on this host; nothing was changed"; exit 1; }
getent passwd fsbroker >/dev/null || useradd --system --uid 64100 --user-group --no-create-home --shell /usr/sbin/nologin fsbroker
install -d -m 0755 "$LIB"
install -d -m 0700 "$ETC"
install -d -m 0755 "$IMAGES"
WORK=$(mktemp -d "$IMAGES/build.XXXXXX")
trap 'rm -rf "$WORK"' EXIT

if [ "$(cat "$LIB/firecracker.version" 2>/dev/null)" != "$FC_VERSION $FC_ARCHIVE_SHA256" ]; then
  curl -fsSL -o "$WORK/firecracker.tgz" "$FC_URL"
  echo "$FC_ARCHIVE_SHA256  $WORK/firecracker.tgz" | sha256sum -c --quiet -
  mkdir "$WORK/firecracker"
  tar -xzf "$WORK/firecracker.tgz" -C "$WORK/firecracker" --strip-components=1 --no-same-owner
  (cd "$WORK/firecracker" && grep -E " \./(firecracker|jailer)-$FC_VERSION-x86_64\$" SHA256SUMS | sha256sum -c --quiet -)
  for tool in firecracker jailer; do
    install -o root -g root -m 0755 "$WORK/firecracker/$tool-$FC_VERSION-x86_64" "$LIB/$tool.new"
    mv "$LIB/$tool.new" "$LIB/$tool"
  done
  echo "$FC_VERSION $FC_ARCHIVE_SHA256" > "$LIB/firecracker.version"
fi
if ! echo "$KERNEL_SHA256  $IMAGES/vmlinux" | sha256sum -c --quiet - >/dev/null 2>&1; then
  curl -fsSL -o "$WORK/vmlinux" "$KERNEL_URL"
  echo "$KERNEL_SHA256  $WORK/vmlinux" | sha256sum -c --quiet -
  install -o root -g root -m 0444 "$WORK/vmlinux" "$IMAGES/vmlinux.new"
  mv "$IMAGES/vmlinux.new" "$IMAGES/vmlinux"
fi

cd "$SRC"
DOCKER_BUILDKIT=1 docker build --target check -t fsb-check .
DOCKER_BUILDKIT=1 docker build --target broker -t fsb-broker .
DOCKER_BUILDKIT=1 docker build --target probe -t fsb-probe .
DOCKER_BUILDKIT=1 docker build --target guest -t fsb-guest .
DOCKER_BUILDKIT=1 docker build --target ctl -t fsb-ctl-bin .
id=$(docker create fsb-ctl-bin /fsb-ctl)
docker cp "$id:/fsb-ctl" "$LIB/fsb-ctl.new"
docker rm "$id" >/dev/null
chown root:root "$LIB/fsb-ctl.new"
chmod 0755 "$LIB/fsb-ctl.new"
mv "$LIB/fsb-ctl.new" "$LIB/fsb-ctl"

mkdir "$WORK/root"
id=$(docker create fsb-guest /sbin/fsb-init)
docker export "$id" | tar -x -p -C "$WORK/root"
docker rm "$id" >/dev/null
rm -f "$WORK/root/.dockerenv"
size=$(( $(du -sm "$WORK/root" | cut -f1) * 112 / 100 + 24 ))
mkfs.ext4 -q -F -d "$WORK/root" -L fsbroot -O ^has_journal -m 0 -E root_owner=0:0 "$WORK/rootfs.ext4" "${size}M"
chown root:root "$WORK/rootfs.ext4"
chmod 0444 "$WORK/rootfs.ext4"
mv "$WORK/rootfs.ext4" "$IMAGES/rootfs.ext4"
rm -rf "$WORK/root"
docker rmi fsb-guest fsb-check fsb-ctl-bin >/dev/null
docker pull -q "$CLOUDFLARED_IMAGE"
docker tag "$CLOUDFLARED_IMAGE" fsb-cloudflared

install -m 0755 host/fsb-firewall host/fsb-verify "$LIB/"
[ -f "$ETC/slot.conf" ] || install -m 0644 host/slot.conf "$ETC/slot.conf"
[ -f "$ETC/broker.conf" ] || install -m 0644 host/broker.conf "$ETC/broker.conf"
install -m 0644 host/tmpfiles-fsb.conf /etc/tmpfiles.d/fsb.conf
systemd-tmpfiles --create /etc/tmpfiles.d/fsb.conf
for unit in fsb.slice fsb-firewall.service fsb-ctl.socket fsb-ctl@.service fsb-vm@.service fs-broker.service fs-tunnel.service fsb-reaper.service fsb-reaper.timer; do
  install -m 0644 "host/$unit" "/etc/systemd/system/$unit"
done
sed -e 's/^RuntimeMaxSec=.*/RuntimeMaxSec=90000/' -e 's/^Description=.*/Description=flatsearch sign-in warm spare microVM %i/' host/fsb-vm@.service > "$WORK/fsb-spare@.service"
grep -q '^RuntimeMaxSec=90000$' "$WORK/fsb-spare@.service"
install -m 0644 "$WORK/fsb-spare@.service" /etc/systemd/system/fsb-spare@.service
systemctl daemon-reload

docker network inspect fsb-edge >/dev/null 2>&1 || docker network create --driver bridge --subnet 172.31.249.0/24 \
  -o com.docker.network.bridge.name=fsb-edge0 fsb-edge >/dev/null
docker network inspect fsb-slots >/dev/null 2>&1 || docker network create --driver bridge --internal --subnet 172.31.250.0/24 \
  -o com.docker.network.bridge.name=fsb-slots0 fsb-slots >/dev/null

systemctl enable fsb-firewall.service fsb-ctl.socket fsb-reaper.timer
systemctl restart fsb-firewall.service
systemctl start fsb-ctl.socket fsb-reaper.timer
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
