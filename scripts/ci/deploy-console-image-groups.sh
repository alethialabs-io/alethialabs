#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# The deploy's two image groups, and the two questions `deploy-console.yml` asks about them:
#
#   --decide   (`changes` job)          is this group REBUILT in this run?
#   --retag    (`retag-unchanged` job)  may this group's `latest` be retagged onto this SHA?
#
# Both answer against the SAME thing: the commit each image's `latest` was actually built from
# (ALETHIA_SOURCE_COMMIT in the image config, set from VERSION in the Dockerfile). Run by nothing
# else.
#
# WHY BOTH LIVE HERE (#8598). The `changes` job used to decide "rebuild?" with a path filter over
# THIS PUSH (`before`..`after`), while the guard below asked "did anything move since `latest` was
# built?". Those agree only while every deploy succeeds. On 2026-12-03 a push that changed runner
# paths failed to deploy, so `runner:latest` stayed at 1428c237a; every later push that did not
# touch runner paths was "unchanged" to the filter and "stale" to the guard, `retag-unchanged`
# failed, `deploy` was skipped, and production stayed on the previous day's build until someone
# dispatched by hand. Now `--decide` asks the guard's own question: a group whose `latest` is stale
# for this SHA is REBUILT, whatever this push touched. The guard in `--retag` is unchanged and still
# refuses a stale `latest` — it is now the second line, reached only if the two disagree.
#
# THE PATHS EACH GROUP IS BUILT FROM. These MIRROR the `changes` job's paths-filter globs, and the
# two must move together (#2762): when the guard asked a broader question than the filter, a
# console-only change made it refuse to retag the RUNNER images.
#
# THE ENV CONTRACT (job env; nothing interpolated into this file):
#   SHA            this run's commit
#   IMAGE_PREFIX   e.g. ghcr.io/alethialabs-io
#   GITHUB_OUTPUT  receives the outputs named below
#   --decide:  APPS_FILTER, RUNNER_FILTER  the path filter's verdict for this push (`true`/`false`)
#              → outputs `apps` and `runner` (`true`/`false`, never empty)
#   --retag:   APPS_CHANGED, RUNNER_CHANGED  `changes`'s decided outputs
#              → output `console_equivalence` (see deploy-console.yml's retag-unchanged `outputs:`)
#
#   bash scripts/ci/deploy-console-image-groups.sh --decide
#   bash scripts/ci/deploy-console-image-groups.sh --retag
#   bash scripts/ci/deploy-console-image-groups.sh --self-test   # hermetic: a stub `docker`, a temp repo
#   bash scripts/ci/deploy-console-image-groups.sh --paths <image>  # the pathspecs <image> is built from
#
# `--paths` is read by scripts/ci/release-platform.sh, which tags a platform release from the images
# this workflow pushed. It asks the same question as --retag ("did anything this image is built from
# change since that commit?"), so it must read the same lists, not a copy of them.

set -euo pipefail

APPS_PATHS="apps/console apps/docs packages/ ee/ pnpm-lock.yaml docker-compose.yml deploy/prod/"
RUNNER_PATHS="apps/runner packages/core infra/templates"
APPS_IMAGES="console console-migrate docs"
RUNNER_IMAGES="runner runner-aws runner-gcp runner-azure runner-alibaba runner-hetzner"

# Print the commit `<img>:latest` was built from, or nothing when the image carries no label.
# $1 image name
built_commit() {
  docker buildx imagetools inspect "${IMAGE_PREFIX}/$1:latest" --format '{{json .Image}}' 2>/dev/null \
    | jq -r '.. | .Env? // empty | .[]? | select(startswith("ALETHIA_SOURCE_COMMIT=")) | sub("^ALETHIA_SOURCE_COMMIT=";"")' \
    | head -n1 || true
}

