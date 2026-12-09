#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# release-platform.sh — the platform release's two questions, for .github/workflows/release-platform.yml.
#
#   check-manifest   does deploy/releases.json at the tagged commit name this version for every image?
#   promote          tag console, console-migrate, docs and runner `:<version>` from the images
#                    deploy-console.yml already pushed for an equivalent commit
#   sources          print, without tagging anything, what `promote` would tag: one
#                    `<image>\t<commit>\t<digest>` line per promoted image. The platform release PR's
#                    self-host and chart legs install exactly these digests before the tag exists
#                    (scripts/ci/selfhost-release-versions.sh candidate). Needs SHA and IMAGE_PREFIX, not VERSION.
#   --self-test      hermetic: a stub `docker`, a temp repo. The exit code is the test.
#
# WHY PROMOTE, NOT REBUILD. deploy-console.yml builds every box image on each push to main and tags it
# `:<sha>`. The platform release commit is release-please's merge, which changes only
# .release-please-manifest.json, deploy/CHANGELOG.md and deploy/releases.json — none of them an input of
# any image — so deploy-console does not run for it and no `:<release sha>` exists. Rebuilding at the tag
# would publish a SECOND build of code production already runs, with its own digest, so "the release" and
# "what production ran" would be two artefacts. Promoting reuses the digest production pulled.
#
# WHEN PROMOTING IS HONEST. Walking the release commit's first-parent history (main's own order), an
# image's `:<c>` may become `:<version>` only when nothing that image is built from changed between <c>
# and the release commit. The pathspecs come from scripts/ci/deploy-console-image-groups.sh --paths, the
# same lists deploy-console's retag guard uses, so the two cannot disagree about what "built from"
# means. A walk that reaches a commit where the image's inputs DID change, before finding an image,
# refuses: that code was never built, and tagging an older image with this version would ship old code
# under a new name — the #2521 / #8598 failure in a different coat.
#
# IMMUTABLE TAGS. A `:<version>` that already exists is left alone when it is the same digest (a re-run)
# and refused when it is not. A released version names one artefact forever.
#
# THE ENV CONTRACT (job env; nothing interpolated into this file):
#   VERSION       the release, without the leading v (1.0.0-alpha.4)
#   SHA           the commit the tag v<VERSION> points at
#   IMAGE_PREFIX  e.g. ghcr.io/alethialabs-io     (promote only)
#   GITHUB_STEP_SUMMARY  optional; receives a table   (promote only)
set -euo pipefail

PROMOTED_IMAGES="console console-migrate docs runner"
# Every image deploy/releases.json must name. console-community is built by the release workflow itself.
RELEASE_IMAGES="console console-community console-migrate runner docs"
WALK_DEPTH="${WALK_DEPTH:-50}"
SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
GROUPS_SCRIPT="${GROUPS_SCRIPT:-$SELF_DIR/deploy-console-image-groups.sh}"

# digest_of <ref> — the manifest digest of <ref>, or nothing when it does not exist.
digest_of() {
  docker buildx imagetools inspect "$1" --format '{{json .Manifest}}' 2>/dev/null | jq -r '.digest // empty' 2>/dev/null || true
}

# check-manifest: deploy/releases.json at $SHA says $VERSION for the release and for each image.
check_manifest() {
  : "${VERSION:?}" "${SHA:?}"
  local json bad="" img v
  json="$(git show "${SHA}:deploy/releases.json" 2>/dev/null)" || {
    echo "::error::deploy/releases.json does not exist at ${SHA}. release-please writes it on every platform release (release-please-config.json, package \`deploy\`)."
    return 1
  }
  v="$(jq -r '.version // empty' <<<"$json")"
  [ "$v" = "$VERSION" ] || bad="$bad version=${v:-missing}"
  for img in $RELEASE_IMAGES; do
    v="$(jq -r --arg i "$img" '.images[$i] // empty' <<<"$json")"
    [ "$v" = "$VERSION" ] || bad="$bad ${img}=${v:-missing}"
  done
  if [ -n "$bad" ]; then
    echo "::error::deploy/releases.json at ${SHA} does not match release ${VERSION}:${bad}"
    return 1
  fi
  echo "deploy/releases.json at ${SHA:0:12} names ${VERSION} for the release and for: ${RELEASE_IMAGES}"
}

