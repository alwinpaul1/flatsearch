#!/bin/bash
role=${1:-slot}
fail=0
say() { printf '%-4s %s\n' "$1" "$2"; [ "$1" = PASS ] || fail=1; }
closed() {
  if timeout 2 bash -c "exec 3<>/dev/tcp/$1/$2" 2>/dev/null; then say FAIL "reachable $1:$2"; return 1; fi
}
HOSTS="172.17.0.1 172.18.0.1 172.18.0.2 172.18.0.3 172.18.0.4 172.31.249.1 172.31.250.1 100.111.104.6 ${FSB_HOST_IP:-217.154.173.148} 127.0.0.1"
PORTS="22 5432 55432 8080 8088 2019 9050 9867 9868 9869 6768"
tried=0
found=""
for host in $HOSTS; do
  batch=$( { for port in $PORTS; do ( timeout 2 bash -c "exec 3<>/dev/tcp/$host/$port" 2>/dev/null && echo "$host:$port" ) & done; wait; } )
  tried=$((tried + $(echo $PORTS | wc -w)))
  found="$found$batch"
done
if [ -z "$found" ]; then say PASS "none of $tried host, Walletify, Docker-bridge and Tailscale address:port pairs accept a connection"; else say FAIL "reachable: $(echo $found)"; fi
for net in 10.0.0.1 192.168.1.1 169.254.169.254; do
  closed "$net" 80 && say PASS "private range $net is unreachable"
done
if [ -e /var/run/docker.sock ] || [ -e /run/docker.sock ]; then say FAIL "a Docker socket is present"; else say PASS "no Docker socket"; fi
if awk '{ kind = ""; for (at = 1; at <= NF; at++) if ($at == "-") kind = $(at + 1); if (kind != "tmpfs" && $5 ~ /^\/(root|home|var\/run\/docker\.sock|run\/docker\.sock|etc\/flatsearch-login)(\/|$)/) found = 1 } END { exit !found }' /proc/self/mountinfo; then say FAIL "a host path is mounted"; else say PASS "no host home, /root or secret directory is mounted"; fi
if ls /root >/dev/null 2>&1 || [ -e /root/.hermes ]; then say FAIL "/root is readable"; else say PASS "/root and /root/.hermes cannot be read"; fi
[ "$(id -u)" != 0 ] && say PASS "runs as uid $(id -u), not root" || say FAIL "runs as root"
grep -q '^CapEff:\s*0000000000000000' /proc/self/status && say PASS "no capabilities" || say FAIL "has capabilities"
grep -q '^NoNewPrivs:\s*1' /proc/self/status && say PASS "no-new-privileges is set" || say FAIL "no-new-privileges is not set"
if touch /fsb-write-test 2>/dev/null; then say FAIL "root filesystem is writable"; else say PASS "root filesystem is read-only"; fi
case "$role" in
  slot)
    closed 1.1.1.1 443 && say PASS "no direct internet route (only the broker's allowlist proxy)"
    renderer=$(pgrep -f -- '--type=renderer' | head -1)
    if [ -n "$renderer" ]; then
      grep -q '^Seccomp:\s*2' "/proc/$renderer/status" && say PASS "Chrome renderer $renderer runs under a seccomp filter" || say FAIL "Chrome renderer has no seccomp filter"
      [ "$(readlink "/proc/$renderer/ns/pid")" != "$(readlink /proc/self/ns/pid)" ] && say PASS "Chrome renderer runs in its own PID namespace (sandbox on)" || say FAIL "Chrome renderer shares the PID namespace"
      [ "$(readlink "/proc/$renderer/ns/net")" != "$(readlink /proc/self/ns/net)" ] && say PASS "Chrome renderer runs in its own network namespace" || say FAIL "Chrome renderer shares the network namespace"
    fi
    if pgrep -af chrome | grep -q -- '--no-sandbox'; then say FAIL "Chrome runs with --no-sandbox"; else say PASS "no Chrome process has --no-sandbox"; fi
    ;;
  edge)
    if timeout 4 bash -c 'exec 3<>/dev/tcp/1.1.1.1/443' 2>/dev/null; then say PASS "public internet is reachable (needed for the tunnel and the site proxy)"; else say FAIL "no internet"; fi
    ;;
esac
exit $fail