# Is `<img>:latest` provably stale for $SHA? Prints one of:
#   fresh:<built>     the group's paths did not change between <built> and $SHA
#   stale:<built>     they did
#   unknown:<reason>  no usable label, or a commit not in this repository's history
# $1 image, $2 space-separated pathspecs
freshness() {
  local img="$1" paths="$2" built
  built="$(built_commit "$img")"
  if [ -z "$built" ] || [ "$built" = dev ]; then echo "unknown:no-source-commit"; return 0; fi
  if ! git cat-file -e "${built}^{commit}" 2>/dev/null; then echo "unknown:unknown-commit:${built}"; return 0; fi
  # Unquoted on purpose — $paths is a space-separated pathspec list, and quoting it would hand
  # `git diff` one pathspec containing spaces, which matches nothing. A pathspec that matches
  # nothing makes `--quiet` always succeed, so the guard would pass on everything: the exact
  # silent-green shape it exists to prevent.
  # shellcheck disable=SC2086
  if git diff --quiet "${built}" "${SHA}" -- $paths; then echo "fresh:${built}"; else echo "stale:${built}"; fi
}

# --decide: the path filter's `true` stands; a `false` becomes `true` when any image in the group
# has a provably stale `latest`. An image whose freshness is UNKNOWN does not force a rebuild —
# that keeps today's behaviour for it (retag with a `::warning::`, see --retag) rather than turning
# a registry hiccup into a full rebuild on every push.
# $1 group name, $2 filter verdict, $3 images, $4 paths
decide_group() {
  local group="$1" filter="$2" images="$3" paths="$4" img verdict
  if [ "$filter" = true ]; then echo "$group: this push changed its paths — rebuild." >&2; echo true; return 0; fi
  for img in $images; do
    verdict="$(freshness "$img" "$paths")"
    case "$verdict" in
      stale:*)
        echo "::notice::$group: $img:latest was built from ${verdict#stale:}, and this group's paths changed between that commit and ${SHA} — rebuilding the group instead of retagging a stale image (#8598)." >&2
        echo true
        return 0
        ;;
    esac
  done
  echo "$group: unchanged since every image's latest was built — retag." >&2
  echo false
}

decide() {
  : "${SHA:?}" "${IMAGE_PREFIX:?}" "${GITHUB_OUTPUT:?}" "${APPS_FILTER:?}" "${RUNNER_FILTER:?}"
  local apps runner
  apps="$(decide_group apps "$APPS_FILTER" "$APPS_IMAGES" "$APPS_PATHS")"
  runner="$(decide_group runner "$RUNNER_FILTER" "$RUNNER_IMAGES" "$RUNNER_PATHS")"
  { echo "apps=${apps}"; echo "runner=${runner}"; } >> "$GITHUB_OUTPUT"
}

# --retag: the staleness guard. Retagging is only honest when `latest` really was built from code
# equivalent to this commit for the paths this group covers. It is NOT a fallback for a group whose
# build failed — and on 2026-08-13 it silently became one: `apps/**` was unchanged in that push, so
# this job faithfully retagged a `console:latest` that was 14 days and 13 failed builds old onto the
# new SHA, `deploy` shipped it, and the run reported success. Production ran 2026-07-30 code for 26
# days while `:${sha}` on the box named a commit it did not contain. So a stale `latest` is REFUSED,
# never retagged — even now that --decide should have routed that group to a rebuild.
CONSOLE_EQUIVALENCE=not-retagged

