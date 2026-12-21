#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# Put production back on the image it ran before this deploy, after the post-deploy smoke failed
# (#8213). Run by `deploy-console.yml`'s `rollback` job, and by nothing else.
#
# WHY. On 2026-11-29 the smoke went red after a green deploy: every console server route answered
# 500, and production stayed broken until someone rolled it back by hand to the previous tag. The
# maintainer's ruling: record the running tag before the swap; when the smoke fails, put that tag
# back in the box `.env`, `compose pull` and `up -d --no-deps` the affected services, and smoke
# again. The run stays red either way, and the existing `report-failure` issue says which.
#
# WHAT IS RESTORED. Only image tags, only for running services whose image actually differs:
#
#   ALETHIA_IMAGE_TAG            app, docs, runner (from deploy/prod/docker-compose.prod.yml)
#   ALETHIA_MARKETING_IMAGE_TAG  marketing
#   ALETHIA_BLOG_IMAGE_TAG       blog
#
# The key → service map is READ from the prod compose file, not written here, so a service that
# starts using a key is rolled back with it. Two exclusions, on purpose:
#   - `migrate` is never re-run. Migrations only go forward; the previous console runs against the
#     schema this deploy migrated, exactly as it did for the minutes between `migrate` and `app`.
#   - admin's tag is not touched. This deploy does not change it (alethialabs-io/web owns it).
# The box's git checkout (compose files, Caddyfile) stays at this deploy's commit. A defect in those
# files is not something an image rollback can undo, and the re-run smoke will say so.
#
# THE EDGE CASES, each a distinct outcome the report reads:
#   no-previous      no previous tag was recorded (first deploy, or the read-back failed). Nothing
#                    on the box is touched — there is nothing known-good to go back to.
#   nothing-changed  every candidate service already runs the previous image: the same tag (a
#                    redeploy of one commit — never "roll back" to the tag that is live), or a
#                    retag-only run whose images are byte-identical. Nothing on the box is touched.
#   rolled-back      the tags were restored and every rolled-back container runs the previous image.
#   failed           anything else; the job is red and the report says the rollback failed.
#
# THE ENV CONTRACT (job env; nothing interpolated into this file):
#   ASM_SECRET_ID, ASM_REGION         the vault, as in deploy-console-assemble-env.sh
#   IMAGE_TAG                         this run's sha (for the log only)
#   PREVIOUS_IMAGE_TAG                `deploy`'s output; empty → no-previous
#   PREVIOUS_MARKETING_IMAGE_TAG      `deploy`'s output; may be empty
#   PREVIOUS_BLOG_IMAGE_TAG           `deploy`'s output; may be empty
#   GHCR_PULL_TOKEN                   optional; logs the box in to ghcr.io for the pull
#   GITHUB_OUTPUT                     receives `outcome` and `restored`
#
#   bash scripts/ci/deploy-console-rollback.sh               # the job: runner side, ssh's to the box
#   bash scripts/ci/deploy-console-rollback.sh --remote      # on the box (sent over ssh stdin)
#   bash scripts/ci/deploy-console-rollback.sh --self-test   # hermetic: a stub `docker`, every case

set -euo pipefail

SHA_RE='^[0-9a-f]{7,40}$'
TAG_KEYS="ALETHIA_IMAGE_TAG ALETHIA_MARKETING_IMAGE_TAG ALETHIA_BLOG_IMAGE_TAG"
PROD_COMPOSE="deploy/prod/docker-compose.prod.yml"
CF="-f docker-compose.yml -f deploy/prod/docker-compose.prod.yml -f deploy/prod/docker-compose.tunnel.yml"

