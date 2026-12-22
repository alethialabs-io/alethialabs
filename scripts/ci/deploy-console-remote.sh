#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# THE ON-BOX HALF OF THE PRODUCTION DEPLOY. scripts/ci/deploy-console-assemble-env.sh copies this
# file to the box and runs it as a detached transient systemd unit (scripts/ci/deploy-box-unit.sh),
# never inside the ssh session, and polls its log and exit code over fresh connections (#9546).
#
# WHY DETACHED. The deploy reaches the box only through the Cloudflare Tunnel, which runs in this
# stack's own `cloudflared` container. On 2026-12-17 this body ran as `ssh … bash -s`, `up -d`
# recreated cloudflared, the ssh session dropped, and the compose client got SIGHUP mid-`up`: the
# new cloudflared was created but never started and app/admin were left half-recreated. Production
# was down for over an hour. As a systemd unit, nothing a dropped connection does reaches this
# script.
#
# WHY CLOUDFLARED IS LAST AND ALONE. The main `up -d` names every service EXCEPT cloudflared, so
# a pull can never recreate it there. It is brought up as the deliberate final step, then checked
# from the box through its metrics `/ready` (200 once at least one edge connection is up). If it
# does not come back, this starts the previous cloudflared image (tagged
# alethia-local/cloudflared:previous at the start of the run) and the deploy still fails, so the
# run is red and someone looks.
#
# THE ENV CONTRACT (set by systemd-run --setenv; nothing is interpolated into this file):
#   IMAGE_TAG    the sha being deployed
#   APPS_BUILT   true when this run rebuilt the apps images (the provenance check below)
# $cf (the -f list) and $services are split into words on purpose.
# shellcheck disable=SC2086
set -euo pipefail
: "${IMAGE_TAG:?IMAGE_TAG is not set: this runs only as the deploy unit deploy-console-assemble-env.sh starts}"
: "${APPS_BUILT?APPS_BUILT is not set: this runs only as the deploy unit deploy-console-assemble-env.sh starts}"
echo "deploy unit: ${INVOCATION_ID:+systemd invocation $INVOCATION_ID, }deploying $IMAGE_TAG (apps rebuilt: ${APPS_BUILT:-unknown})"
cd /opt/alethia
git fetch origin main
git checkout -f "$IMAGE_TAG"
mv -f .env.new .env
# admin.image.env is untracked and written only by alethialabs-io/web's deploy: one
# line, ALETHIA_ADMIN_IMAGE_TAG=<that repo's sha>. It is the ONLY source of admin's tag,
# because this repo no longer builds that image. The file is required: .env above starts
# the `admin` profile, and without a tag compose would pull `admin:unset` and fail half-way
# through `up`, so refuse here, before any container changes, with the fix named.
# Anything else in the file refuses too, so the file can set admin's tag and nothing else.
if [ ! -f admin.image.env ]; then
  echo "::error::/opt/alethia/admin.image.env is missing, so admin has no image tag. Run the \"Deploy admin\" workflow in alethialabs-io/web (it writes the file), then re-run this deploy." >&2
  exit 1
fi
admin_line="$(grep -E '^ALETHIA_ADMIN_IMAGE_TAG=[0-9a-f]{7,40}$' admin.image.env || true)"
if [ "$(grep -cv '^[[:space:]]*$' admin.image.env)" != 1 ] || [ -z "$admin_line" ]; then
  echo "admin.image.env must hold exactly one line ALETHIA_ADMIN_IMAGE_TAG=<sha>; refusing to deploy" >&2
  exit 1
