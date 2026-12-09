#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# chart-release.sh — publish the Helm chart as an OCI artefact at a platform release, for
# .github/workflows/release-chart.yml (EDN-H9c, #8982; editions spec H9 §1.3 D4, D5, §1.4 item 4).
#
#   resolve       the digest of every image the chart runs: the Alethia images at :<VERSION>, the
#                 third-party ones at the tag values.yaml names. Writes $WORK/digests.tsv.
#   scan          the vulnerability gate: Trivy over every image BY DIGEST. With GATE=1 a HIGH or
#                 CRITICAL finding that has a fixed version fails the step; unfixed ones are reported.
#                 Entries of the reviewed ignore file apply, and an expired or unreasoned one fails.
#                 GATE=0 reports only (pull requests).
#   check-ignores the ignore file alone (scan runs it first).
#   mirror        copy each third-party image by digest to $MIRROR_PREFIX/<name>, digest preserved,
#                 and re-read the copy's digest. A copy whose digest differs fails.
#   stamp         a copy of the chart at $WORK/chart/alethia with version = appVersion = VERSION and
#                 every digest in values.yaml; third-party images point at the mirror. The tree's own
#                 chart is never written, so on dev the chart keeps its own `version`.
#   check-render  render the stamped chart (community; enterprise with the optional OpenFGA on) and
#                 require that every image is a digest
#                 reference, and that the set rendered is exactly the set resolved.
#   publish       helm package + helm push to $CHART_REPO. A version that already exists is left alone
#                 when it carries the same digests (a re-run) and refused when it does not.
#   verify        read the chart back from $CHART_REPO BY VERSION: Chart.yaml, values digests, and a
#                 render from the registry that passes check-render.
#   --self-test   hermetic: stub docker, skopeo and trivy, a temp chart, real helm and yq. The exit code
#                 is the test.
#
# WHY A SEPARATE STAGE AFTER release-platform.yml. That workflow makes every Alethia `:<version>` tag and
# refuses to move one that exists, so a digest read from the registry afterwards is the digest it pushed.
# Reading it back here keeps the chart step re-runnable on its own (a scan that failed on an upstream CVE
# is re-run once the image is rebuilt) without re-running the image promotion.
#
# THE ENV CONTRACT (job env; nothing interpolated into this file):
#   VERSION        the platform release, without the v (1.0.0-alpha.4)
#   WORK           a scratch directory the stages share (default: ./.chart-release)
#   CHART_DIR      the chart in the tree (default: deploy/helm/alethia)
#   MIRROR_PREFIX  where third-party images go (default: ghcr.io/alethialabs-io/third-party)
#   CHART_REPO     the OCI repository the chart is pushed under (default: oci://ghcr.io/alethialabs-io/charts)
#   PLAIN_HTTP     1 when MIRROR_PREFIX and CHART_REPO are a local plain-HTTP registry (the PR dry run)
#   GATE           1 fails scan on a fixable HIGH/CRITICAL finding; 0 reports only (default: 1)
#   IGNORE_FILE    the reviewed ignore list (default: scripts/release/chart-trivy-ignore.yaml)
#   IMAGE_TAGS_FILE  PULL-REQUEST DRY RUN ONLY (the release job never sets it): `<values key>\t<tag>`
#                  lines naming the tag an Alethia image's digest is read from instead of :<VERSION>.
#                  On the platform release PR no `:<VERSION>` exists yet (release-platform.yml makes
#                  them after the merge), so the dry run reads the release candidate: the commit tag
#                  whose digests will be promoted, and console-community, which is built only at the
#                  tag, at the newest published release (scripts/ci/selfhost-release-versions.sh
#                  candidate-chart-tags). The chart is still stamped at VERSION. A key it does not
#                  classify as an Alethia image is refused.
#   GITHUB_STEP_SUMMARY  optional; receives the tables
set -euo pipefail

# Every key of `images:` in values.yaml is exactly one of these. resolve refuses an image in neither list,
# so a new image cannot be published unscanned and unpinned because nobody told this script about it.
ALETHIA_IMAGES="console consoleCommunity migrate runner docs"
THIRD_PARTY_IMAGES="postgres seaweedfs kubectl openfga"

WORK="${WORK:-.chart-release}"
CHART_DIR="${CHART_DIR:-deploy/helm/alethia}"
MIRROR_PREFIX="${MIRROR_PREFIX:-ghcr.io/alethialabs-io/third-party}"
CHART_REPO="${CHART_REPO:-oci://ghcr.io/alethialabs-io/charts}"
PLAIN_HTTP="${PLAIN_HTTP:-0}"
GATE="${GATE:-1}"
# The reviewed ignore list (Trivy's .trivyignore.yaml format) and the longest an entry may live.
IGNORE_FILE="${IGNORE_FILE:-scripts/release/chart-trivy-ignore.yaml}"
IGNORE_MAX_DAYS="${IGNORE_MAX_DAYS:-90}"
SUMMARY="${GITHUB_STEP_SUMMARY:-/dev/null}"
SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SEMVER_RE='^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$'