# Print "<service> <image template>" for every service in the prod compose file whose image uses
# `${<key>…}`, minus `migrate` (see the header). Reads the file line-wise: a service is a two-space
# key under `services:`, its image the four-space `image:` line below it.
# $1 key, $2 compose file
services_for() {
  awk -v key="$1" '
    /^services:/ { s = 1; next }
    s && /^[^ #]/ { s = 0 }
    s && /^  [a-z][a-z0-9-]*:[ ]*$/ { svc = $1; sub(":", "", svc) }
    s && /^    image:/ {
      img = $0; sub(/^    image:[ ]*/, "", img); gsub(/"/, "", img)
      if (svc != "migrate" && index(img, "${" key ":") > 0) print svc, img
    }
  ' "$2"
}

# The image reference a template resolves to with <key> set to <tag>.
# $1 template, $2 key, $3 tag
resolve_ref() {
  printf '%s\n' "$1" | sed "s/\${$2[^}]*}/$3/"
}

# Replace (or append) KEY=VALUE in an env file.
# $1 file, $2 key, $3 value
set_key() {
  grep -v "^$2=" "$1" > "$1.tmp" || true
  printf '%s=%s\n' "$2" "$3" >> "$1.tmp"
  mv -f "$1.tmp" "$1"
}

# The previous tag recorded for a key (from the env the runner passed over ssh).
# $1 key
previous_for() {
  case "$1" in
    ALETHIA_IMAGE_TAG) printf '%s' "${PREV_IMAGE_TAG:-}" ;;
    ALETHIA_MARKETING_IMAGE_TAG) printf '%s' "${PREV_MARKETING_IMAGE_TAG:-}" ;;
    ALETHIA_BLOG_IMAGE_TAG) printf '%s' "${PREV_BLOG_IMAGE_TAG:-}" ;;
  esac
}

# ON THE BOX. Decide what differs, restore those tags in .env, pull, `up -d --no-deps` the affected
# services, and verify each runs the previous image. Prints `rollback-outcome=<x>` and
# `rollback-restored=<KEY=sha …>` as its last lines; the runner side reads them.
remote_main() {
  cd "${ROLLBACK_DIR:-/opt/alethia}"
  [ -f .env ] || { echo "no .env in $(pwd); refusing" >&2; exit 1; }
  [ -f "$PROD_COMPOSE" ] || { echo "no $PROD_COMPOSE in $(pwd); refusing" >&2; exit 1; }
  cp .env .env.rollback
  local key prev cur svc tmpl ref prev_id cid cur_id services="" restored="" any_previous=0 pairs
  : > .rollback-expected
  for key in $TAG_KEYS; do
    prev="$(previous_for "$key")"
    cur="$(sed -n "s/^${key}=//p" .env | head -n1)"
    if ! [[ "$prev" =~ $SHA_RE ]]; then
      echo "$key: no previous tag recorded; left at ${cur:-unset}"
      continue
    fi
    any_previous=1
    if [ "$prev" = "$cur" ]; then
      echo "$key: the previous tag $prev is the one live now; nothing to restore"
      continue
    fi
    pairs="$(services_for "$key" "$PROD_COMPOSE")"
    if [ -z "$pairs" ]; then
      echo "$key: no service in $PROD_COMPOSE uses it; refusing to guess" >&2
      rm -f .env.rollback .rollback-expected
      exit 1
    fi
    local key_changed=0
    while read -r svc tmpl; do
      cid="$(docker compose $CF ps -a -q "$svc" 2>/dev/null </dev/null | head -n1 || true)"
      if [ -z "$cid" ]; then
        echo "$svc: no container on the box; nothing to roll back"
        continue
      fi
      ref="$(resolve_ref "$tmpl" "$key" "$prev")"
      if ! docker pull -q "$ref" >/dev/null </dev/null; then
        echo "$svc: could not pull the previous image $ref" >&2
        rm -f .env.rollback .rollback-expected
        exit 1
      fi
      prev_id="$(docker image inspect -f '{{.Id}}' "$ref" </dev/null)"
      cur_id="$(docker inspect -f '{{.Image}}' "$cid" </dev/null)"
      if [ "$prev_id" = "$cur_id" ]; then
        echo "$svc: already runs $ref ($prev_id); unchanged"
        continue
      fi
      echo "$svc: $cur_id -> $ref ($prev_id)"
      services="$services $svc"
      printf '%s %s\n' "$svc" "$prev_id" >> .rollback-expected
      key_changed=1
    done <<EOF
$pairs
EOF
    if [ "$key_changed" = 1 ]; then
      set_key .env.rollback "$key" "$prev"
      restored="$restored $key=$prev"
    fi
  done

  if [ -z "$services" ]; then
    rm -f .env.rollback .rollback-expected
    if [ "$any_previous" = 0 ]; then
      echo "rollback-outcome=no-previous"
    else
      echo "rollback-outcome=nothing-changed"
    fi
    echo "rollback-restored="
    return 0
  fi

  cp .env .env.before-rollback
  mv -f .env.rollback .env
  echo "restored in .env:$restored (the failed release's .env is kept as .env.before-rollback)"
  docker compose $CF pull $services </dev/null
  # The runner is put back only if the previous image passes the same sandbox canary the deploy ran
  # (scripts/ci/deploy-console-remote.sh): the box's compose file stays at this deploy's commit, and
  # an older runner image may not be able to run jobs under it. If it does not pass, the runner that
  # is running now — which passed its own canary — keeps serving jobs, and the rest rolls back.
  if printf '%s\n' $services | grep -qx runner; then
    if docker compose $CF run --rm --no-deps -T runner sandbox-canary </dev/null; then
      echo "runner: the previous image passed the sandbox canary"
    else
      echo "::warning::runner: the previous image failed the sandbox canary under this compose file; the running runner is kept" >&2
      services="$(printf '%s\n' $services | grep -vx runner | tr '\n' ' ')"
      grep -v '^runner ' .rollback-expected > .rollback-expected.tmp || true
      mv -f .rollback-expected.tmp .rollback-expected
    fi
  fi
  docker compose $CF up -d --no-deps $services </dev/null

  local bad=0 want
  while read -r svc want; do
    cid="$(docker compose $CF ps -a -q "$svc" 2>/dev/null </dev/null | head -n1 || true)"
    cur_id=""
    [ -z "$cid" ] || cur_id="$(docker inspect -f '{{.Image}}' "$cid" </dev/null)"
    if [ "$cur_id" = "$want" ]; then
      echo "✓ $svc runs $want"
    else
      echo "$svc runs '${cur_id:-nothing}', not the previous image $want" >&2
      bad=1
    fi
  done < .rollback-expected
  rm -f .rollback-expected
  [ "$bad" = 0 ] || exit 1
  echo "rollback-outcome=rolled-back"
  echo "rollback-restored=${restored# }"
}