fi
grep -v '^ALETHIA_ADMIN_IMAGE_TAG=' .env > .env.admin-tag && mv -f .env.admin-tag .env
echo "$admin_line" >> .env
echo "admin image tag from admin.image.env: ${admin_line#*=}"
# marketing.image.env and blog.image.env: the same contract as admin.image.env, for the two
# public-site services alethialabs-io/web builds and deploys (#7969). Each is untracked, written only
# by that repo's deploy, one line <KEY>=<that repo's sha>, and REQUIRED: this repo no longer builds
# either image, so there is no tag to fall back to, and compose would pull `<svc>:unset` and fail
# half-way through `up`. Absent or malformed, the deploy refuses here, before any container changes.
web_image_tag() {
  local svc="$1" key="$2" file="$1.image.env" line
  if [ ! -f "$file" ]; then
    echo "::error::/opt/alethia/$file is missing, so $svc has no image tag. Run the deploy in alethialabs-io/web (it writes the file), then re-run this deploy." >&2
    exit 1
  fi
  line="$(grep -E "^${key}=[0-9a-f]{7,40}\$" "$file" || true)"
  if [ "$(grep -cv '^[[:space:]]*$' "$file")" != 1 ] || [ -z "$line" ]; then
    echo "$file must hold exactly one line ${key}=<sha>; refusing to deploy" >&2
    exit 1
  fi
  grep -v "^${key}=" .env > ".env.${svc}-tag" && mv -f ".env.${svc}-tag" .env
  echo "$line" >> .env
  echo "$svc image tag from $file: ${line#*=}"
}
web_image_tag marketing ALETHIA_MARKETING_IMAGE_TAG
web_image_tag blog ALETHIA_BLOG_IMAGE_TAG
# THE HOSTED RUNNER'S ENVIRONMENT is an allowlist, not the box's .env. .env holds every production
# secret (database, object store, mail, billing, the fleet's cloud token); the runner reads none of
# them, and a process that holds a secret it does not need is one more place it can leak from. So
# the runner's env_file is runner.env (deploy/prod/docker-compose.prod.yml), written here from .env
# with only the settings the runner reads: its registration, its receipt key, its feature and
# policy switches, cost estimation and telemetry. A setting the runner starts reading must be added
# to this pattern, or the runner will not see it (apps/runner/cmd/runner/main_test.go checks the
# pattern against every setting name the runner's code reads).
runner_env_keys='ALETHIA_RUNNER_(BOOTSTRAP_TOKEN|ID|TOKEN|SLOTS|PROVIDERS|INSTANCE_ID|IMAGE)|ALETHIA_RECEIPT_SIGNING_KEY'
runner_env_keys="$runner_env_keys"'|ALETHIA_(LOG_LEVEL|DEBUG|DEPLOYMENT_MODE|IAC_VERSION|INFRACOST_[A-Z0-9_]+|ENGINE_SOURCE|ENGINE_DIR|ENGINE_CACHE_DIR|WORKER_HOME_BASE|GIT_ALLOWED_HOSTS)'
runner_env_keys="$runner_env_keys"'|ALETHIA_(HELM_REGISTRY_ALLOW_PRIVATE|COST_CEILING_MONTHLY_USD|SPEND_[A-Z0-9_]+|BREAKGLASS_STATE_SURGERY_ENABLED|CAPACITY_RETRY_SCHEDULE)'
runner_env_keys="$runner_env_keys"'|ALETHIA_(BYO_DB_USERS_ENABLED|BYO_DB_PASSWORD_[A-Z0-9_]+|BYO_IAC_PROVIDER_ALLOWLIST|XACCT_[A-Z0-9_]+_ENABLED|VERIFY_ACCESS_ANALYZER)'
runner_env_keys="$runner_env_keys"'|ALETHIA_(ENABLE_HIDDEN_CLOUDS|CANCEL_GRACE_SECONDS|SKIP_NODE_FIT_GATE|CLUSTER_[A-Z0-9_]+|ADDON_CONVERGE_TIMEOUT|ARGOCD_[A-Z0-9_]+|VCLUSTER_CHART_[A-Z0-9_]+)'
runner_env_keys="$runner_env_keys"'|INFRACOST_API_KEY|OTEL_[A-Z0-9_]+|SENTRY_[A-Z0-9_]+'
( umask 077; grep -E "^(${runner_env_keys})=" .env > runner.env.new || true )
mv -f runner.env.new runner.env
echo "runner.env: $(grep -c . runner.env || true) of $(grep -c '^[A-Za-z_]' .env || true) .env settings reach the hosted runner"
AK="$(grep -m1 '^ALETHIA_STORAGE_ACCESS_KEY_ID=' .env | cut -d= -f2-)"
SK="$(grep -m1 '^ALETHIA_STORAGE_SECRET_ACCESS_KEY=' .env | cut -d= -f2-)"
cat > deploy/seaweedfs/s3.json <<JSON
{ "identities": [ { "name": "alethia", "credentials": [ { "accessKey": "${AK}", "secretKey": "${SK}" } ], "actions": ["Admin", "Read", "Write", "List", "Tagging"] } ] }
JSON
cf="-f docker-compose.yml -f deploy/prod/docker-compose.prod.yml -f deploy/prod/docker-compose.tunnel.yml"
# CONTAINERS STAY OFF THE CLOUD METADATA SERVICE (169.254.169.254), now and after every reboot.
# The hosted runner runs each job in its own container on the runner's network
# (deploy/prod/docker-compose.prod.yml, ALETHIA_SANDBOX_NETWORK_SEPARATED=1), and checks at start-up
# that the metadata service does not answer there: if it does, the runner refuses to start
# (apps/runner/internal/agent/sandbox_select.go). The rule sits in DOCKER-USER, the chain Docker
# evaluates for container traffic and never flushes, so it covers every bridge network and leaves
# the host's own traffic alone. A oneshot unit re-adds it after every Docker start, because a reboot
# loses iptables rules. Not fatal here: a failure leaves the runner stopped with that reason in its
# log, and every other service deploys as before.
metadata_rule='iptables -N DOCKER-USER 2>/dev/null; iptables -C DOCKER-USER -d 169.254.169.254/32 -j DROP 2>/dev/null || iptables -I DOCKER-USER -d 169.254.169.254/32 -j DROP'
metadata_unit=/etc/systemd/system/alethia-metadata-block.service
if printf '%s\n' \
    '[Unit]' \
    'Description=Keep containers off the cloud metadata service (Alethia hosted runner)' \
    'After=docker.service' 'Requires=docker.service' 'PartOf=docker.service' \
    '[Service]' 'Type=oneshot' 'RemainAfterExit=yes' \
    "ExecStart=/bin/sh -c '$metadata_rule'" \
    '[Install]' 'WantedBy=docker.service' > "$metadata_unit.new" &&
  { cmp -s "$metadata_unit.new" "$metadata_unit" || { mv -f "$metadata_unit.new" "$metadata_unit" && systemctl daemon-reload; }; } &&
  systemctl enable alethia-metadata-block.service >/dev/null 2>&1 &&
  sh -c "$metadata_rule"; then
  echo "metadata block: in place for containers (and re-applied after every Docker start)"
