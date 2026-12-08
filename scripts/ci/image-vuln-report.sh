#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# image-vuln-report.sh — a REPORT-ONLY Trivy scan of images a pull request BUILDS, under the release
# gate's rule (scripts/release/chart-release.sh `scan`, #9020): HIGH and CRITICAL, and a finding counts
# against an image only when it has a fixed version. The release gate scans what was RELEASED; this
# scans what the PR would release, so an image change shows its effect before it ships (#9026).
#
# It never fails the job on a finding: the gate is the release workflow's, and this is the evidence a
# reviewer reads. It fails only when it cannot install Trivy. A scan that fails is a ::warning and a
# row saying so, never a silent gap.
#
#   install                                  pinned Trivy (checksum-verified) + the vulnerability DB
#   image  <label> <local-image> [<released>]  scan a local image (docker daemon); optionally the
#                                              released image of the same name, for a before/after row
#   rootfs <label> <local-image> [<released>]  the same, but Trivy runs INSIDE the image against `/`:
#                                              for an image too large to export (the full runner is 16GB+
#                                              on a runner with no room for a second copy)
#
# Each run appends a row to $GITHUB_STEP_SUMMARY (or stdout) and writes the scan JSON under $OUT_DIR,
# for the workflow to attach. Counts only go in the summary: this repository is public, and the
# per-finding detail stays in the attached JSON.
set -euo pipefail

TRIVY_VERSION="${TRIVY_VERSION:-0.76.2}"
OUT_DIR="${OUT_DIR:-${RUNNER_TEMP:-/tmp}/image-vuln}"
TRIVY_DIR="${TRIVY_DIR:-${RUNNER_TEMP:-/tmp}/trivy-bin}"
CACHE_DIR="${TRIVY_CACHE_DIR:-${RUNNER_TEMP:-/tmp}/trivy-cache}"
SUMMARY="${GITHUB_STEP_SUMMARY:-/dev/stdout}"
TRIVY="$TRIVY_DIR/trivy"