# Write one step output, when there is a GITHUB_OUTPUT to write it to.
# $1 name, $2 value
output() {
  [ -z "${GITHUB_OUTPUT:-}" ] || printf '%s=%s\n' "$1" "$2" >> "$GITHUB_OUTPUT"
}

# ON THE RUNNER. Validate the recorded tags, read the host and key from the vault, ship this file to
# the box over ssh stdin, and turn its last lines into step outputs.
runner_main() {
  : "${ASM_SECRET_ID?ASM_SECRET_ID is not set — run this from the rollback job of deploy-console.yml}"
  : "${ASM_REGION?ASM_REGION is not set — run this from the rollback job of deploy-console.yml}"
  : "${IMAGE_TAG?IMAGE_TAG is not set — run this from the rollback job of deploy-console.yml}"
  local p_img="${PREVIOUS_IMAGE_TAG:-}" p_mkt="${PREVIOUS_MARKETING_IMAGE_TAG:-}" p_blog="${PREVIOUS_BLOG_IMAGE_TAG:-}"
  # Only a sha crosses into the ssh command line; anything else is dropped as "not recorded".
  [[ "$p_mkt" =~ $SHA_RE ]] || p_mkt=""
  [[ "$p_blog" =~ $SHA_RE ]] || p_blog=""
  if ! [[ "$p_img" =~ $SHA_RE ]]; then
    echo "::warning::No previous image tag was recorded before this deploy (first deploy, or the read-back failed), so there is nothing known-good to roll back to. Production stays on $IMAGE_TAG."
    output outcome no-previous
    output restored ""
    return 0
  fi
  echo "Rolling back from $IMAGE_TAG to the tags recorded before the swap: console $p_img, marketing ${p_mkt:-unrecorded}, blog ${p_blog:-unrecorded}"

  local json host
  json="$(aws secretsmanager get-secret-value --secret-id "$ASM_SECRET_ID" --region "$ASM_REGION" --query SecretString --output text)"
  # The same ssh route as the deploy (scripts/ci/deploy-ssh-route.sh): the tunnel, the only one.
  # shellcheck source=scripts/ci/deploy-ssh-route.sh
  source "$(dirname "${BASH_SOURCE[0]}")/deploy-ssh-route.sh"
  deploy_ssh_route "$json" || { echo "::error::no ssh route to the box from $ASM_SECRET_ID."; output outcome failed; exit 1; }
  host="$DEPLOY_SSH_TARGET"
  mkdir -p ~/.ssh && chmod 700 ~/.ssh
  umask 077
  printf '%s' "$json" | jq -r '.DEPLOY_SSH_PRIVATE_KEY // ""' > ~/.ssh/deploy_key
  chmod 600 ~/.ssh/deploy_key
  unset json
  SSHOPTS="-i $HOME/.ssh/deploy_key -o StrictHostKeyChecking=accept-new"
  HOST="$host"

  # The same registry login as the deploy, and the same logout on exit.
  if [ -n "${GHCR_PULL_TOKEN:-}" ]; then
    printf '%s' "$GHCR_PULL_TOKEN" | ssh $SSHOPTS "root@${HOST}" 'docker login ghcr.io -u github-actions --password-stdin >/dev/null'
    trap 'ssh $SSHOPTS "root@${HOST}" "docker logout ghcr.io >/dev/null 2>&1" || true' EXIT
  fi

  local log rc=0 outcome restored
  log="$(mktemp)"
  ssh $SSHOPTS "root@${HOST}" \
    "PREV_IMAGE_TAG='${p_img}' PREV_MARKETING_IMAGE_TAG='${p_mkt}' PREV_BLOG_IMAGE_TAG='${p_blog}' bash -s -- --remote" \
    < "${BASH_SOURCE[0]}" 2>&1 | tee "$log" || rc=$?
  outcome="$(sed -n 's/^rollback-outcome=//p' "$log" | tail -n1)"
  restored="$(sed -n 's/^rollback-restored=//p' "$log" | tail -n1)"
  rm -f "$log"
  if [ "$rc" != 0 ] || [ -z "$outcome" ]; then
    echo "::error::The rollback did not complete (exit $rc). Production may be on $IMAGE_TAG, on the previous image, or between the two; read the log above."
    output outcome failed
    output restored "$restored"
    exit 1
  fi
  case "$outcome" in
    rolled-back) echo "Rolled back: $restored. The post-rollback smoke decides whether production serves again." ;;
    nothing-changed) echo "::warning::Nothing to roll back: every running service already runs the previous image (a redeploy of one tag, or a retag-only run). Production stays as it is." ;;
    no-previous) echo "::warning::No previous tag applied to any running service; nothing was rolled back." ;;
  esac
  output outcome "$outcome"
  output restored "$restored"
}