# $1 image, $2 paths. Returns 1 when the image is stale.
stale_check() {
  local img="$1" paths="$2" verdict built
  verdict="$(freshness "$img" "$paths")"
  case "$verdict" in
    unknown:no-source-commit)
      echo "::warning::$img:latest carries no usable ALETHIA_SOURCE_COMMIT — cannot prove it is current; retagging anyway."
      [ "$img" != console ] || CONSOLE_EQUIVALENCE="skipped:no-source-commit"
      return 0
      ;;
    unknown:unknown-commit:*)
      echo "::warning::$img:latest names commit ${verdict#unknown:unknown-commit:}, which is not in this repository's history; retagging anyway."
      [ "$img" != console ] || CONSOLE_EQUIVALENCE="skipped:unknown-commit"
      return 0
      ;;
    stale:*)
      built="${verdict#stale:}"
      echo "::error::REFUSING to retag ${img}: its latest was built from ${built}, and paths this image is built from have changed between that commit and ${SHA}:"
      # `|| true` because `pipefail` + `set -e` would otherwise let head(1) closing the pipe early
      # abort the whole step on SIGPIPE, losing the return 1 below and every image after this one.
      # Naming the files is a courtesy; it must not decide the verdict.
      # shellcheck disable=SC2086
      git diff --name-only "${built}" "${SHA}" -- $paths 2>/dev/null | head -20 | sed 's/^/::error::  /' || true
      echo "::error::latest is stale for this group. Retagging it would ship old code under a new SHA — rebuild instead."
      echo "::error::The changes job (--decide) should have rebuilt this group; if it did not, the two have drifted apart (#8598, #2762)."
      [ "$img" != console ] || CONSOLE_EQUIVALENCE="refused:${built}"
      return 1
      ;;
    fresh:*)
      [ "$img" != console ] || CONSOLE_EQUIVALENCE="checked:${verdict#fresh:}"
      return 0
      ;;
  esac
  echo "::error::$img: unrecognised freshness verdict '${verdict}' — refusing."
  return 1
}

retag_one() {
  stale_check "$1" "$2" || return 1
  echo "retag $1: latest -> ${SHA}"
  docker buildx imagetools create -t "${IMAGE_PREFIX}/$1:${SHA}" "${IMAGE_PREFIX}/$1:latest"
}

retag() {
  : "${SHA:?}" "${IMAGE_PREFIX:?}" "${GITHUB_OUTPUT:?}" "${APPS_CHANGED:?}" "${RUNNER_CHANGED:?}"
  local rc=0 img
  if [ "${APPS_CHANGED}" != "true" ]; then
    for img in $APPS_IMAGES; do retag_one "$img" "$APPS_PATHS" || rc=1; done
  fi
  if [ "${RUNNER_CHANGED}" != "true" ]; then
    for img in $RUNNER_IMAGES; do retag_one "$img" "$RUNNER_PATHS" || rc=1; done
  fi
  # Report EVERY stale image, not just the first. `set -e` is active, so a refusal inside the loop
  # used to abort the step immediately — run 32942599508 named `runner` and stopped, saying nothing
  # about the five runner images behind it. `|| rc=1` keeps the sweep going and `exit $rc` still
  # fails the job, so one run lists everything that needs rebuilding.
  echo "console_equivalence=${CONSOLE_EQUIVALENCE}" >> "$GITHUB_OUTPUT"
  return $rc
}

# Hermetic self-test: a temp git repo with three commits, a stub `docker` whose `imagetools inspect`
# answers from a label table and whose `imagetools create` is logged. Every case is a distinct
# outcome the workflow reads. Exits non-zero on any miss.
self_test() {
  local tmp failed=0 self
  self="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/$(basename "${BASH_SOURCE[0]}")"
  tmp="$(mktemp -d)"
  trap 'rm -rf "$tmp"' RETURN
  mkdir -p "$tmp/bin" "$tmp/repo"
  cat > "$tmp/bin/docker" <<'STUB'
#!/usr/bin/env bash
# args: buildx imagetools inspect <ref> --format ... | buildx imagetools create -t <dst> <src>
case "$3" in
  inspect)
    name="${4##*/}"; name="${name%%:*}"
    c="$(awk -v n="$name" '$1==n {print $2}' "$STUB_LABELS" 2>/dev/null)"
    [ -n "$c" ] || exit 1
    [ "$c" = none ] && { echo '{"config":{"Env":["PATH=/bin"]}}'; exit 0; }
    printf '{"linux/amd64":{"config":{"Env":["PATH=/bin","ALETHIA_SOURCE_COMMIT=%s"]}}}\n' "$c"
    ;;
  create) echo "$5" >> "$STUB_CREATED" ;;
  *) exit 2 ;;