else
  echo "::warning::could not block the metadata service for containers; the hosted runner will refuse to start until it is"
fi
rm -f "$metadata_unit.new"
# THE CLOUDFLARED TO FALL BACK TO (#9546), recorded before anything changes. Whatever image the
# current cloudflared container was created from is tagged alethia-local/cloudflared:previous, so
# the prune below cannot take it and the final step can start it again if the new one does not
# reconnect. No container (a first deploy) means no fallback, and the final step says so.
prev_cf_cid="$(docker compose $cf ps -a -q cloudflared 2>/dev/null | head -n1 || true)"
prev_cf_image=""
if [ -n "$prev_cf_cid" ]; then
  prev_cf_image="$(docker inspect -f '{{.Image}}' "$prev_cf_cid" 2>/dev/null || true)"
  if [ -n "$prev_cf_image" ] && docker tag "$prev_cf_image" alethia-local/cloudflared:previous; then
    echo "cloudflared fallback: alethia-local/cloudflared:previous = $prev_cf_image"
  else
    prev_cf_image=""
    echo "::warning::could not record the running cloudflared image; a failed tunnel restart has no fallback"
  fi
fi
# Reclaim disk BEFORE pulling: the box accumulates one sha-tagged image set per
# deploy, and the old `docker image prune -f` (dangling-only, post-pull) never freed
# them → the disk fills and `compose pull` dies with "no space left on device".
# `-af` drops ALL unused images; images backing running containers are protected, so
# this is safe (rollback re-pulls from GHCR). Build cache too (the box never builds).
echo "disk before prune:"; df -h / 2>/dev/null || true
docker image prune -af || true
docker builder prune -af || true
echo "disk after prune:"; df -h / 2>/dev/null || true
docker compose $cf pull
# EVERY SERVICE BUT CLOUDFLARED (#9546). The list is the project's own (`config --services`, which
# honours COMPOSE_PROFILES from .env), minus cloudflared, which carries the tunnel this deploy is
# reached through. It is brought up on its own as the last step below. Nothing depends on it, so
# naming the others cannot start it as a dependency.
services="$(docker compose $cf config --services | grep -vx cloudflared || true)"
[ -n "$services" ] || { echo "::error::compose lists no services to deploy"; exit 1; }
# THE RUNNER CANARY, before the running runner is replaced. The hosted runner runs every job in its
# own container and refuses to start when it cannot (apps/runner/internal/agent/sandbox_select.go).
# So the new image is run ONCE first, as a one-off container of the `runner` service — the same
# image, environment, devices, security options and network the new runner would get — doing
# nothing but `runner sandbox-canary`: the start-up checks, then one trivial job container end to
# end, which also checks from inside it that the metadata service does not answer. If it fails, the
# runner is left out of this deploy: the runner already running keeps serving jobs, every other
# service deploys, and the deploy is failed at the end with the canary's own message.
canary_subcommand=sandbox-canary
runner_held=""
if printf '%s\n' "$services" | grep -qx runner; then
  echo "::group::runner canary (new image, production sandbox options)"
  canary_rc=0
  # What a job container must NOT reach on this box: every other service, by the name and port
  # the runner would use if it could. (The metadata service is always checked.)
  canary_unreachable="app:3000,postgres:5432,seaweedfs:8333,openfga:8080,openfga-db:5432,redis:6379,caddy:80,docs:3000"
  timeout 1800 docker compose $cf run --rm --no-deps -T runner "$canary_subcommand" --must-not-reach "$canary_unreachable" || canary_rc=$?
  echo "::endgroup::"
  if [ "$canary_rc" = 0 ]; then
    echo "✓ runner canary passed: the new runner can isolate jobs on this box"
  else
    runner_held="the new runner image failed its sandbox canary (exit $canary_rc; its output is in the group above)"
    echo "::error::${runner_held}. The running runner is kept and keeps serving jobs; every other service deploys."
    services="$(printf '%s\n' "$services" | grep -vx runner || true)"
  fi