# The gate's counting, verbatim from chart-release.sh: fixable HIGH, fixable CRITICAL, unfixed HIGH,
# unfixed CRITICAL. A jq program, so `$v` is jq's, not the shell's.
# shellcheck disable=SC2016
COUNT_JQ='[.Results[]?.Vulnerabilities[]?] as $v |
  def n(s; f): [$v[] | select(.Severity == s and (((.FixedVersion // "") != "") == f))] | length;
  "\(n("HIGH"; true)) \(n("CRITICAL"; true)) \(n("HIGH"; false)) \(n("CRITICAL"; false))"'

die() { echo "::error::$*" >&2; exit 1; }

# install: the pinned Trivy, verified against its release checksums, and the DB downloaded once so
# every later scan (including the in-image ones) reads the same database with --skip-db-update.
install() {
  mkdir -p "$TRIVY_DIR" "$CACHE_DIR" "$OUT_DIR"
  local tmp asset sums base attempt
  tmp="$(mktemp -d)"
  asset="trivy_${TRIVY_VERSION}_Linux-64bit.tar.gz"
  sums="trivy_${TRIVY_VERSION}_checksums.txt"
  base="https://github.com/aquasecurity/trivy/releases/download/v${TRIVY_VERSION}"
  for attempt in 1 2 3 4 5; do
    if curl -fsSL --retry 5 --retry-all-errors --retry-delay 3 -o "$tmp/$asset" "$base/$asset" &&
      curl -fsSL --retry 5 --retry-all-errors --retry-delay 3 -o "$tmp/$sums" "$base/$sums"; then
      break
    fi
    [ "$attempt" = 5 ] && die "Trivy download failed after 5 attempts"
    sleep $((attempt * 3))
  done
  (cd "$tmp" && grep " ${asset}\$" "$sums" | sha256sum -c -)
  tar -xzf "$tmp/$asset" -C "$TRIVY_DIR" trivy
  rm -rf "$tmp"
  "$TRIVY" --version
  for attempt in 1 2 3; do
    "$TRIVY" image --cache-dir "$CACHE_DIR" --download-db-only --quiet && break
    [ "$attempt" = 3 ] && die "Trivy DB download failed after 3 attempts"
    sleep $((attempt * 10))
  done
  if [ ! -s "$OUT_DIR/.header" ]; then
    {
      echo "### Image vulnerability report (report only): HIGH and CRITICAL, linux/amd64"
      echo
      echo "The release gate's rule: a finding with a fixed version blocks a release; unfixed ones are reported."
      echo "\`released\` is the image of the same name at the chart's appVersion; \`this PR\` is the image this run built."
      echo
      echo "| image | build | fixable HIGH | fixable CRITICAL | unfixed HIGH | unfixed CRITICAL |"
      echo "|---|---|---|---|---|---|"
    } >>"$SUMMARY"
    echo written >"$OUT_DIR/.header"
  fi
}

# row <label> <which> <json>: one summary row from a scan's JSON.
row() {
  local fh fc uh uc
  read -r fh fc uh uc < <(jq -r "$COUNT_JQ" "$3")
  echo "| \`$1\` | $2 | $fh | $fc | $uh | $uc |" >>"$SUMMARY"
  echo "$1 ($2): fixable HIGH=$fh CRITICAL=$fc; unfixed HIGH=$uh CRITICAL=$uc"
}

# released <label> <ref>: the released image, scanned from the registry (no local copy).
released() {
  local json="$OUT_DIR/$1.released.json"
  if "$TRIVY" image --cache-dir "$CACHE_DIR" --skip-db-update --quiet --scanners vuln \
    --severity HIGH,CRITICAL --platform linux/amd64 --image-src remote --timeout 30m \
    --format json --output "$json" "$2" </dev/null; then
    row "$1" released "$json"
  else
    echo "::warning::Could not scan the released image $2."
    echo "| \`$1\` | released | scan failed | | | |" >>"$SUMMARY"
  fi
}

# image <label> <local-image> [<released-ref>]
image() {
  local label="$1" ref="$2" json="$OUT_DIR/$1.pr.json"
  [ -n "${3:-}" ] && released "$label" "$3"
  if "$TRIVY" image --cache-dir "$CACHE_DIR" --skip-db-update --quiet --scanners vuln \
    --severity HIGH,CRITICAL --image-src docker --timeout 30m \
    --format json --output "$json" "$ref" </dev/null; then
    row "$label" "this PR" "$json"
  else
    echo "::warning::Could not scan the built image $ref."
    echo "| \`$label\` | this PR | scan failed | | | |" >>"$SUMMARY"
  fi
}

# rootfs <label> <local-image> [<released-ref>]: Trivy mounted read-only into the image and run as
# root against its own `/`, so nothing is exported. The pseudo-filesystems and Trivy's own mounts
# are skipped; what remains is the image's filesystem as the container sees it.
rootfs() {
  local label="$1" ref="$2" json="$OUT_DIR/$1.pr.json"
  [ -n "${3:-}" ] && released "$label" "$3"
  if docker run --rm --user 0 --network none --entrypoint /opt/trivy/trivy \
    -v "$TRIVY_DIR:/opt/trivy:ro" -v "$CACHE_DIR:/opt/trivy-cache" -v "$OUT_DIR:/opt/out" \
    "$ref" rootfs --cache-dir /opt/trivy-cache --skip-db-update --quiet --scanners vuln \
    --severity HIGH,CRITICAL --timeout 30m \
    --skip-dirs /proc --skip-dirs /sys --skip-dirs /dev --skip-dirs /opt/trivy \
    --skip-dirs /opt/trivy-cache --skip-dirs /opt/out \
    --format json --output "/opt/out/$label.pr.json" / </dev/null; then
    row "$label" "this PR" "$json"
  else
    echo "::warning::Could not scan the built image $ref."
    echo "| \`$label\` | this PR | scan failed | | | |" >>"$SUMMARY"
  fi
}

cmd="${1:-}"
shift || true
case "$cmd" in
  install) install ;;
  image | rootfs)
    [ $# -ge 2 ] || die "usage: $0 $cmd <label> <local-image> [<released-ref>]"
    [ -x "$TRIVY" ] || die "Trivy is not installed; run '$0 install' first."
    "$cmd" "$@"
    ;;
  *) die "usage: $0 install | image <label> <local-image> [<released-ref>] | rootfs <label> <local-image> [<released-ref>]" ;;
esac