esac
STUB
  chmod +x "$tmp/bin/docker"

  local g=(git -C "$tmp/repo" -c user.name=t -c user.email=t@t -c commit.gpgsign=false)
  "${g[@]}" init -q
  mkdir -p "$tmp/repo/apps/runner" "$tmp/repo/apps/console"
  echo 1 > "$tmp/repo/apps/runner/main.go"; echo 1 > "$tmp/repo/apps/console/page.tsx"
  "${g[@]}" add -A; "${g[@]}" commit -qm base
  local base; base="$("${g[@]}" rev-parse HEAD)"
  echo 2 > "$tmp/repo/apps/runner/main.go"; "${g[@]}" commit -qam "runner change (its deploy failed)"
  local runnerchg; runnerchg="$("${g[@]}" rev-parse HEAD)"
  echo 2 > "$tmp/repo/apps/console/page.tsx"; "${g[@]}" commit -qam "console-only push"
  local head; head="$("${g[@]}" rev-parse HEAD)"

  ok() { if [ "$2" = "$3" ]; then echo "  ok   $1"; else echo "  FAIL $1: expected '$3', got '$2'"; failed=$((failed + 1)); fi; }

  # $1 label table ("<image> <commit|none>" lines), $2 mode, rest: env assignments. Sets $rc; never
  # fails itself, so `set -e` cannot end the self-test on the refusal it is asserting.
  run() {
    local labels="$1" mode="$2"; shift 2
    printf '%s\n' "$labels" > "$tmp/labels"; : > "$tmp/out"; : > "$tmp/created"
    rc=0
    (cd "$tmp/repo" && env PATH="$tmp/bin:$PATH" STUB_LABELS="$tmp/labels" STUB_CREATED="$tmp/created" \
      SHA="$head" IMAGE_PREFIX=ghcr.io/x GITHUB_OUTPUT="$tmp/out" "$@" bash "$self" "$mode") >/dev/null 2>&1 || rc=$?
  }
  all() { local c="$1" i; for i in $APPS_IMAGES $RUNNER_IMAGES; do echo "$i $c"; done; }
  out() { sed -n "s/^$1=//p" "$tmp/out"; }

  echo "deploy-console-image-groups self-test"

  # 1. THE #8598 CASE. runner:latest is stuck at `base` after a failed runner deploy; this push only
  #    touched the console. The filter says runner unchanged; --decide must rebuild it anyway.
  local labels rc=0; labels="$(all "$head" | grep -v '^runner'; all "$base" | grep '^runner')"
  run "$labels" --decide APPS_FILTER=true RUNNER_FILTER=false
  ok "#8598: stale runner latest + runner-untouched push → decide exits 0" "$rc" 0
  ok "#8598: ...and the runner group is REBUILT" "$(out runner)" true
  ok "#8598: ...and the filter's apps=true stands" "$(out apps)" true

  # 2. The guard, unchanged: the same stale runner latest, retag asked anyway → REFUSED, nothing created.
  run "$labels" --retag APPS_CHANGED=true RUNNER_CHANGED=false
  ok "guard: a stale runner latest is REFUSED (exit 1)" "$rc" 1
  ok "guard: ...and no stale image was retagged" "$(wc -l < "$tmp/created" | tr -d ' ')" 0

  # 3. Everything current: no rebuild, retag succeeds for every image, console equivalence checked.
  #    `runnerchg` is fresh for the runner group at HEAD (only console moved after it).
  labels="$(all "$runnerchg")"
  run "$labels" --decide APPS_FILTER=false RUNNER_FILTER=false
  ok "fresh: decide exits 0" "$rc" 0
  ok "fresh: runner group retagged, not rebuilt" "$(out runner)" false
  ok "fresh: apps group stale since runnerchg (console moved) → rebuilt" "$(out apps)" true
  run "$labels" --retag APPS_CHANGED=true RUNNER_CHANGED=false
  ok "fresh: retag of the runner group succeeds" "$rc" 0
  ok "fresh: ...all six runner images retagged" "$(wc -l < "$tmp/created" | tr -d ' ')" 6
  ok "fresh: console not retagged → not-retagged" "$(out console_equivalence)" not-retagged

  # 4. Console retag with equivalence checked, and a stale console refused with its built commit.
  labels="$(all "$head")"
  run "$labels" --retag APPS_CHANGED=false RUNNER_CHANGED=true
  ok "console fresh: retag succeeds" "$rc" 0
  ok "console fresh: equivalence checked:<built>" "$(out console_equivalence)" "checked:$head"
  labels="$(all "$head" | grep -v '^console '; echo "console $base")"
  run "$labels" --retag APPS_CHANGED=false RUNNER_CHANGED=true
  ok "console stale: retag REFUSED" "$rc" 1
  ok "console stale: equivalence refused:<built>" "$(out console_equivalence)" "refused:$base"
  ok "console stale: the other two apps images still retagged (sweep continues)" "$(wc -l < "$tmp/created" | tr -d ' ')" 2

  # 5. No usable label: decide does NOT force a rebuild; retag warns and retags (today's behaviour).
  labels="$(all none)"
  run "$labels" --decide APPS_FILTER=false RUNNER_FILTER=false
  ok "no label: decide exits 0" "$rc" 0
  ok "no label: apps not forced to rebuild" "$(out apps)" false
  ok "no label: runner not forced to rebuild" "$(out runner)" false
  run "$labels" --retag APPS_CHANGED=false RUNNER_CHANGED=false
  ok "no label: retag proceeds" "$rc" 0
  ok "no label: console equivalence skipped:no-source-commit" "$(out console_equivalence)" skipped:no-source-commit

  # 6. A built commit outside this history: not forced, retag warns.
  labels="$(all 0123456789abcdef0123456789abcdef01234567)"
  run "$labels" --decide APPS_FILTER=false RUNNER_FILTER=false
  ok "unknown commit: runner not forced to rebuild" "$(out runner)" false
  run "$labels" --retag APPS_CHANGED=false RUNNER_CHANGED=true
  ok "unknown commit: console equivalence skipped:unknown-commit" "$(out console_equivalence)" skipped:unknown-commit

  # 7. Outputs are never empty, and a missing input is a refusal, not a silent `false`.
  run "$(all "$head")" --decide RUNNER_FILTER=false
  ok "missing APPS_FILTER: decide refuses" "$([ "$rc" -ne 0 ] && echo refused || echo ran)" refused

  if [ "$failed" -ne 0 ]; then
    echo "deploy-console-image-groups self-test: $failed check(s) failed" >&2
    return 1
  fi
  echo "deploy-console-image-groups self-test: all checks passed"
}

# --paths <image>: print the pathspecs of the group <image> belongs to. Unknown image → exit 2.
paths_of() {
  local img="$1" i
  for i in $APPS_IMAGES; do [ "$i" = "$img" ] && { echo "$APPS_PATHS"; return 0; }; done
  for i in $RUNNER_IMAGES; do [ "$i" = "$img" ] && { echo "$RUNNER_PATHS"; return 0; }; done
  echo "deploy-console-image-groups: $img is in no image group" >&2
  return 2
}

case "${1:-}" in
  --decide) decide ;;
  --retag) retag ;;
  --paths) paths_of "${2:?usage: $0 --paths <image>}" ;;
  --self-test) self_test ;;
  *) echo "usage: $0 --decide|--retag|--paths <image>|--self-test" >&2; exit 2 ;;
esac