fi
echo "services in the main up: $(printf '%s' "$services" | tr '\n' ' ')"
# If `up` fails, the culprit is almost always the one-shot `migrate` service (the app is
# gated on it via depends_on: service_completed_successfully). compose only prints an opaque
# "didn't complete successfully", so dump the migrate container's logs + service status
# BEFORE exiting — makes the real Postgres error visible in the GitHub Actions log (no SSH).
if ! docker compose $cf up -d --remove-orphans $services; then
  echo "::group::migrate logs (deploy failed)"
  docker logs alethia-migrate-1 --tail 200 2>&1 || true
  echo "::endgroup::"
  echo "::group::compose ps"
  docker compose $cf ps || true
  echo "::endgroup::"
  exit 1
fi
# A SHA tag is only a registry label. Read provenance from the running app container so a
# stale image tagged as this commit cannot turn the production deploy green (#2746). An
# apps build must name this exact SHA. A runner-only release legitimately retags the older,
# code-equivalent console image; `retag-unchanged` already diff-gated that source commit.
app_id="$(docker compose $cf ps -q app)"
deployed_commit="$(docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$app_id" \
  | sed -n 's/^ALETHIA_SOURCE_COMMIT=//p' | head -n1)"
if [ -z "$deployed_commit" ]; then
  echo "::error::Running console carries no ALETHIA_SOURCE_COMMIT provenance."
  exit 1
fi
if [ "$APPS_BUILT" = true ] && [ "$deployed_commit" != "$IMAGE_TAG" ]; then
  echo "::error::Running console provenance '${deployed_commit:-missing}' does not match promoted SHA '$IMAGE_TAG'."
  exit 1
