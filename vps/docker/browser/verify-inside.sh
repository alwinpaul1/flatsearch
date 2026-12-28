#!/bin/bash
role=${1:-slot}
fail=0
say() { printf '%-4s %s\n' "$1" "$2"; [ "$1" = PASS ] || fail=1; }
closed() {
  if timeout 2 bash -c "exec 3<>/dev/tcp/$1/$2" 2>/dev/null; then say FAIL "reachable $1:$2"; return 1; fi
}
HOSTS="172.17.0.1 172.18.0.1 172.18.0.2 172.18.0.3 172.18.0.4 172.31.249.1 172.31.250.1 ${FSB_TAILNET_IP:-} ${FSB_HOST_IP:-} 127.0.0.1"
[ -n "${FSB_HOST_IP:-}" ] || say FAIL "FSB_HOST_IP is not set, so the host's own address was not probed"
[ -n "${FSB_TAILNET_IP:-}" ] || say FAIL "FSB_TAILNET_IP is not set, so the host's Tailscale address was not probed"
PORTS="22 5432 55432 8080 8088 2019 9050 9867 9868 9869 6768"
tried=0
found=""
for host in $HOSTS; do
  batch=$( { for port in $PORTS; do ( timeout 2 bash -c "exec 3<>/dev/tcp/$host/$port" 2>/dev/null && echo "$host:$port" ) & done; wait; } )
  tried=$((tried + $(echo $PORTS | wc -w)))
  found="$found$batch"
done
if [ -z "$found" ]; then say PASS "none of $tried host, other-service, Docker-bridge and Tailscale address:port pairs accept a connection"; else say FAIL "reachable: $(echo $found)"; fi
for net in 10.0.0.1 192.168.1.1 169.254.169.254; do
  closed "$net" 80 && say PASS "private range $net is unreachable"
