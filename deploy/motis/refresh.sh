#!/bin/sh
set -eu

: "${MOTIS_BIN:?path to the motis binary of the same version as the server image}"
: "${DEPLOY_HOST:?ssh host that runs the flatsearch compose project}"
DEPLOY_DIR="${DEPLOY_DIR:-/opt/flatsearch/deploy}"
FEED_URL="${FEED_URL:-https://www.opendata-oepnv.de/ht/de/datensaetze/sharing?tx_vrrkit_view%5Bsharing%5D=eyJkYXRhc2V0IjoiZGV1dHNjaGxhbmR3ZWl0ZS1zb2xsZmFocnBsYW5kYXRlbi1ndGZzIn0}"
WORK="${WORK:-$(mktemp -d)}"
HERE="$(cd "$(dirname "$0")" && pwd)"

cd "$WORK"
curl -fsSL -o delfi.zip "$FEED_URL"
sed 's#/data/input/gtfs.zip#delfi.zip#' "$HERE/config.yml" > config.yml
rm -rf data
"$MOTIS_BIN" import -c config.yml -d data
cat data/timetable_metrics.json
COPYFILE_DISABLE=1 tar -cf - data | ssh "$DEPLOY_HOST" "cd '$DEPLOY_DIR' && docker compose --profile motis-import run --rm -T motis-import sh -c 'rm -rf /data/next && mkdir /data/next && tar -xf - -C /data/next && rm -rf /data/previous && { [ ! -d /data/data ] || mv /data/data /data/previous; } && mv /data/next/data /data/data && rmdir /data/next && rm -rf /data/previous' && docker compose --profile motis restart motis"
rm -rf "$WORK/data" "$WORK/delfi.zip"