fi
echo "✓ running console carries ALETHIA_SOURCE_COMMIT=$deployed_commit (apps rebuilt: $APPS_BUILT)"
# `git checkout` replaces tracked files atomically. Caddy bind-mounts one
# tracked file, so its existing mount can stay attached to the old inode
# even though /opt/alethia now shows the new routes. Compose cannot detect
# bind-mounted content changes and otherwise reports the container as
# "Running". Recreate it on every release so routing changes take effect.
docker compose $cf up -d --force-recreate --no-deps caddy
docker compose $cf exec -T caddy caddy validate --config /etc/caddy/Caddyfile
# ...and then RESTART CLOUDFLARED, because the recreate above just invalidated it.
#
# `--no-deps` is what makes the line above safe to run on its own, and it is also why the
# tunnel breaks: cloudflared proxies to `http://caddy:80` BY SERVICE NAME over the compose
# network, and it is already running by this point (it was running before this deploy). Force-
# recreating caddy destroys that container and creates a new one with a NEW IP, while
# cloudflared keeps its pooled connections pointed at the address that no longer exists.
# Cloudflare's edge then has no origin and every request to alethialabs.io is a 502.
#
# That is not hypothetical: the #2747 promotion deployed at 06:27:08Z on 2026-08-26 and
# took the marketing site down. `caddy validate` passed, every container reported Started,
# the job went green, and the site had been 502 for minutes before anyone looked.
#
# Restarting cloudflared re-resolves the service name. It costs ~1s and is a no-op for
# correctness when caddy did not actually change.
#
# THIS IS ALSO THE ONE PLACE CLOUDFLARED CHANGES (#9546), and it is the last thing the deploy
# does. `up -d --no-deps cloudflared` creates, recreates or starts it only when its definition
# differs from what runs (a deliberate pin bump, a changed command) or it is not running (the
# created-but-never-started state 2026-12-17 left behind). If that did not replace the container,
# the restart re-resolves caddy as above; a new container resolves it anyway. The tunnel this
# deploy was reached through drops here for a few seconds: the ssh poller retries through it, and
# this unit does not notice.
#
# Then ask cloudflared itself, from the box, whether it reconnected: GET /ready on its metrics
# port (deploy/prod/docker-compose.tunnel.yml pins `--metrics 0.0.0.0:20241`) answers 200 once at
# least one connection to the edge is up and 503 before. The image is distroless, so the probe
# runs from the host against the container's address on the compose network, or through caddy's
# busybox wget when the host has no curl. Up to ~90s.
cloudflared_probe() {
  local cid ip
  cid="$(docker compose $cf ps -q cloudflared 2>/dev/null | head -n1 || true)"
  [ -n "$cid" ] || return 1
  if command -v curl >/dev/null 2>&1; then
    ip="$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}' "$cid" 2>/dev/null | awk '{print $1}')"
    [ -n "$ip" ] || return 1
    curl -fsS --max-time 3 -o /dev/null "http://${ip}:20241/ready" 2>/dev/null
  else
    docker compose $cf exec -T caddy wget -q -T 3 -O /dev/null http://cloudflared:20241/ready >/dev/null 2>&1
  fi
}
cloudflared_ready() {
  local i
  for i in $(seq 1 45); do
    if cloudflared_probe; then
      echo "✓ cloudflared /ready: connected to Cloudflare's edge (check ${i})"
      return 0
    fi
    sleep 2
  done
  return 1
}
cf_cid_before="$(docker compose $cf ps -a -q cloudflared 2>/dev/null | head -n1 || true)"
cf_up_rc=0
docker compose $cf up -d --no-deps cloudflared || cf_up_rc=$?
cf_cid_after="$(docker compose $cf ps -a -q cloudflared 2>/dev/null | head -n1 || true)"
if [ "$cf_up_rc" = 0 ] && [ -n "$cf_cid_after" ] && [ "$cf_cid_after" = "$cf_cid_before" ]; then
  docker compose $cf restart cloudflared || cf_up_rc=$?
elif [ "$cf_up_rc" = 0 ]; then
  echo "cloudflared was (re)created from its pinned definition"
fi
if [ "$cf_up_rc" != 0 ] || ! cloudflared_ready; then
  echo "::error::cloudflared did not reconnect to Cloudflare's edge after the deploy (compose exit ${cf_up_rc}; /ready never answered 200)."
  docker compose $cf logs --no-color --tail 50 cloudflared 2>&1 || true
  new_cf_image="$(docker inspect -f '{{.Image}}' "$cf_cid_after" 2>/dev/null || true)"
  if [ -n "$prev_cf_image" ] && [ "$prev_cf_image" != "$new_cf_image" ]; then
    echo "Falling back to the previous cloudflared image ($prev_cf_image)."
    ALETHIA_CLOUDFLARED_IMAGE=alethia-local/cloudflared:previous \
      docker compose $cf up -d --no-deps --pull never cloudflared || true
  else
    echo "No different previous cloudflared image to fall back to; restarting it once more."
    docker compose $cf restart cloudflared || true
  fi
  if cloudflared_ready; then
    echo "::error::the tunnel is back on the fallback, but this deploy's cloudflared did not come up; the deploy is failed so someone looks."
  else
    echo "::error::the tunnel is still down after the fallback. Recover from the Hetzner web console: cd /opt/alethia && docker compose $cf up -d cloudflared"
  fi
  exit 1
fi
if [ -n "$runner_held" ]; then
  echo "::error::deploy incomplete: ${runner_held}. The previous runner is still the one serving jobs. Fix the box or the image, then re-run this deploy."
  exit 1
fi
docker image prune -f