die() { echo "::error::$*" >&2; exit 1; }

# need_version: VERSION is set and is a platform version (the chart version must be strict SemVer).
need_version() {
  : "${VERSION:?VERSION is required}"
  printf '%s' "$VERSION" | grep -Eq "$SEMVER_RE" || die "'$VERSION' is not a platform version (X.Y.Z or X.Y.Z-pre)."
}

# helm_flags: the flags every helm registry call takes (plain HTTP for the local dry-run registry).
helm_flags() { if [ "$PLAIN_HTTP" = 1 ]; then echo "--plain-http"; fi; }
# skopeo_tls <flag>: skopeo's equivalent, by its full flag name (dest-tls-verify for copy, tls-verify for
# inspect).
skopeo_tls() { if [ "$PLAIN_HTTP" = 1 ]; then echo "--$1=false"; fi; }

# digest_of <ref>: the manifest digest of <ref> as the registry serves it, or nothing.
digest_of() {
  docker buildx imagetools inspect "$1" --format '{{json .Manifest}}' 2>/dev/null | jq -r '.digest // empty' 2>/dev/null || true
}

# is_in <word> <list>: whether <word> is one of the space-separated <list>.
is_in() { case " $2 " in *" $1 "*) return 0 ;; *) return 1 ;; esac; }

# image_field <name> <field>: images.<name>.<field> from the tree's values.yaml.
image_field() { yq -r ".images.${1}.${2} // \"\"" "$CHART_DIR/values.yaml"; }

# resolve: write $WORK/digests.tsv — name, kind (alethia|third-party), source repository, source tag,
# digest. Fails on an image values.yaml declares that neither list classifies, and on any image whose
# digest cannot be read.
resolve() {
  need_version
  mkdir -p "$WORK"
  local names name kind reg repo tag digest ref out="$WORK/digests.tsv" rc=0
  names="$(yq -r '.images | keys | .[]' "$CHART_DIR/values.yaml")"
  for name in $names; do
    is_in "$name" "$ALETHIA_IMAGES $THIRD_PARTY_IMAGES" ||
      die "images.$name is in values.yaml but in neither ALETHIA_IMAGES nor THIRD_PARTY_IMAGES of $(basename "$0"). Classify it, so it is scanned and pinned."
  done
  for name in $ALETHIA_IMAGES $THIRD_PARTY_IMAGES; do
    printf '%s\n' "$names" | grep -qx "$name" || die "$(basename "$0") lists images.$name, which values.yaml does not declare."
  done
  if [ -n "${IMAGE_TAGS_FILE:-}" ]; then
    [ -s "$IMAGE_TAGS_FILE" ] || die "IMAGE_TAGS_FILE $IMAGE_TAGS_FILE is missing or empty."
    while IFS=$'\t' read -r name tag; do
      is_in "$name" "$ALETHIA_IMAGES" || die "IMAGE_TAGS_FILE names '$name', which is not an Alethia image of the chart."
      case "$tag" in '' | latest | *[!A-Za-z0-9._-]*) die "IMAGE_TAGS_FILE gives images.$name the tag '$tag', which is not an image tag." ;; esac
    done <"$IMAGE_TAGS_FILE"
  fi
  : >"$out"
  for name in $ALETHIA_IMAGES $THIRD_PARTY_IMAGES; do
    reg="$(image_field "$name" registry)"
    repo="$(image_field "$name" repository)"
    if is_in "$name" "$ALETHIA_IMAGES"; then
      kind=alethia
      tag="$VERSION"
      if [ -n "${IMAGE_TAGS_FILE:-}" ]; then
        tag="$(awk -F'\t' -v n="$name" '$1==n {print $2}' "$IMAGE_TAGS_FILE" | tail -n 1)"
        tag="${tag:-$VERSION}"
      fi
    else
      kind=third-party
      tag="$(image_field "$name" tag)"
      [ -n "$tag" ] || die "images.$name.tag is empty; a third-party image is mirrored from a named tag."
    fi
    ref="$reg/$repo:$tag"
    digest="$(digest_of "$ref")"
    if [ -z "$digest" ]; then
      echo "::error::$ref does not exist (or cannot be read)." >&2
      rc=1
      continue
    fi
    printf '%s\t%s\t%s\t%s\t%s\n' "$name" "$kind" "$reg/$repo" "$tag" "$digest" >>"$out"
  done
  [ "$rc" = 0 ] || return 1
  {
    echo "### Images of chart \`${VERSION}\`"
    echo
    echo "| image | source | digest |"
    echo "|---|---|---|"
    while IFS=$'\t' read -r name kind src tag digest; do
      echo "| \`$name\` ($kind) | \`$src:$tag\` | \`$digest\` |"
    done <"$out"
  } >>"$SUMMARY"
  echo "resolved $(wc -l <"$out" | tr -d ' ') images into $out"
}

