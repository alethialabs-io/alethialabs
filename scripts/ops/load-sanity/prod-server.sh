#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# Runs ON the sandbox box, from a branch env's tree (/opt/alethia/envs/<slug>). Builds the console
# the way apps/console/Dockerfile does (`next build`, output: standalone) and serves it with
# `node apps/console/server.js` on a spare loopback port, against that env's own .env — database,
# OpenFGA store and storage — so load-sanity.mjs can measure the PRODUCTION server rather than
# `next dev`, whose per-request compile and dev overlays are not what prod runs (REL-L9, #6910).
#
#   bash scripts/ops/load-sanity/prod-server.sh build           # next build (several minutes)
#   bash scripts/ops/load-sanity/prod-server.sh start [port]    # serve it in tmux, default :3900
#   bash scripts/ops/load-sanity/prod-server.sh stop            # kill it
#
# Three deliberate differences from the image, all stated in docs/ops/capacity.md: @alethia/ee is the
# env's development build (not the release-image define); nothing is containerised, so there is no
# cgroup limit and the measured RSS is the process tree's own; and the storage keys are throwaway
# (see `start`).
set -euo pipefail

CMD="${1:?build | start [port] | stop}"
PORT="${2:-3900}"
SESSION="load-sanity-prod"
APP="apps/console"
STANDALONE="$APP/.next/standalone"

case "$CMD" in
build)
  [ -f .env ] || { echo "✗ run from a branch env's tree (no .env here)" >&2; exit 1; }
  set -a
  # shellcheck disable=SC1091
  . ./.env
  set +a
  export NODE_ENV=production NODE_OPTIONS=--max-old-space-size=6144
  pnpm -F @alethia/ee build
  pnpm -C "$APP" build
  # The Dockerfile's runner stage copies these beside the traced server; do the same.
  rm -rf "$STANDALONE/$APP/.next/static" "$STANDALONE/$APP/public"
  cp -r "$APP/.next/static" "$STANDALONE/$APP/.next/static"
  cp -r "$APP/public" "$STANDALONE/$APP/public"
  echo "✓ built $STANDALONE/$APP/server.js"
  ;;
start)
  [ -f "$STANDALONE/$APP/server.js" ] || { echo "✗ not built — run: $0 build" >&2; exit 1; }
  tmux kill-session -t "$SESSION" 2>/dev/null || true
  # A production boot refuses the template storage keys a branch env's SeaweedFS is configured with
  # (lib/crypto/secrets.ts). Neither load scenario reads or writes object storage, so the server gets
  # throwaway keys generated here: any storage call it did make would fail and be counted as an error
  # by load-sanity.mjs, never pass silently. The env's SeaweedFS and .env are left untouched.
  tmux new -d -s "$SESSION" \
    "set -a && . $PWD/.env && set +a && cd $PWD/$STANDALONE && \
     ALETHIA_STORAGE_ACCESS_KEY_ID=\$(openssl rand -hex 16) \
     ALETHIA_STORAGE_SECRET_ACCESS_KEY=\$(openssl rand -hex 32) \
     NODE_ENV=production PORT=$PORT HOSTNAME=127.0.0.1 node $APP/server.js 2>&1 | tee /var/log/$SESSION.log"
  for _ in $(seq 1 60); do
    if curl -fsS -o /dev/null "http://localhost:$PORT/login" 2>/dev/null; then
      echo "✓ production console on :$PORT (log /var/log/$SESSION.log)"
      exit 0
    fi
    sleep 2
  done
  echo "✗ did not answer on :$PORT within 2 min — tail /var/log/$SESSION.log" >&2
  exit 1
  ;;
stop)
  tmux kill-session -t "$SESSION" 2>/dev/null || true
  echo "✓ stopped"
  ;;
*)
  echo "✗ unknown command: $CMD" >&2
  exit 2
  ;;
esac
