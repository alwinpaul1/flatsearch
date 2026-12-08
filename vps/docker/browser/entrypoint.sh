#!/bin/sh
set -eu
export DISPLAY=:1
export HOME=/home/browser
mkdir -p "$HOME/.config/openbox" /tmp/.X11-unix
cp /etc/fsb/rc.xml "$HOME/.config/openbox/rc.xml"
umask 077
if [ -n "${FSB_VNC_PASSWORD:-}" ]; then
  printf '%s\n' "$FSB_VNC_PASSWORD" | vncpasswd -f > /tmp/vncpw
else
  head -c 8 /dev/urandom > /tmp/vncpw
fi
unset FSB_VNC_PASSWORD
Xvnc "$DISPLAY" -geometry "${FSB_WIDTH:-1280}x${FSB_HEIGHT:-800}" -depth 24 -rfbport 5900 -SecurityTypes VncAuth -rfbauth /tmp/vncpw \
  -AlwaysShared=0 -NeverShared=1 -DisconnectClients=1 -AcceptSetDesktopSize=1 -SendCutText=0 -AcceptCutText=1 \
  -nolisten tcp -desktop flatsearch >/dev/null 2>&1 &
i=0
while [ "$i" -lt 100 ] && [ ! -S /tmp/.X11-unix/X1 ]; do i=$((i + 1)); sleep 0.05; done
openbox >/dev/null 2>&1 &
exec /usr/local/bin/fsb-agent