# check_ignores: the reviewed ignore file is well-formed. Every entry, in every list of it, has an `id`,
# a `statement` (the reason) and an `expired_at` date that is in the future and at most
# IGNORE_MAX_DAYS away. An expired entry FAILS here: Trivy itself would only stop applying it, and the
# finding coming back unannounced is not a review. Runs before any scan, on pull requests too.
check_ignores() {
  [ -f "$IGNORE_FILE" ] || die "$IGNORE_FILE is missing (it may be empty, but it must exist)."
  local bad
  bad="$(yq -o=json '.' "$IGNORE_FILE" | jq -r --argjson max "$IGNORE_MAX_DAYS" --argjson now "${IGNORE_NOW:-$(date -u +%s)}" '
    def day: strptime("%Y-%m-%d") | mktime;
    (. // {}) | to_entries[] | .key as $k | (.value // [])[] |
    ("\($k) \(.id // "<no id>")") as $who |
    if (.id // "") == "" then "\($who): no id"
    elif (.statement // "") == "" then "\($who): no statement (the reason it is ignored)"
    elif ((.expired_at // "") | tostring | test("^[0-9]{4}-[0-9]{2}-[0-9]{2}$") | not) then "\($who): expired_at must be a YYYY-MM-DD date"
    elif (.expired_at | tostring | day) <= $now then "\($who): expired on \(.expired_at); re-review it or remove it"
    elif (.expired_at | tostring | day) > ($now + $max * 86400) then "\($who): expired_at \(.expired_at) is more than \($max) days away"
    else empty end')" || die "$IGNORE_FILE does not parse."
  if [ -n "$bad" ]; then
    printf '::error::%s\n' "$bad" >&2
    return 1
  fi
  echo "check-ignores: $IGNORE_FILE holds $(yq -o=json '.' "$IGNORE_FILE" | jq '[(. // {}) | .[]? | (. // [])[]] | length') reviewed entr(ies), none expired"
}

# scan: Trivy over each source image by digest, linux/amd64 (the only platform the chart schedules),
# with the reviewed ignore file applied. A HIGH or CRITICAL finding that HAS a fixed version is
# blocking (GATE=1 fails); one with no fix yet is reported, never blocking (Trivy's --ignore-unfixed
# rule, read from one scan so the unfixed ones are still listed). The JSON per image stays in
# $WORK/scan for the workflow to attach.
scan() {
  local tsv="$WORK/digests.tsv" name kind src tag digest json total=0 rc=0
  [ -s "$tsv" ] || die "$tsv is missing; run resolve first."
  check_ignores
  mkdir -p "$WORK/scan"
  {
    echo "### Vulnerability gate ($([ "$GATE" = 1 ] && echo enforced || echo report only)): HIGH and CRITICAL with a fix available block; unfixed are reported"
    echo
    echo "| image | fixable HIGH | fixable CRITICAL | unfixed HIGH | unfixed CRITICAL |"
    echo "|---|---|---|---|---|"
  } >>"$SUMMARY"
  while IFS=$'\t' read -r name kind src tag digest; do
    json="$WORK/scan/$name.json"
    if ! trivy image --quiet --scanners vuln --severity HIGH,CRITICAL --platform linux/amd64 \
      --image-src remote --timeout 20m --ignorefile "$IGNORE_FILE" --format json --output "$json" "$src@$digest" </dev/null; then
      echo "::error::Trivy could not scan $src@$digest." >&2
      echo "| \`$name\` | scan failed | scan failed | scan failed | scan failed |" >>"$SUMMARY"
      rc=1
      continue
    fi
    local counts fh fc uh uc
    counts="$(jq -r '[.Results[]?.Vulnerabilities[]?] as $v |
      def n(s; f): [$v[] | select(.Severity == s and (((.FixedVersion // "") != "") == f))] | length;
      "\(n("HIGH"; true)) \(n("CRITICAL"; true)) \(n("HIGH"; false)) \(n("CRITICAL"; false))"' "$json")"
    read -r fh fc uh uc <<<"$counts"
    total=$((total + fh + fc))
    echo "| \`$name\` | $fh | $fc | $uh | $uc |" >>"$SUMMARY"
    if [ $((fh + fc)) -gt 0 ]; then
      if [ "$GATE" = 1 ]; then
        echo "::error::$name ($src@$digest): $fh HIGH and $fc CRITICAL findings with a fix available. The chart is not published with them; the scan JSON is attached to this run." >&2
      else
        echo "::warning::$name ($src@$digest): $fh HIGH and $fc CRITICAL findings with a fix available (report only on this run)." >&2
      fi
    fi
  done <"$tsv"
  echo "scan: $total fixable HIGH/CRITICAL findings across all images"
  [ "$rc" = 0 ] || return 1
  if [ "$GATE" = 1 ] && [ "$total" -gt 0 ]; then return 1; fi
  return 0
}

# mirror: each third-party image, every platform, digest preserved, to $MIRROR_PREFIX/<repo basename>
# under its upstream tag and under <tag>-alethia-<VERSION> (so each release's digest stays tagged even
# after the upstream tag moves). Then the copy's digest is read back and must equal the source's.
mirror() {
  need_version
  local tsv="$WORK/digests.tsv" name kind src tag digest dst got rc=0 t
  [ -s "$tsv" ] || die "$tsv is missing; run resolve first."
  while IFS=$'\t' read -r name kind src tag digest; do
    [ "$kind" = third-party ] || continue
    dst="$MIRROR_PREFIX/${src##*/}"
    for t in "$tag" "$tag-alethia-$VERSION"; do
      # shellcheck disable=SC2046 # skopeo_tls is empty or one flag
      skopeo copy --all --preserve-digests --retry-times 3 $(skopeo_tls dest-tls-verify) \
        "docker://$src@$digest" "docker://$dst:$t"
    done
    # shellcheck disable=SC2046
    got="sha256:$(skopeo inspect --raw $(skopeo_tls tls-verify) "docker://$dst@$digest" | sha256sum | cut -d' ' -f1)"
    if [ "$got" != "$digest" ]; then
      echo "::error::$dst@$digest reads back as $got: the mirror did not preserve the digest." >&2
      rc=1
    else
      echo "mirrored $src@$digest -> $dst ($tag, $tag-alethia-$VERSION)"
    fi
  done <"$tsv"
  return "$rc"
}

# stamp: $WORK/chart/alethia, a copy of the chart with version = appVersion = VERSION and every image
# pinned to its digest. Third-party images move to the mirror.
stamp() {
  need_version
  local tsv="$WORK/digests.tsv" out="$WORK/chart/alethia" name kind src tag digest
  [ -s "$tsv" ] || die "$tsv is missing; run resolve first."
  rm -rf "$WORK/chart"
  mkdir -p "$WORK/chart"
  cp -R "$CHART_DIR" "$out"
  V="$VERSION" yq -i '.version = strenv(V) | .appVersion = strenv(V)' "$out/Chart.yaml"
  while IFS=$'\t' read -r name kind src tag digest; do
    if [ "$kind" = third-party ]; then
      N="$name" REG="$MIRROR_PREFIX" REPO="${src##*/}" T="$tag" D="$digest" yq -i '
        .images[strenv(N)].registry = strenv(REG) |
        .images[strenv(N)].repository = strenv(REPO) |
        .images[strenv(N)].tag = strenv(T) |
        .images[strenv(N)].digest = strenv(D)' "$out/values.yaml"
    else
      N="$name" T="$tag" D="$digest" yq -i '
        .images[strenv(N)].tag = strenv(T) |
        .images[strenv(N)].digest = strenv(D)' "$out/values.yaml"
    fi
  done <"$tsv"
  # Every image the chart declares now carries a digest; one without is a chart change this script
  # was not told about (resolve already refuses that, so this is the second lock on the same door).
  local missing
  missing="$(yq -r '.images | to_entries | .[] | select((.value.digest // "") == "") | .key' "$out/values.yaml")"
  [ -z "$missing" ] || die "stamped values.yaml has images without a digest: $missing"
  echo "stamped $out at $VERSION"
}

# expected_refs: the references check-render must see, one per line, sorted.
expected_refs() {
  local name kind src tag digest
  while IFS=$'\t' read -r name kind src tag digest; do
    if [ "$kind" = third-party ]; then echo "$MIRROR_PREFIX/${src##*/}@$digest"; else echo "$src@$digest"; fi
  done <"$WORK/digests.tsv" | sort -u
}

# rendered_refs <chart> [helm flags...]: every image reference <chart> renders: the community edition,
# and the enterprise edition with every optional component on (openfga.enabled, which only enterprise
# accepts), so an optional image is in the set check-render compares with what was resolved.
rendered_refs() {
  local chart="$1"
  shift
  {
    helm template ci "$chart" "$@" --set url=https://alethia.example.com --set edition=community
    helm template ci "$chart" "$@" --set url=https://alethia.example.com --set edition=enterprise --set openfga.enabled=true
  } | sed -nE 's/^[[:space:]]*(- )?image:[[:space:]]*"?([^"[:space:]]+)"?.*$/\2/p' | sort -u
}

# check_render <chart> [helm flags...]: every rendered image is a digest reference, and the rendered
# set equals the resolved set (nothing missing, nothing extra).
check_render() {
  local chart="${1:-$WORK/chart/alethia}"
  [ $# -gt 0 ] && shift
  local got want undigested
  got="$(rendered_refs "$chart" "$@")"
  want="$(expected_refs)"
  undigested="$(printf '%s\n' "$got" | grep -v '@sha256:' || true)"
  [ -z "$undigested" ] || die "the stamped chart renders images without a digest: $(echo "$undigested" | tr '\n' ' ')"
  if [ "$got" != "$want" ]; then
    { echo "rendered:"; printf '%s\n' "$got" | sed 's/^/  /'; } >&2
    { echo "resolved:"; printf '%s\n' "$want" | sed 's/^/  /'; } >&2
    die "the stamped chart renders a different image set than was resolved and scanned."
  fi
  echo "check-render: $(printf '%s\n' "$got" | wc -l | tr -d ' ') images, every one by digest"
}

# values_digests <values file>: "name digest" lines, sorted.
values_digests() { yq -r '.images | to_entries | .[] | .key + " " + (.value.digest // "")' "$1" | sort; }

# publish: package the stamped chart and push it to $CHART_REPO, unless that version exists.
publish() {
  need_version
  local chart="$WORK/chart/alethia" pkg existing
  [ -f "$chart/Chart.yaml" ] || die "$chart is missing; run stamp first."
  mkdir -p "$WORK/pkg"
  helm package "$chart" --destination "$WORK/pkg" >/dev/null
  pkg="$WORK/pkg/alethia-$VERSION.tgz"
  [ -f "$pkg" ] || die "helm package did not produce $pkg."
  # shellcheck disable=SC2046
  if existing="$(helm show values "$CHART_REPO/alethia" --version "$VERSION" $(helm_flags) 2>/dev/null)"; then
    if [ "$(values_digests <(printf '%s\n' "$existing"))" = "$(values_digests "$chart/values.yaml")" ]; then
      echo "::notice::$CHART_REPO/alethia:$VERSION already exists with the same digests; a released version names one artefact, so it is not pushed again."
      return 0
    fi
    die "$CHART_REPO/alethia:$VERSION already exists with DIFFERENT digests. A released chart is never moved."
  fi
  # shellcheck disable=SC2046
  helm push "$pkg" "$CHART_REPO" $(helm_flags)
  echo "Pushed \`$CHART_REPO/alethia\` \`$VERSION\`" >>"$SUMMARY"
}

# verify: the chart reads back from the registry by version, with the stamped digests, and renders.
verify() {
  need_version
  local chart_yaml values ref="$CHART_REPO/alethia"
  # shellcheck disable=SC2046
  chart_yaml="$(helm show chart "$ref" --version "$VERSION" $(helm_flags))" || die "$ref:$VERSION cannot be read back."
  [ "$(yq -r .version <<<"$chart_yaml")" = "$VERSION" ] || die "$ref:$VERSION has version $(yq -r .version <<<"$chart_yaml")."
  [ "$(yq -r .appVersion <<<"$chart_yaml")" = "$VERSION" ] || die "$ref:$VERSION has appVersion $(yq -r .appVersion <<<"$chart_yaml")."
  # shellcheck disable=SC2046
  values="$(helm show values "$ref" --version "$VERSION" $(helm_flags))"
  [ "$(values_digests <(printf '%s\n' "$values"))" = "$(values_digests "$WORK/chart/alethia/values.yaml")" ] ||
    die "$ref:$VERSION carries different digests than this run stamped."
  # shellcheck disable=SC2046
  check_render "$ref" --version "$VERSION" $(helm_flags)
  echo "verify: $ref $VERSION installs by version with every digest stamped"
}

# Hermetic self-test: stub docker (digest reads), skopeo (a registry of files) and trivy (fixture
# findings); a copy of the real chart; real helm and yq. Every case is an outcome the workflow reads.
self_test() {
  local tmp failed=0 self rc
  self="$SELF_DIR/$(basename "${BASH_SOURCE[0]}")"
  tmp="$(mktemp -d)"
  trap 'rm -rf "$tmp"' RETURN
  mkdir -p "$tmp/bin"
  cp -R "$CHART_DIR" "$tmp/chart"
  local tree_chart_sum self_dir_ignore
  self_dir_ignore="$(cd "$SELF_DIR" && pwd)/chart-trivy-ignore.yaml"
  tree_chart_sum="$(cat "$CHART_DIR/Chart.yaml" "$CHART_DIR/values.yaml" | shasum | cut -d' ' -f1)"

  cat >"$tmp/bin/docker" <<'STUB'
#!/usr/bin/env bash
# buildx imagetools inspect <ref> --format ...: a digest per ref, from $STUB_REGISTRY ("<ref> <digest>").
[ "$3" = inspect ] || exit 2
d="$(awk -v r="$4" '$1==r {print $2}' "$STUB_REGISTRY")"
[ -n "$d" ] || exit 1
printf '{"digest":"%s"}\n' "$d"
STUB
  cat >"$tmp/bin/skopeo" <<'STUB'
#!/usr/bin/env bash
# copy ... docker://<src@digest> docker://<dst:tag> records "<dst-repo> <digest>" ($STUB_MIRROR_DIGEST
# overrides the digest written, to model a copy that did not preserve it).
# inspect --raw ... docker://<repo@digest> prints a body whose sha256 is the recorded digest's (a body
# file per digest, named by it).
args=("$@")
last="${args[$((${#args[@]} - 1))]}"
case "$1" in
  copy)
    src="${args[$((${#args[@]} - 2))]#docker://}"
    dst="${last#docker://}"
    d="${STUB_MIRROR_DIGEST:-${src##*@}}"
    echo "${dst%:*} $d" >>"$STUB_MIRROR"
    ;;
  inspect)
    ref="${last#docker://}"
    repo="${ref%@*}"
    d="$(awk -v r="$repo" '$1==r {print $2}' "$STUB_MIRROR" | tail -1)"
    [ -n "$d" ] || exit 1
    cat "$STUB_BODIES/${d#sha256:}"
    ;;
  *) exit 2 ;;
esac
STUB
  cat >"$tmp/bin/trivy" <<'STUB'
#!/usr/bin/env bash
# image ... --ignorefile <f> --output <file> <ref>: findings for refs listed in $STUB_FINDINGS
# ("<ref> <SEVERITY> fixed|unfixed <id>"), minus any id the ignore file names (as Trivy applies it).
out=""; ign=""; prev=""
for a in "$@"; do
  [ "$prev" = --output ] && out="$a"
  [ "$prev" = --ignorefile ] && ign="$a"
  prev="$a"
done
ref="${*: -1}"
vulns="$(awk -v r="$ref" '$1==r {print $2, $3, $4}' "$STUB_FINDINGS" | while read -r sev fix id; do
  if [ -n "$ign" ] && yq -r '.vulnerabilities[]?.id' "$ign" | grep -qx "$id"; then continue; fi
  fv=""; [ "$fix" = fixed ] && fv="2"
  printf '{"VulnerabilityID":"%s","PkgName":"p","InstalledVersion":"1","FixedVersion":"%s","Severity":"%s"}\n' "$id" "$fv" "$sev"
done | jq -s -c .)"
printf '{"Results":[{"Vulnerabilities":%s}]}\n' "${vulns:-[]}" >"$out"
STUB
  chmod +x "$tmp/bin/docker" "$tmp/bin/skopeo" "$tmp/bin/trivy"

  # Digests whose bodies hash to them, so the read-back check is real sha256 arithmetic.
  mkdir -p "$tmp/bodies"
  mkd() {
    local body h
    body="manifest-$1"
    h="$(printf '%s' "$body" | sha256sum | cut -d' ' -f1)"
    printf '%s' "$body" >"$tmp/bodies/$h"
    echo "sha256:$h"
  }
  local V=9.8.7-rc.1 reg="" n r rp t
  for n in $ALETHIA_IMAGES $THIRD_PARTY_IMAGES; do
    r="$(yq -r ".images.$n.registry" "$tmp/chart/values.yaml")"
    rp="$(yq -r ".images.$n.repository" "$tmp/chart/values.yaml")"
    if is_in "$n" "$ALETHIA_IMAGES"; then t="$V"; else t="$(yq -r ".images.$n.tag" "$tmp/chart/values.yaml")"; fi
    reg="${reg}$r/$rp:$t $(mkd "$n")\n"
  done
  local pg_src pg_digest
  pg_src="$(yq -r '.images.postgres.registry + "/" + .images.postgres.repository' "$tmp/chart/values.yaml")"
  pg_digest="$(mkd postgres)"

  ok() { if [ "$2" = "$3" ]; then echo "  ok   $1"; else echo "  FAIL $1 (got '$2', want '$3')"; sed 's/^/       | /' "$tmp/out"; failed=$((failed + 1)); fi; }
  # run <mode> [VAR=value ...] — every knob is pinned here, so the job env that runs the self-test (the
  # PR dry run sets GATE=0 and a local registry) cannot change what a case asserts.
  run() {
    local mode="$1"
    shift
    rc=0
    env PATH="$tmp/bin:$PATH" STUB_REGISTRY="$tmp/registry" STUB_MIRROR="$tmp/mirror" STUB_BODIES="$tmp/bodies" \
      STUB_FINDINGS="$tmp/findings" WORK="$tmp/work" CHART_DIR="$tmp/chart" VERSION="$V" \
      MIRROR_PREFIX=m.example/third-party GITHUB_STEP_SUMMARY= GATE=1 PLAIN_HTTP=0 CHART_REPO=oci://c.example/charts \
      IGNORE_FILE="$tmp/ignore.yaml" IGNORE_MAX_DAYS=90 IGNORE_NOW=1798761600 \
      "$@" bash "$self" "$mode" >"$tmp/out" 2>&1 || rc=$?
  }
  printf '%b' "$reg" >"$tmp/registry"
  echo 'vulnerabilities: []' >"$tmp/ignore.yaml"
  : >"$tmp/mirror"
  : >"$tmp/findings"

  # 1. resolve: every image, in order; a missing image, an unclassified one and a bad version refused.
  run resolve
  ok "resolve: succeeds" "$rc" 0
  ok "resolve: one row per image" "$(wc -l <"$tmp/work/digests.tsv" | tr -d ' ')" 9
  ok "resolve: postgres digest" "$(awk -F'\t' '$1=="postgres" {print $5}' "$tmp/work/digests.tsv")" "$pg_digest"
  run resolve VERSION=next
  ok "resolve: non-SemVer version refused" "$rc" 1
  grep -v '/runner:' "$tmp/registry" >"$tmp/registry.partial"
  run resolve STUB_REGISTRY="$tmp/registry.partial"
  ok "resolve: a missing image refused" "$rc" 1
  cp -R "$tmp/chart" "$tmp/chart-extra"
  yq -i '.images.redis = {"registry": "docker.io/library", "repository": "redis", "tag": "7", "digest": ""}' "$tmp/chart-extra/values.yaml"
  run resolve CHART_DIR="$tmp/chart-extra"
  ok "resolve: an unclassified image refused" "$rc" 1
  # IMAGE_TAGS_FILE (the release PR's dry run): a named image's digest is read at its tag, the rest at
  # VERSION; a key that is not an Alethia image, and a non-tag, are refused.
  printf 'console\tc1\n' >"$tmp/tags"
  sed "s|/console:$V |/console:c1 |" "$tmp/registry" >"$tmp/registry.cand"
  run resolve STUB_REGISTRY="$tmp/registry.cand" IMAGE_TAGS_FILE="$tmp/tags"
  ok "resolve: IMAGE_TAGS_FILE reads a named image at its tag" "$rc:$(awk -F'\t' '$1=="console" {print $4}' "$tmp/work/digests.tsv")" "0:c1"
  run resolve IMAGE_TAGS_FILE="$tmp/tags"
  ok "resolve: ... and that tag must exist" "$rc" 1
  printf 'postgres\tc1\n' >"$tmp/tags"
  run resolve STUB_REGISTRY="$tmp/registry.cand" IMAGE_TAGS_FILE="$tmp/tags"
  ok "resolve: IMAGE_TAGS_FILE naming a third-party image refused" "$rc" 1
  printf 'console\tlatest\n' >"$tmp/tags"
  run resolve STUB_REGISTRY="$tmp/registry.cand" IMAGE_TAGS_FILE="$tmp/tags"
  ok "resolve: IMAGE_TAGS_FILE tag latest refused" "$rc" 1
  run resolve # restore digests.tsv

  # 2. scan: clean passes; a FIXABLE HIGH or CRITICAL fails under GATE=1 and is reported under GATE=0;
  #    an UNFIXED one never blocks; MEDIUM is not a finding. The ignore file (IGNORE_NOW = 2027-01-01):
  #    a valid entry takes its finding out of the gate; an entry that is expired, too far out, or has no
  #    reason or id fails the gate even with no finding at all.
  run scan
  ok "scan: clean images pass" "$rc" 0
  echo "$pg_src@$pg_digest HIGH fixed CVE-1" >"$tmp/findings"
  run scan
  ok "scan: a fixable HIGH fails the gate" "$rc" 1
  run scan GATE=0
  ok "scan: report-only mode does not fail" "$rc" 0
  echo "$pg_src@$pg_digest CRITICAL fixed CVE-1" >"$tmp/findings"
  run scan
  ok "scan: a fixable CRITICAL fails the gate" "$rc" 1
  echo "$pg_src@$pg_digest CRITICAL unfixed CVE-1" >"$tmp/findings"
  run scan GITHUB_STEP_SUMMARY="$tmp/summary"
  ok "scan: an unfixed CRITICAL is reported, not blocking" "$rc" 0
  # shellcheck disable=SC2016 # the backticks are literal Markdown
  ok "scan: the report counts it as unfixed CRITICAL" "$(grep -c '^| `postgres` | 0 | 0 | 0 | 1 |$' "$tmp/summary")" 1
  echo "$pg_src@$pg_digest MEDIUM fixed CVE-1" >"$tmp/findings"
  run scan
  ok "scan: a fixable MEDIUM is not gated" "$rc" 0
  echo "$pg_src@$pg_digest HIGH fixed CVE-1" >"$tmp/findings"
  printf 'vulnerabilities:\n  - id: CVE-1\n    statement: not reachable\n    expired_at: 2027-02-01\n' >"$tmp/ignore.yaml"
  run scan
  ok "scan: a reviewed, unexpired ignore entry takes its finding out of the gate" "$rc" 0
  : >"$tmp/findings"
  printf 'vulnerabilities:\n  - id: CVE-1\n    statement: not reachable\n    expired_at: 2026-12-31\n' >"$tmp/ignore.yaml"
  run scan
  ok "scan: an EXPIRED ignore entry fails the gate" "$rc" 1
  ok "scan: ... and says why (expired on)" "$(grep -c 'expired on' "$tmp/out")" 1
  printf 'vulnerabilities:\n  - id: CVE-1\n    statement: not reachable\n    expired_at: 2027-06-01\n' >"$tmp/ignore.yaml"
  run scan
  ok "scan: an entry more than 90 days out fails" "$rc" 1
  ok "scan: ... and says why (more than 90 days)" "$(grep -c 'more than 90 days' "$tmp/out")" 1
  printf 'vulnerabilities:\n  - id: CVE-1\n    expired_at: 2027-02-01\n' >"$tmp/ignore.yaml"
  run scan
  ok "scan: an entry with no statement fails" "$rc" 1
  ok "scan: ... and says why (no statement)" "$(grep -c 'no statement' "$tmp/out")" 1
  printf 'vulnerabilities:\n  - statement: x\n    expired_at: 2027-02-01\n' >"$tmp/ignore.yaml"
  run scan
  ok "scan: an entry with no id fails" "$rc" 1
  ok "scan: ... and says why (no id)" "$(grep -c 'no id' "$tmp/out")" 1
  run scan IGNORE_FILE="$tmp/absent.yaml"
  ok "scan: a missing ignore file fails" "$rc" 1
  run check-ignores IGNORE_FILE="$self_dir_ignore"
  ok "check-ignores: the repository's own ignore file is valid" "$rc" 0
  echo 'vulnerabilities: []' >"$tmp/ignore.yaml"

  # 3. mirror: digests preserved and verified; a copy that changed the digest fails.
  run mirror
  ok "mirror: succeeds" "$rc" 0
  ok "mirror: postgres under the mirror" "$(awk '$1=="m.example/third-party/postgres" {print $2}' "$tmp/mirror" | sort -u)" "$pg_digest"
  ok "mirror: two tags per image (upstream + per-release)" "$(wc -l <"$tmp/mirror" | tr -d ' ')" 8
  : >"$tmp/mirror"
  run mirror STUB_MIRROR_DIGEST="$(mkd changed)"
  ok "mirror: a copy with another digest fails" "$rc" 1
  : >"$tmp/mirror"

  # 4. stamp: version = appVersion = VERSION, every digest, third-party at the mirror; the tree's
  #    chart is untouched.
  run stamp
  ok "stamp: succeeds" "$rc" 0
  ok "stamp: version" "$(yq -r .version "$tmp/work/chart/alethia/Chart.yaml")" "$V"
  ok "stamp: appVersion" "$(yq -r .appVersion "$tmp/work/chart/alethia/Chart.yaml")" "$V"
  ok "stamp: postgres at the mirror" "$(yq -r '.images.postgres.registry + "/" + .images.postgres.repository' "$tmp/work/chart/alethia/values.yaml")" m.example/third-party/postgres
  ok "stamp: the source chart is unchanged" "$(cat "$tmp/chart/Chart.yaml" "$tmp/chart/values.yaml" | shasum | cut -d' ' -f1)" "$tree_chart_sum"

  # 5. check-render: the stamped chart passes; a chart with one image left undigested fails, and so
  #    does one whose rendered set differs from the resolved set.
  run check-render
  ok "check-render: stamped chart passes" "$rc" 0
  yq -i '.images.docs.digest = ""' "$tmp/work/chart/alethia/values.yaml"
  run check-render
  ok "check-render: an undigested image fails" "$rc" 1
  run stamp
  yq -i '.images.openfga.digest = ""' "$tmp/work/chart/alethia/values.yaml"
  run check-render
  ok "check-render: an undigested OPTIONAL image (openfga, off by default) fails" "$rc" 1
  run stamp
  awk -F'\t' -v OFS='\t' '$1=="seaweedfs" {$5="sha256:0000"} {print}' "$tmp/work/digests.tsv" >"$tmp/d" && mv "$tmp/d" "$tmp/work/digests.tsv"
  run check-render
  ok "check-render: a rendered set unlike the resolved one fails" "$rc" 1

  if [ "$failed" -ne 0 ]; then
    echo "chart-release self-test: $failed check(s) failed" >&2
    return 1
  fi
  echo "chart-release self-test: all checks passed"
}

case "${1:-}" in
  resolve) resolve ;;
  scan) scan ;;
  check-ignores) check_ignores ;;
  mirror) mirror ;;
  stamp) stamp ;;
  check-render) shift; check_render "$@" ;;
  publish) publish ;;
  verify) verify ;;
  --self-test) self_test ;;
  *) echo "usage: $0 resolve|scan|check-ignores|mirror|stamp|check-render|publish|verify|--self-test" >&2; exit 2 ;;
esac