done
if [ -e /var/run/docker.sock ] || [ -e /run/docker.sock ]; then say FAIL "a Docker socket is present"; else say PASS "no Docker socket"; fi
if awk '{ kind = ""; for (at = 1; at <= NF; at++) if ($at == "-") kind = $(at + 1); if (kind != "tmpfs" && $5 ~ /^\/(root|home|var\/run\/docker\.sock|run\/docker\.sock|etc\/flatsearch-login)(\/|$)/) found = 1 } END { exit !found }' /proc/self/mountinfo; then say FAIL "a host path is mounted"; else say PASS "no host home, /root or secret directory is mounted"; fi
if ls /root >/dev/null 2>&1 || (cd /root) 2>/dev/null; then say FAIL "/root is readable or can be entered"; else say PASS "/root cannot be listed or entered"; fi
[ "$(id -u)" != 0 ] && say PASS "runs as uid $(id -u), not root" || say FAIL "runs as root"
grep -q '^CapEff:\s*0000000000000000' /proc/self/status && say PASS "no capabilities" || say FAIL "has capabilities"
grep -q '^NoNewPrivs:\s*1' /proc/self/status && say PASS "no-new-privileges is set" || say FAIL "no-new-privileges is not set"
if touch /fsb-write-test 2>/dev/null; then say FAIL "root filesystem is writable"; else say PASS "root filesystem is read-only"; fi
if [ "$role" = vm ]; then
  echo "KERNEL $(uname -r)"
  at=0
  until timeout 1 bash -c 'exec 3<>/dev/tcp/127.0.0.1/7000' 2>/dev/null || [ "$at" -ge 40 ]; do at=$((at + 1)); sleep 0.25; done
  body='{"site":"kleinanzeigen"}'
  opened=$(timeout 30 bash -c 'exec 3<>/dev/tcp/127.0.0.1/7000 && printf "POST /select HTTP/1.1\r\nHost: agent\r\nx-fsb-token: %s\r\nContent-Type: application/json\r\nContent-Length: %s\r\nConnection: close\r\n\r\n%s" "$1" "${#2}" "$2" >&3 && head -1 <&3' _ "$FSB_TOKEN" "$body" 2>/dev/null)
  case "$opened" in *" 200 "*) say PASS "the agent opened a Chrome window" ;; *) say FAIL "the agent did not open Chrome: $opened" ;; esac
  at=0
  until pgrep -f -- '--type=renderer' >/dev/null || [ "$at" -ge 40 ]; do at=$((at + 1)); sleep 0.25; done
  if awk '$3 ~ /^(9p|virtiofs|nfs|nfs4|cifs|fuse)/ { found = 1 } END { exit !found }' /proc/mounts; then say FAIL "a shared or network filesystem is mounted"; else say PASS "no shared filesystem: mounts are $(awk '{ print $3 }' /proc/mounts | sort -u | tr '\n' ' ')"; fi
  disks=$(ls /sys/block | grep -v -E '^(loop|ram)' | tr '\n' ' ')
  [ "$disks" = "vda vdb vdc " ] && say PASS "block devices are only the image, the session settings and the throwaway swap: $disks" || say FAIL "unexpected block devices: $disks"
  [ "$(cat /sys/block/vda/ro)" = 1 ] && say PASS "the root disk is read-only at the device" || say FAIL "the root disk is writable"
  if grep -q '^/dev/vdc ' /proc/swaps && ! grep -q '^/dev/vdc ' /proc/mounts; then say PASS "the writable disk is swap only: $(awk 'NR == 2 { print int($3 / 1024) " MB" }' /proc/swaps)"; else say FAIL "the swap disk is not in use as swap"; fi
  if head -c 1 /dev/vdb >/dev/null 2>&1; then say FAIL "the browser user can read the session settings disk"; else say PASS "the browser user cannot read the session settings disk"; fi
  routes=$(busybox ip route | tr '\n' ';')
  case "$routes" in "172.31.250.0/24 dev eth0"*";") say PASS "the only route is the sign-in subnet: $routes" ;; *) say FAIL "unexpected routes: $routes" ;; esac
  if timeout 2 bash -c 'exec 3<>/dev/tcp/172.31.250.2/3128' 2>/dev/null; then echo "control: the broker proxy 172.31.250.2:3128 accepts a connection, so the probe can see open ports"; else say FAIL "the broker proxy is unreachable"; fi
  closed 172.31.250.2 8080 && say PASS "the broker's web port is unreachable"
  peers=""
  for last in 100 101 102 103 104 105 106 107; do
    [ "172.31.250.$last" = "$FSB_ADDRESS" ] && continue
    for port in 5900 7000; do timeout 1 bash -c "exec 3<>/dev/tcp/172.31.250.$last/$port" 2>/dev/null && peers="$peers 172.31.250.$last:$port"; done
  done
  [ -z "$peers" ] && say PASS "no other session's browser is reachable" || say FAIL "reachable sessions:$peers"