# Hermetic self-test: the remote half against a temp dir and a stub `docker`, the runner half's
# no-previous path, and the key → service map against the real prod compose file.
# shellcheck disable=SC2319 # `[ … ]; ok "…" $?` reads the test's status on purpose
self_test() {
  # No errexit here: each check's status is read by `ok`. The halves under test run as their own
  # `bash` processes, so THEIR errexit is real (a function called from a condition would lose it).
  set +e
  local here root failed=0 t
  here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  root="$(cd "$here/../.." && pwd)"
  t="$(mktemp -d)"
  ok() {
    if [ "$2" = 0 ]; then echo "  ok   $1"; else echo "  FAIL $1${3:+
       $3}"; failed=$((failed + 1)); fi
  }

  # The map, read from the real file.
  local m
  m="$(services_for ALETHIA_IMAGE_TAG "$root/$PROD_COMPOSE" | awk '{print $1}' | tr '\n' ' ')"
  [ "$m" = "app docs runner " ]; ok "ALETHIA_IMAGE_TAG rolls back app, docs and runner, never migrate" $? "got: $m"
  m="$(services_for ALETHIA_MARKETING_IMAGE_TAG "$root/$PROD_COMPOSE" | awk '{print $1}' | tr '\n' ' ')"
  [ "$m" = "marketing " ]; ok "ALETHIA_MARKETING_IMAGE_TAG rolls back marketing" $? "got: $m"
  m="$(services_for ALETHIA_BLOG_IMAGE_TAG "$root/$PROD_COMPOSE" | awk '{print $1}' | tr '\n' ' ')"
  [ "$m" = "blog " ]; ok "ALETHIA_BLOG_IMAGE_TAG rolls back blog" $? "got: $m"
  m="$(services_for ALETHIA_ADMIN_IMAGE_TAG "$root/$PROD_COMPOSE" | awk '{print $1}')"
  [ "$m" = "admin" ]; ok "the reader sees admin's key too (it is simply not one this script restores)" $? "got: $m"
  m="$(resolve_ref 'ghcr.io/alethialabs-io/console:${ALETHIA_IMAGE_TAG:-latest}' ALETHIA_IMAGE_TAG aaaaaaa)"
  [ "$m" = "ghcr.io/alethialabs-io/console:aaaaaaa" ]; ok "a template resolves to the previous tag" $? "got: $m"

  # The stub docker. State lives in $STUB: registry/<ref> holds an image id, running/<svc> the id a
  # container runs (the container id IS the service name), calls the log of pull/up.
  mkdir -p "$t/bin"
  cat > "$t/bin/docker" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail
esc() { printf '%s' "$1" | tr '/:' '__'; }
if [ "$1" = compose ]; then
  shift
  while [ "$#" -gt 0 ] && [ "$1" = -f ]; do shift 2; done
  sub="$1"; shift
  case "$sub" in
    ps) shift 2; [ -f "$STUB/running/$1" ] && echo "$1"; exit 0 ;;
    pull) echo "compose pull $*" >> "$STUB/calls"; exit 0 ;;
    run) echo "compose run $*" >> "$STUB/calls"; exit "${STUB_CANARY_RC:-0}" ;;
    up)
      echo "compose up $*" >> "$STUB/calls"
      [ -z "${STUB_UP_NOOP:-}" ] || exit 0
      for svc in "$@"; do
        case "$svc" in -*) continue ;; esac
        tmpl="$(grep -A3 "^  $svc:" deploy/prod/docker-compose.prod.yml | sed -n 's/^    image: *"\(.*\)"/\1/p')"
        key="$(printf '%s' "$tmpl" | sed 's/.*\${\([A-Z_]*\).*/\1/')"
        tag="$(sed -n "s/^$key=//p" .env)"
        ref="$(printf '%s' "$tmpl" | sed "s/\${$key[^}]*}/$tag/")"
        cp "$STUB/registry/$(esc "$ref")" "$STUB/running/$svc"
      done
      exit 0 ;;
  esac
  exit 2
fi
case "$1" in
  pull) [ -f "$STUB/registry/$(esc "$3")" ] || exit 1; echo "pull $3" >> "$STUB/calls" ;;
  image) cat "$STUB/registry/$(esc "$5")" ;;
  inspect) cat "$STUB/running/$4" ;;
  *) exit 2 ;;