# source_commit <image> — print the newest first-parent ancestor of $SHA (itself included) that has an
# `<image>:<commit>` in the registry while none of the image's inputs changed since. Returns 1 (with
# the reason on stdout as ::error:: lines) when there is none.
source_commit() {
  local img="$1" paths c prev="" n=0
  paths="$(bash "$GROUPS_SCRIPT" --paths "$img")" || { echo "::error::$img: no image group names it"; return 1; }
  for c in $(git rev-list --first-parent --max-count="$WALK_DEPTH" "$SHA"); do
    n=$((n + 1))
    # Unquoted on purpose: $paths is a space-separated pathspec list (see deploy-console-image-groups.sh).
    # shellcheck disable=SC2086
    if ! git diff --quiet "$c" "$SHA" -- $paths; then
      # $prev is the oldest walked commit whose inputs equal $SHA's: the one that needed an image.
      echo "::error::$img: no image was pushed for any commit since its inputs last changed. ${prev:0:12} is the commit that needs one (its inputs changed in ${c:0:12}..${prev:0:12}):" >&2
      # shellcheck disable=SC2086
      git diff --name-only "$c" "$SHA" -- $paths 2>/dev/null | head -10 | sed 's/^/::error::  /' >&2 || true
      echo "::error::$img: deploy-console.yml must build ${prev:0:12} on main first (wait for its run, re-run it, or dispatch it), then re-run this release." >&2
      return 1
    fi
    prev="$c"
    if [ -n "$(digest_of "${IMAGE_PREFIX}/${img}:${c}")" ]; then
      echo "$c"
      return 0
    fi
  done
  echo "::error::$img: none of the newest $WALK_DEPTH first-parent commits of ${SHA:0:12} has an image, and its inputs did not change in that range. Raise WALK_DEPTH only after checking why deploy-console has not tagged them." >&2
  return 1
}

# release_please_files COMPONENT — every file release-please writes on COMPONENT's release PR, read from
# release-please-config.json (the package's changelog and extra-files) plus the root manifest. Only
# the self-test reads it: it is the fixture for "a release PR changes no image input".
release_please_files() {
  local config="${RELEASE_PLEASE_CONFIG:-$SELF_DIR/../../release-please-config.json}"
  jq -r --arg c "$1" '.packages | to_entries[] | select(.value.component == $c) | .key as $k
    | ([.value["changelog-path"] // "CHANGELOG.md"] + [.value["extra-files"][]?.path]) | unique[] | "\($k)/\(.)"' "$config"
  jq -r '.["manifest-file"] // ".release-please-manifest.json"' "$config"
}

# sources: each promoted image's source commit and digest, as promote would choose them. Fails, after
# reporting every image, when any image has no honest source.
sources() {
  : "${SHA:?}" "${IMAGE_PREFIX:?}"
  local img src digest rc=0
  for img in $PROMOTED_IMAGES; do
    if ! src="$(source_commit "$img")"; then rc=1; continue; fi
    digest="$(digest_of "${IMAGE_PREFIX}/${img}:${src}")"
    printf '%s\t%s\t%s\n' "$img" "$src" "$digest"
  done
  return "$rc"
}

# promote: for each image, source → `:<version>`, immutably.
promote() {
  : "${VERSION:?}" "${SHA:?}" "${IMAGE_PREFIX:?}"
  local img src want have rc=0 rows=""
  for img in $PROMOTED_IMAGES; do
    if ! src="$(source_commit "$img")"; then rc=1; rows="$rows| \`$img\` | — | refused |\n"; continue; fi
    want="$(digest_of "${IMAGE_PREFIX}/${img}:${src}")"
    have="$(digest_of "${IMAGE_PREFIX}/${img}:${VERSION}")"
    if [ -n "$have" ] && [ "$have" = "$want" ]; then
      echo "$img:${VERSION} already is ${src:0:12} ($want) — nothing to do."
      rows="$rows| \`$img\` | ${src:0:12} | already tagged \`$want\` |\n"
      continue
    fi
    if [ -n "$have" ]; then
      echo "::error::$img:${VERSION} already exists as $have, not ${src:0:12}'s $want. A released version names one artefact; refusing to move it."
      rc=1
      rows="$rows| \`$img\` | ${src:0:12} | refused: tag exists as \`$have\` |\n"
      continue
    fi
    echo "tag $img: ${src:0:12} -> ${VERSION}"
    docker buildx imagetools create -t "${IMAGE_PREFIX}/${img}:${VERSION}" "${IMAGE_PREFIX}/${img}:${src}"
    rows="$rows| \`$img\` | ${src:0:12} | tagged \`$want\` |\n"
  done
  if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
    {
      echo "### Promoted to \`${VERSION}\`"
      echo
      echo "| image | from commit | result |"
      echo "|---|---|---|"
      printf '%b' "$rows"
    } >>"$GITHUB_STEP_SUMMARY"
  fi
  return "$rc"
}

# Hermetic self-test. A temp repo with a first-parent history, a stub `docker` whose registry is a
# file of "<ref> <digest>" lines, and a stub groups script. Every case is an outcome the workflow reads.
self_test() {
  local tmp failed=0 self
  self="$SELF_DIR/$(basename "${BASH_SOURCE[0]}")"
  tmp="$(mktemp -d)"
  trap 'rm -rf "$tmp"' RETURN
  mkdir -p "$tmp/bin" "$tmp/repo/apps/console" "$tmp/repo/apps/runner" "$tmp/repo/deploy"
  cat >"$tmp/bin/docker" <<'STUB'
#!/usr/bin/env bash
# buildx imagetools inspect <ref> --format ... | buildx imagetools create -t <dst> <src>
case "$3" in
  inspect)
    d="$(awk -v r="$4" '$1==r {print $2}' "$STUB_REGISTRY")"
    [ -n "$d" ] || exit 1
    printf '{"digest":"%s"}\n' "$d"
    ;;
  create)
    d="$(awk -v r="$6" '$1==r {print $2}' "$STUB_REGISTRY")"
    echo "$5 $d" >>"$STUB_REGISTRY"
    ;;
  *) exit 2 ;;