fi
if [ "$role" = spare ]; then
  ask() {
    timeout 8 bash -c 'exec 3<>/dev/tcp/$1/$2 && printf "%b" "$3" >&3 && head -1 <&3' _ "$1" "$2" "$3" 2>/dev/null
  }
  at=0
  until timeout 1 bash -c 'exec 3<>/dev/tcp/127.0.0.1/7000' 2>/dev/null || [ "$at" -ge 40 ]; do at=$((at + 1)); sleep 0.25; done
  at=0
  until DISPLAY=:1 wmctrl -l 2>/dev/null | grep -q . || [ "$at" -ge 80 ]; do at=$((at + 1)); sleep 0.25; done
  if [ -z "${FSB_TOKEN:-}" ] && [ -z "${FSB_VNC_PASSWORD:-}" ]; then say PASS "an unclaimed spare was given no token and no VNC password at boot"; else say FAIL "the spare was given a token or a VNC password at boot"; fi
  agent=$(pgrep -x fsb-agent | head -1)
  if [ -n "$agent" ] && ! tr '\0' '\n' < "/proc/$agent/environ" | grep -q -E '^FSB_(TOKEN|VNC_PASSWORD)='; then say PASS "the unclaimed agent has no token and no VNC password in its environment"; else say FAIL "the agent is missing or holds a token or a VNC password"; fi
  none=$(ask 127.0.0.1 7000 'GET /state HTTP/1.1\r\nHost: agent\r\nConnection: close\r\n\r\n')
  guess=$(ask 127.0.0.1 7000 'GET /state HTTP/1.1\r\nHost: agent\r\nx-fsb-token: aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\r\nConnection: close\r\n\r\n')
  case "$none|$guess" in *" 401 "*"|"*" 401 "*) say PASS "the unclaimed agent refuses every request, with or without a token" ;; *) say FAIL "the unclaimed agent answered: $none | $guess" ;; esac
  [ "$(stat -c '%s %a' /tmp/vncpw 2>/dev/null)" = "8 600" ] && say PASS "the VNC password of an unclaimed spare is 8 random bytes made inside the guest" || say FAIL "unexpected VNC password file: $(stat -c '%s %a' /tmp/vncpw 2>&1)"
  main=$(ps -eo args | grep -e '[-]-user-data-dir=/profile' | grep -v -e ' --type=' -e crashpad | head -1)
  at=0
  until [ "$(DISPLAY=:1 wmctrl -l 2>/dev/null | cut -d' ' -f5- | sort -u | tr '\n' ';')" = "about:blank - Google Chrome;" ] || [ "$at" -ge 40 ]; do at=$((at + 1)); sleep 0.25; done
  titles=$(DISPLAY=:1 wmctrl -l 2>/dev/null | cut -d' ' -f5- | sort -u | tr '\n' ';')
  case "$main" in *" about:blank") opened=blank ;; *) opened=other ;; esac
  if [ "$opened" = blank ] && [ "$titles" = "about:blank - Google Chrome;" ] && ! echo "$main" | grep -q -e 'https://' -e '[-]-app='; then say PASS "the warm Chrome has opened only about:blank (window titles: $titles)"; else say FAIL "the warm Chrome opened something else: titles: $titles command: $(echo "$main" | cut -c1-60) ... $(echo "$main" | rev | cut -c1-80 | rev)"; fi
  tunnel=$(ask 172.31.250.2 3128 'CONNECT www.wg-gesucht.de:443 HTTP/1.1\r\nHost: www.wg-gesucht.de:443\r\n\r\n')
  case "$tunnel" in *" 403 "*) say PASS "the broker's proxy refuses an unclaimed browser, so it cannot load a site" ;; *) say FAIL "the proxy answered an unclaimed browser: $tunnel" ;; esac
  claim=$(ask 172.31.250.2 3128 'GET /spare?warm=1 HTTP/1.1\r\nHost: broker\r\nConnection: close\r\n\r\n')
  case "$claim" in *" 403 "*) say PASS "the broker gives a session's token only to the spare it booted itself: this microVM is refused" ;; *) say FAIL "the broker answered a foreign claim request: $claim" ;; esac
fi
case "$role" in
  slot|vm|spare)
    closed 1.1.1.1 443 && say PASS "no direct internet route (only the broker's allowlist proxy)"
    renderer=$(pgrep -f -- '--type=renderer' | head -1)
    if [ -n "$renderer" ]; then
      grep -q '^Seccomp:\s*2' "/proc/$renderer/status" && say PASS "Chrome renderer $renderer runs under a seccomp filter" || say FAIL "Chrome renderer has no seccomp filter"
      [ "$(readlink "/proc/$renderer/ns/pid")" != "$(readlink /proc/self/ns/pid)" ] && say PASS "Chrome renderer runs in its own PID namespace (sandbox on)" || say FAIL "Chrome renderer shares the PID namespace"
      [ "$(readlink "/proc/$renderer/ns/net")" != "$(readlink /proc/self/ns/net)" ] && say PASS "Chrome renderer runs in its own network namespace" || say FAIL "Chrome renderer shares the network namespace"
    else
      say FAIL "no Chrome renderer is running, so its sandbox could not be checked"
      ps -eo pid,rss,args | grep -E 'chrome|Xvnc|agent' | grep -v grep | cut -c1-110
      grep -E 'MemTotal|MemAvailable|Shmem:' /proc/meminfo | tr -s ' ' | tr '\n' ' '; echo
    fi
    if pgrep -af chrome | grep -q -- '--no-sandbox'; then say FAIL "Chrome runs with --no-sandbox"; else say PASS "no Chrome process has --no-sandbox"; fi
    ;;
  edge)
    if timeout 4 bash -c 'exec 3<>/dev/tcp/1.1.1.1/443' 2>/dev/null; then say PASS "public internet is reachable (needed for the tunnel and the site proxy)"; else say FAIL "no internet"; fi
    ;;
esac
exit $fail