esac
STUB
  chmod +x "$t/bin/docker"

  local N=0
  # One fixture box: $1 console tag live, $2 marketing tag live, then registry lines "ref id".
  fixture() {
    N=$((N + 1))
    BOX="$t/box$N"; STUB="$t/stub$N"
    mkdir -p "$BOX/deploy/prod" "$STUB/registry" "$STUB/running"
    cp "$root/$PROD_COMPOSE" "$BOX/$PROD_COMPOSE"
    printf 'SECRET=keep-me\nALETHIA_IMAGE_TAG=%s\nALETHIA_MARKETING_IMAGE_TAG=%s\nALETHIA_BLOG_IMAGE_TAG=%s\n' "$1" "$2" "$2" > "$BOX/.env"
    : > "$STUB/calls"
  }
  img() { printf '%s' "$2" > "$STUB/registry/$(printf '%s' "ghcr.io/alethialabs-io/$1" | tr '/:' '__')"; }
  run_svc() { printf '%s' "$2" > "$STUB/running/$1"; }
  remote() {
    STUB="$STUB" PATH="$t/bin:$PATH" ROLLBACK_DIR="$BOX" bash "$here/deploy-console-rollback.sh" --remote > "$t/out" 2>&1
  }
  local OLD=aaaaaaa NEW=bbbbbbb rc

  # 1. A rebuilt console: app/docs/runner differ, marketing and blog live on web's own tag.
  fixture "$NEW" 1111111
  for s in console docs runner; do img "$s:$OLD" "old-$s"; img "$s:$NEW" "new-$s"; done
  run_svc app new-console; run_svc docs new-docs; run_svc runner new-runner; run_svc marketing mkt; run_svc blog blg
  PREV_IMAGE_TAG=$OLD PREV_MARKETING_IMAGE_TAG=1111111 PREV_BLOG_IMAGE_TAG=1111111 remote && rc=0 || rc=$?
  [ "$rc" = 0 ] && grep -q '^rollback-outcome=rolled-back$' "$t/out"; ok "a rebuilt console rolls back" $? "$(cat "$t/out")"
  grep -q "^ALETHIA_IMAGE_TAG=$OLD\$" "$BOX/.env" && grep -q '^SECRET=keep-me$' "$BOX/.env" && grep -q '^ALETHIA_MARKETING_IMAGE_TAG=1111111$' "$BOX/.env"
  ok "...the console tag is restored, every other line kept" $? "$(cat "$BOX/.env")"
  grep -q "^compose up -d --no-deps app docs runner\$" "$STUB/calls" && grep -q "^compose pull app docs runner\$" "$STUB/calls"
  ok "...pull and up -d --no-deps name exactly app, docs and runner" $? "$(cat "$STUB/calls")"
  [ "$(cat "$STUB/running/app")" = old-console ]; ok "...and app runs the previous image" $?
  grep -q "^ALETHIA_IMAGE_TAG=$NEW\$" "$BOX/.env.before-rollback"; ok "...the failed release's .env is kept beside it" $?
  grep -q "^rollback-restored=ALETHIA_IMAGE_TAG=$OLD\$" "$t/out"; ok "...and it reports what it restored" $? "$(cat "$t/out")"

  # 1b. The previous runner image fails the sandbox canary: app and docs roll back, the running runner stays.
  fixture "$NEW" 1111111
  for s in console docs runner; do img "$s:$OLD" "old-$s"; img "$s:$NEW" "new-$s"; done
  run_svc app new-console; run_svc docs new-docs; run_svc runner new-runner; run_svc marketing mkt; run_svc blog blg
  STUB_CANARY_RC=1 PREV_IMAGE_TAG=$OLD PREV_MARKETING_IMAGE_TAG=1111111 PREV_BLOG_IMAGE_TAG=1111111 remote && rc=0 || rc=$?
  [ "$rc" = 0 ] && grep -q '^rollback-outcome=rolled-back$' "$t/out"; ok "a runner that fails the canary does not stop the rollback" $? "$(cat "$t/out")"
  grep -q "^compose run --rm --no-deps -T runner sandbox-canary\$" "$STUB/calls" && grep -q "^compose up -d --no-deps app docs *\$" "$STUB/calls"
  ok "...the canary ran, and up -d names app and docs but not the runner" $? "$(cat "$STUB/calls")"
  [ "$(cat "$STUB/running/runner")" = new-runner ] && [ "$(cat "$STUB/running/app")" = old-console ]
  ok "...the runner keeps the image that passed its canary, app runs the previous one" $?

  # 2. A retag-only run: the new tag names the same bytes as the old one.
  fixture "$NEW" "$NEW"
  for s in console docs runner marketing blog; do img "$s:$OLD" "same-$s"; img "$s:$NEW" "same-$s"; done
  run_svc app same-console; run_svc docs same-docs; run_svc runner same-runner; run_svc marketing same-marketing; run_svc blog same-blog
  cp "$BOX/.env" "$t/env-before"
  PREV_IMAGE_TAG=$OLD PREV_MARKETING_IMAGE_TAG=$OLD PREV_BLOG_IMAGE_TAG=$OLD remote && rc=0 || rc=$?
  [ "$rc" = 0 ] && grep -q '^rollback-outcome=nothing-changed$' "$t/out"; ok "a retag-only run with identical images has nothing to roll back" $? "$(cat "$t/out")"
  cmp -s "$BOX/.env" "$t/env-before" && ! grep -q '^compose' "$STUB/calls"; ok "...and touches neither .env nor a container" $? "$(cat "$STUB/calls")"

  # 3. A redeploy of the tag that is live: never "roll back" to it.
  fixture "$NEW" "$NEW"
  run_svc app x
  PREV_IMAGE_TAG=$NEW PREV_MARKETING_IMAGE_TAG=$NEW PREV_BLOG_IMAGE_TAG=$NEW remote && rc=0 || rc=$?
  [ "$rc" = 0 ] && grep -q '^rollback-outcome=nothing-changed$' "$t/out" && [ ! -s "$STUB/calls" ]
  ok "the previous tag equal to the live one is never rolled back to, nor even pulled" $? "$(cat "$t/out")"

  # 4. Partial: only the runner was rebuilt; app and docs are byte-identical.
  fixture "$NEW" "$NEW"
  img "console:$OLD" c; img "console:$NEW" c; img "docs:$OLD" d; img "docs:$NEW" d; img "runner:$OLD" r-old; img "runner:$NEW" r-new
  run_svc app c; run_svc docs d; run_svc runner r-new
  PREV_IMAGE_TAG=$OLD PREV_MARKETING_IMAGE_TAG="" PREV_BLOG_IMAGE_TAG="" remote && rc=0 || rc=$?
  [ "$rc" = 0 ] && grep -q "^compose up -d --no-deps runner\$" "$STUB/calls"; ok "only the service whose image differs is recreated" $? "$(cat "$STUB/calls")"
  grep -q "^ALETHIA_MARKETING_IMAGE_TAG=$NEW\$" "$BOX/.env"; ok "...and an unrecorded marketing tag is left alone" $?

  # 5. A service that is not on the box is not started by a rollback.
  fixture "$NEW" "$NEW"
  for s in console docs runner; do img "$s:$OLD" "o-$s"; img "$s:$NEW" "n-$s"; done
  run_svc app n-console
  PREV_IMAGE_TAG=$OLD remote && rc=0 || rc=$?
  [ "$rc" = 0 ] && grep -q "^compose up -d --no-deps app\$" "$STUB/calls"; ok "a service with no container is not started" $? "$(cat "$STUB/calls")"

  # 6. The previous image cannot be pulled: refuse before touching .env.
  fixture "$NEW" "$NEW"
  img "console:$NEW" n; run_svc app n
  cp "$BOX/.env" "$t/env-before"
  PREV_IMAGE_TAG=$OLD remote && rc=0 || rc=$?
  [ "$rc" != 0 ] && cmp -s "$BOX/.env" "$t/env-before" && [ ! -f "$BOX/.env.rollback" ]; ok "an unpullable previous image fails with .env untouched" $? "$(cat "$t/out")"

  # 7. compose up "succeeds" but the container still runs the new image: that is a failure.
  fixture "$NEW" "$NEW"
  img "console:$OLD" o; img "console:$NEW" n; run_svc app n
  STUB_UP_NOOP=1 PREV_IMAGE_TAG=$OLD remote && rc=0 || rc=$?
  [ "$rc" != 0 ] && ! grep -q '^rollback-outcome=' "$t/out"; ok "a container left on the new image fails the rollback" $? "$(cat "$t/out")"

  # 8. A malformed previous tag is "not recorded", never written into .env.
  fixture "$NEW" "$NEW"
  run_svc app n
  PREV_IMAGE_TAG='latest' remote && rc=0 || rc=$?
  [ "$rc" = 0 ] && grep -q '^rollback-outcome=no-previous$' "$t/out" && grep -q "^ALETHIA_IMAGE_TAG=$NEW\$" "$BOX/.env"
  ok "a previous tag that is not a sha is treated as none" $? "$(cat "$t/out")"

  # 9. The runner side, with no previous tag: no vault read, no ssh, outcome no-previous.
  : > "$t/gho"
  mkdir -p "$t/bin9"
  for c in aws ssh; do printf '#!/bin/sh\necho "%s was called" >&2\nexit 1\n' "$c" > "$t/bin9/$c"; chmod +x "$t/bin9/$c"; done
  PATH="$t/bin9:$PATH" GITHUB_OUTPUT="$t/gho" ASM_SECRET_ID=x ASM_REGION=x IMAGE_TAG=$NEW PREVIOUS_IMAGE_TAG="" \
    bash "$here/deploy-console-rollback.sh" > "$t/out" 2>&1; rc=$?
  [ "$rc" = 0 ] && grep -q '^outcome=no-previous$' "$t/gho" && ! grep -q 'was called' "$t/out"
  ok "no recorded tag: the job says so and never touches the vault or the box" $? "$(cat "$t/out")"

  rm -rf "$t"
  if [ "$failed" != 0 ]; then
    echo "deploy-console-rollback self-test: $failed check(s) failed" >&2
    return 1
  fi
  echo "deploy-console-rollback self-test: all checks passed"
}

case "${1:-}" in
  --remote) remote_main ;;
  --self-test) self_test ;;
  "") runner_main ;;
  *) echo "usage: $0 [--remote|--self-test]" >&2; exit 2 ;;
esac