esac
STUB
  cat >"$tmp/groups.sh" <<'STUB'
#!/usr/bin/env bash
case "$2" in
  console | console-migrate | docs) echo "apps/console" ;;
  runner) echo "apps/runner" ;;
  *) exit 2 ;;
esac
STUB
  chmod +x "$tmp/bin/docker" "$tmp/groups.sh"
  local g=(git -C "$tmp/repo" -c user.name=t -c user.email=t@t -c commit.gpgsign=false)
  "${g[@]}" init -q -b main
  echo 1 >"$tmp/repo/apps/console/a"; echo 1 >"$tmp/repo/apps/runner/a"
  "${g[@]}" add -A; "${g[@]}" commit -qm base
  local c1 c2 c3 rel
  c1="$("${g[@]}" rev-parse HEAD)"
  echo 2 >"$tmp/repo/apps/runner/a"; "${g[@]}" commit -qam 'runner change'
  c2="$("${g[@]}" rev-parse HEAD)"
  echo 1 >"$tmp/repo/README"; "${g[@]}" add -A; "${g[@]}" commit -qm 'docs-only change, no deploy run'
  c3="$("${g[@]}" rev-parse HEAD)"
  printf '{"version":"1.0.0-alpha.4","images":{"console":"1.0.0-alpha.4","console-community":"1.0.0-alpha.4","console-migrate":"1.0.0-alpha.4","runner":"1.0.0-alpha.4","docs":"1.0.0-alpha.4"}}\n' >"$tmp/repo/deploy/releases.json"
  "${g[@]}" add -A; "${g[@]}" commit -qm 'chore(main): release 1.0.0-alpha.4'
  rel="$("${g[@]}" rev-parse HEAD)"

  ok() { if [ "$2" = "$3" ]; then echo "  ok   $1"; else echo "  FAIL $1 (got '$2', want '$3')"; failed=$((failed + 1)); fi; }
  # run <registry lines> <mode> [VAR=value ...] — sets rc and the registry file
  run() {
    local reg="$1" mode="$2"; shift 2
    printf '%b' "$reg" >"$tmp/registry"
    rc=0
    (cd "$tmp/repo" && env PATH="$tmp/bin:$PATH" STUB_REGISTRY="$tmp/registry" GROUPS_SCRIPT="$tmp/groups.sh" \
      IMAGE_PREFIX=r VERSION=1.0.0-alpha.4 SHA="$rel" GITHUB_STEP_SUMMARY= "$@" bash "$self" "$mode") >"$tmp/out" 2>&1 || rc=$?
  }
  tagged() { awk -v r="r/$1:1.0.0-alpha.4" '$1==r {print $2}' "$tmp/registry" | tail -1; }

  # 1. apps images built at c1 (unchanged since), runner at c2: each promoted from its own source.
  local reg="r/console:$c1 dC\nr/console-migrate:$c1 dM\nr/docs:$c1 dD\nr/runner:$c2 dR\n"
  run "$reg" promote
  ok "promote: succeeds" "$rc" 0
  ok "promote: console from the newest equivalent commit" "$(tagged console)" dC
  ok "promote: runner from its own build" "$(tagged runner)" dR
  # 2. runner only built BEFORE its inputs changed: refused, the others still tagged.
  run "r/console:$c1 dC\nr/console-migrate:$c1 dM\nr/docs:$c1 dD\nr/runner:$c1 dOld\n" promote
  ok "stale runner: refused" "$rc" 1
  ok "stale runner: never tagged" "$(tagged runner)" ""
  ok "stale runner: console still tagged" "$(tagged console)" dC
  # 3. a re-run over an identical tag is a no-op; a different existing tag is refused.
  run "${reg}r/console:1.0.0-alpha.4 dC\n" promote
  ok "re-run, same digest: succeeds" "$rc" 0
  run "${reg}r/console:1.0.0-alpha.4 dOTHER\n" promote
  ok "existing tag, other digest: refused" "$rc" 1
  ok "existing tag, other digest: not moved" "$(tagged console)" dOTHER
  # 4. the release commit's own image wins over an older equivalent one.
  run "${reg}r/console:$c3 dC3\n" promote
  ok "newest equivalent commit preferred" "$(tagged console)" dC3
  # 4b. sources: what promote would tag, nothing tagged; a stale image refused.
  run "$reg" sources
  ok "sources: succeeds" "$rc" 0
  ok "sources: console from the newest equivalent commit" "$(awk -F'\t' '$1=="console" {print $2" "$3}' "$tmp/out")" "$c1 dC"
  ok "sources: runner from its own build" "$(awk -F'\t' '$1=="runner" {print $2" "$3}' "$tmp/out")" "$c2 dR"
  ok "sources: tags nothing" "$(tagged console)" ""
  run "r/console:$c1 dC\nr/console-migrate:$c1 dM\nr/docs:$c1 dD\nr/runner:$c1 dOld\n" sources
  ok "sources: stale runner refused" "$rc" 1
  ok "sources: stale runner not listed" "$(awk -F'\t' '$1=="runner"' "$tmp/out")" ""
  # 4c. THE RELEASE PR'S MERGE REF (#9187). pull_request CI checks out refs/pull/<n>/merge: a merge
  # commit whose first parent is main's tip and whose second is release-please's commit. The files that
  # commit writes are read from release-please-config.json, never listed here, against the REAL image
  # pathspecs: none is an image input, so every image resolves to main's tip. A merge ref that also
  # carries a real input change is still refused.
  local rp_files merge f
  rp_files="$(release_please_files platform)" || { echo "  FAIL release_please_files: cannot read release-please-config.json"; failed=$((failed + 1)); }
  ok "release-please-config.json names the platform PR's files" "$([ -n "$rp_files" ] && printf '%s\n' "$rp_files" | grep -c '^deploy/releases.json$')" 1
  "${g[@]}" checkout -qb rp-platform "$rel"
  for f in $rp_files; do mkdir -p "$tmp/repo/$(dirname "$f")"; echo "release 1.0.0-alpha.5" >>"$tmp/repo/$f"; done
  "${g[@]}" add -A; "${g[@]}" commit -qm 'chore(main): release 1.0.0-alpha.5'
  "${g[@]}" checkout -q main
  "${g[@]}" merge -q --no-ff --no-edit rp-platform
  merge="$("${g[@]}" rev-parse HEAD)"
  local at_main="r/console:$rel dC\nr/console-migrate:$rel dM\nr/docs:$rel dD\nr/runner:$rel dR\n"
  run "$at_main" sources SHA="$merge" GROUPS_SCRIPT="$SELF_DIR/deploy-console-image-groups.sh"
  ok "merge ref of release-please files only: succeeds" "$rc" 0
  ok "merge ref of release-please files only: every image from main's tip" "$(cut -f2 "$tmp/out" | sort -u | tr '\n' ' ')" "$rel "
  "${g[@]}" checkout -qb rp-dirty rp-platform
  echo 3 >"$tmp/repo/apps/console/a"; "${g[@]}" commit -qam 'an unbuilt console change'
  "${g[@]}" checkout -q main
  "${g[@]}" reset -q --hard "$rel"
  "${g[@]}" merge -q --no-ff --no-edit rp-dirty
  run "$at_main" sources SHA="$("${g[@]}" rev-parse HEAD)" GROUPS_SCRIPT="$SELF_DIR/deploy-console-image-groups.sh"
  ok "merge ref carrying a real console change: refused" "$rc" 1
  ok "merge ref carrying a real console change: runner still resolves" "$(awk -F'\t' '$1=="runner" {print $2}' "$tmp/out")" "$rel"
  "${g[@]}" reset -q --hard "$rel"

  # 5. check-manifest: matches at the release commit; refuses a commit without the file.
  run "" check-manifest
  ok "check-manifest: matches" "$rc" 0
  run "" check-manifest SHA="$c3"
  ok "check-manifest: missing file refused" "$rc" 1
  run "" check-manifest VERSION=1.0.0-alpha.5
  ok "check-manifest: other version refused" "$rc" 1

  if [ "$failed" -ne 0 ]; then
    echo "release-platform self-test: $failed check(s) failed" >&2
    return 1
  fi
  echo "release-platform self-test: all checks passed"
}

case "${1:-}" in
  check-manifest) check_manifest ;;
  promote) promote ;;
  sources) sources ;;
  --self-test) self_test ;;
  *) echo "usage: $0 check-manifest|promote|sources|--self-test" >&2; exit 2 ;;
esac
