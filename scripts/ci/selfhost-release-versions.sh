#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# Install CI: which platform releases a self-host leg installs. Prints `key=value` lines for
# $GITHUB_OUTPUT. Used by .github/workflows/selfhost-*.yml.
#
#   scripts/ci/selfhost-release-versions.sh tree             # the version this tree pins
#   scripts/ci/selfhost-release-versions.sh tag v1.2.3 [v1.1.0]
#   scripts/ci/selfhost-release-versions.sh latest
#   scripts/ci/selfhost-release-versions.sh candidate 1.2.3
#   scripts/ci/selfhost-release-versions.sh candidate-chart-tags 1.2.3
#   scripts/ci/selfhost-release-versions.sh --self-test
#
# tree  version=<deploy/releases.json's version>, or `latest` while it is 0.0.0 (no platform
#       release cut from this tree yet: on dev, release-please writes the file only on main). On the
#       platform release PR, whose version is not published yet, the release candidate instead:
#       version=<the commit tag the candidate's images carry> and candidate=<the version>.
# tag   tag, version (the tag without its v) and previous / previous_version: the given previous
#       tag, else the highest `v*` tag below this one, by version sort, whose console-migrate image
#       is published. Empty when there is none, and the upgrade job then says so and skips.
# latest the same lines for the highest `v*` tag whose console-migrate image is published: the
#       release an operator following the docs installs today (selfhost-nightly.yml's weekly run).
#       Fails when no tag has published images.
# candidate  candidate=false when VERSION's images are published. candidate=true and
#       image_tag=<commit> when they are not AND this run is the platform release PR for VERSION (see
#       below). Fails when they are not published and this is anything else: a tree pinning an
#       unreleased version off the release PR is a mistake, and the legs say so instead of testing
#       something else.
# candidate-chart-tags  for release-chart.yml's dry run on the release PR: one `<values key>\t<tag>`
#       line per Alethia image of the chart, the tag its digest is read from (scripts/release/
#       chart-release.sh, IMAGE_TAGS_FILE).
#
# THE RELEASE CANDIDATE. On release-please's platform PR (head RELEASE_PR_BRANCH) the tree already
# names the next version, but no image carries it: release-platform.yml makes every `:<version>` only
# after the PR merges and the tag exists, so a leg that pulled `:<version>` there could never pass, and
# no platform release could ship (#9089). Mature release pipelines test the candidate instead, and the
# candidate here is exactly knowable before the tag: release-platform.sh PROMOTES console,
# console-migrate, runner and docs from the `:<commit>` images deploy-console.yml already pushed for
# an equivalent main commit, by digest, never rebuilding. `release-platform.sh sources` answers which
# commit, by the same first-parent walk `promote` uses, so the legs install the very digests that will
# be tagged `:<version>`. They install them at that commit tag, which deploy-console publishes for
# every image of a run (its `retag-unchanged` job), so one tag names all four; when the walk gives
# different commits (a deploy-console run that did not finish), this fails and says to re-run it.
# console-community is the one image release-platform BUILDS at the tag, so it exists nowhere before:
# the Helm leg builds it from the PR's tree the same way and loads it into kind (selfhost-helm.yml),
# and the chart dry run, which only resolves and renders digests, reads it at the newest published
# release. Every already-released version is still pulled from GHCR at `:<version>`.
#
# Versions are ordered as releases, not as strings: a pre-release sorts BELOW its release
# (v1.0.0-rc.1 < v1.0.0). Plain `sort -V` puts it above, which would make v1.0.0-alpha.4 "newer"
# than v1.0.0 — so the `-` of a pre-release is sorted as `~`, which version sort ranks lowest.
#
# Image presence is asked of GHCR's registry API anonymously: the images are public, and an
# install that needs a token to pull is not the install an operator gets.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
REGISTRY_REPO="alethialabs-io"
# release-please's platform release PR (release-please-config.json, package `deploy`, component
# `platform`): the only branch whose tree may name a version with no published images.
RELEASE_PR_BRANCH="release-please--branches--main--components--platform"
# Overridable for --self-test only.
RELEASE_PLATFORM="${RELEASE_PLATFORM:-$ROOT/scripts/ci/release-platform.sh}"
MANIFEST="${MANIFEST:-$ROOT/.release-please-manifest.json}"
RELEASES="${RELEASES:-$ROOT/deploy/releases.json}"

# image_published IMAGE TAG — succeeds when ghcr.io/alethialabs-io/IMAGE:TAG resolves anonymously.
image_published() {
	if [ -n "${PUBLISHED_STUB:-}" ]; then grep -qx "$1 $2" "$PUBLISHED_STUB"; return; fi
	local token
	token="$(curl -fsS "https://ghcr.io/token?scope=repository:$REGISTRY_REPO/$1:pull" | jq -r '.token // empty')" || return 1
	[ -n "$token" ] || return 1
	curl -fs -o /dev/null -H "Authorization: Bearer $token" \
		-H 'Accept: application/vnd.oci.image.index.v1+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.docker.distribution.manifest.v2+json' \
		"https://ghcr.io/v2/$REGISTRY_REPO/$1/manifests/$2"
}

# release_tags — every v* tag on the remote, one per line, unordered.
release_tags() {
	git ls-remote --tags --refs "https://github.com/${GITHUB_REPOSITORY:-alethialabs-io/alethialabs}.git" 'v*' |
		sed 's|.*refs/tags/||'
}

# vsort [-r] — sort tags on stdin as releases (see the header), uniquely; -r for highest first.
vsort() {
	sed 's/-/~/' | sort -uV ${1:+"$1"} | sed 's/~/-/'
}

# print_tag TAG [PREVIOUS] — the key=value lines for TAG; PREVIOUS empty means "find it".
print_tag() {
	local tag="$1" prev="${2:-}" cand
	case "$tag" in v*) ;; *) echo "not a platform release tag: $tag" >&2; exit 64 ;; esac
	echo "tag=$tag"
	echo "version=${tag#v}"
	if [ -z "$prev" ]; then
		# Every v* tag strictly below this one, highest first.
		for cand in $(release_tags | { cat; echo "$tag"; } | vsort | sed "/^$(printf '%s' "$tag" | sed 's/[.]/\\./g')\$/,\$d" | vsort -r); do
			if image_published console-migrate "${cand#v}"; then
				prev="$cand"
				break
			fi
		done
	fi
	echo "previous=$prev"
	echo "previous_version=${prev#v}"
}

# is_candidate VERSION — succeeds when VERSION is the release candidate: its images are not published,
# this run is the platform release PR, and the release manifest names VERSION for that package. Returns
# 1 when VERSION is published; exits 1 (with the reason) when it is neither.
is_candidate() {
	local v="$1" head="${GITHUB_HEAD_REF:-}" manifest
	if image_published console-migrate "$v"; then return 1; fi
	manifest="$(jq -r '.deploy // empty' "$MANIFEST" 2>/dev/null || true)"
	if [ "$head" = "$RELEASE_PR_BRANCH" ] && [ "$manifest" = "$v" ]; then return 0; fi
	echo "::error::platform release $v has no published images (ghcr.io/$REGISTRY_REPO/console-migrate:$v), and this run is not its release PR (head '${head:-none}', release manifest '${manifest:-none}'). Only the platform release PR ($RELEASE_PR_BRANCH) may name an unreleased version; elsewhere pin a published release." >&2
	exit 1
}

# candidate_tag — the one commit whose `:<commit>` images release-platform.sh would promote to the
# version (release-platform.sh sources, from this checkout's HEAD). Fails, naming each image's commit,
# when the images would come from different commits, and when any image has no honest source.
candidate_tag() {
	local out commits
	# The walk reads up to WALK_DEPTH first-parent commits; a depth-1 checkout has one, and the walk
	# would then report "no image" instead of the real cause.
	if [ "$(git -C "$ROOT" rev-parse --is-shallow-repository)" = true ]; then
		echo "::error::the release candidate is found by walking history, and this checkout is shallow. Check out with fetch-depth: 0 (actions/checkout) in the job that runs this." >&2
		exit 1
	fi
	out="$(SHA="$(git -C "$ROOT" rev-parse HEAD)" IMAGE_PREFIX="ghcr.io/$REGISTRY_REPO" bash "$RELEASE_PLATFORM" sources)" || {
		echo "::error::the release candidate's images cannot be resolved: release-platform.yml would refuse this release too (reason above)." >&2
		exit 1
	}
	commits="$(printf '%s\n' "$out" | cut -f2 | sort -u)"
	if [ "$(printf '%s\n' "$commits" | grep -c .)" -ne 1 ]; then
		echo "::error::the release candidate's images come from different commits, so no one tag names them all. Re-run deploy-console.yml on main's newest commit (it tags every image of a run), then re-run this check:" >&2
		printf '%s\n' "$out" | awk -F'\t' '{ printf "::error::  %s  %s  %s\n", $1, $2, $3 }' >&2
		exit 1
	fi
	printf '%s\n' "$out" | awk -F'\t' '{ printf "candidate image %s: %s (%s)\n", $1, $2, $3 }' >&2
	printf '%s\n' "$commits"
}

# previous_published IMAGE VERSION — the highest v* release below VERSION whose IMAGE is published,
# without the v; nothing when there is none.
previous_published() {
	local tag="v$2" cand
	for cand in $(release_tags | { cat; echo "$tag"; } | vsort | sed "/^$(printf '%s' "$tag" | sed 's/[.]/\\./g')\$/,\$d" | vsort -r); do
		if image_published "$1" "${cand#v}"; then
			printf '%s\n' "${cand#v}"
			return 0
		fi
	done
}

# Hermetic self-test: a stub release-platform.sh, a stub registry (PUBLISHED_STUB) and a stub
# manifest. The exit code is the test.
self_test() {
	local tmp failed=0 self out rc
	self="$ROOT/scripts/ci/$(basename "$0")"
	tmp="$(mktemp -d)"
	trap 'rm -rf "$tmp"' RETURN
	# shellcheck disable=SC2016 # the stub's own text, expanded when it runs
	printf '#!/usr/bin/env bash\n[ "$1" = sources ] || exit 2\ncat "$STUB_SOURCES"\n' >"$tmp/rp.sh"
	echo '{"deploy":"1.0.0-alpha.5"}' >"$tmp/manifest.json"
	echo '{"version":"1.0.0-alpha.5"}' >"$tmp/releases.json"
	echo 'console-migrate 1.0.0-alpha.4' >"$tmp/published"
	printf 'console\tc1\tdC\nconsole-migrate\tc1\tdM\nrunner\tc1\tdR\ndocs\tc1\tdD\n' >"$tmp/same"
	printf 'console\tc1\tdC\nconsole-migrate\tc1\tdM\nrunner\tc0\tdR\ndocs\tc1\tdD\n' >"$tmp/mixed"
	ok() { if [ "$2" = "$3" ]; then echo "  ok   $1"; else echo "  FAIL $1 (got '$2', want '$3')"; sed 's/^/       | /' "$tmp/out"; failed=$((failed + 1)); fi; }
	run() {
		rc=0
		env RELEASE_PLATFORM="$tmp/rp.sh" MANIFEST="$tmp/manifest.json" PUBLISHED_STUB="$tmp/published" \
			STUB_SOURCES="$tmp/same" GITHUB_HEAD_REF="$RELEASE_PR_BRANCH" "$@" >"$tmp/out" 2>&1 || rc=$?
	}
	run bash "$self" candidate 1.0.0-alpha.4
	ok "a published version is not a candidate" "$(grep -x 'candidate=false' "$tmp/out")" "candidate=false"
	run bash "$self" candidate 1.0.0-alpha.5
	ok "the release PR's unpublished version is the candidate" "$rc:$(grep -x 'candidate=true' "$tmp/out")" "0:candidate=true"
	ok "... at the one commit its images come from" "$(grep -x 'image_tag=c1' "$tmp/out")" "image_tag=c1"
	run env STUB_SOURCES="$tmp/mixed" bash "$self" candidate 1.0.0-alpha.5
	ok "images from different commits are refused" "$rc" 1
	run env GITHUB_HEAD_REF=feat/x bash "$self" candidate 1.0.0-alpha.5
	ok "an unpublished version off the release PR is refused" "$rc" 1
	run bash "$self" candidate 1.0.0-alpha.6
	ok "a version the release manifest does not name is refused" "$rc" 1
	run env RELEASES="$tmp/releases.json" bash "$self" tree
	ok "tree: the release PR installs the candidate's commit tag" "$(grep -E '^(version|candidate)=' "$tmp/out" | tr '\n' ' ')" "version=c1 candidate=1.0.0-alpha.5 "
	run env RELEASES="$tmp/releases.json" STUB_SOURCES="$tmp/mixed" bash "$self" tree
	ok "tree: never prints a version when the candidate cannot be resolved" "$rc:$(grep -c '^version=' "$tmp/out")" "1:0"
	printf '#!/usr/bin/env bash\nexit 1\n' >"$tmp/rp-fail.sh"
	run env RELEASE_PLATFORM="$tmp/rp-fail.sh" bash "$self" candidate 1.0.0-alpha.5
	ok "a candidate release-platform would refuse is refused" "$rc" 1
	if [ "$failed" -ne 0 ]; then
		echo "selfhost-release-versions self-test: $failed check(s) failed" >&2
		return 1
	fi
	echo "selfhost-release-versions self-test: all checks passed"
}

case "${1:-}" in
	tree)
		v="$(jq -r '.version' "$RELEASES")"
		if [ "$v" = 0.0.0 ]; then
			echo "version=latest"
		elif is_candidate "$v"; then
			echo "::notice::platform release PR: installing release candidate $v at the commit tag release-platform.yml promotes from (selfhost-release-versions.sh, THE RELEASE CANDIDATE)." >&2
			tag="$(candidate_tag)"
			echo "version=$tag"
			echo "candidate=$v"
		else
			echo "version=$v"
		fi
		;;
	candidate)
		v="${2:?usage: $0 candidate <version>}"
		if is_candidate "$v"; then
			tag="$(candidate_tag)"
			echo "candidate=true"
			echo "image_tag=$tag"
		else
			echo "candidate=false"
		fi
		;;
	candidate-chart-tags)
		v="${2:?usage: $0 candidate-chart-tags <version>}"
		is_candidate "$v" || { echo "$v is published; the chart reads every image at it" >&2; exit 64; }
		tag="$(candidate_tag)"
		prev="$(previous_published console-community "$v")"
		[ -n "$prev" ] || { echo "::error::no platform release below $v has a published console-community image" >&2; exit 1; }
		printf 'console\t%s\nmigrate\t%s\nrunner\t%s\ndocs\t%s\nconsoleCommunity\t%s\n' "$tag" "$tag" "$tag" "$tag" "$prev"
		;;
	--self-test)
		self_test
		;;
	tag)
		print_tag "${2:?usage: $0 tag <tag> [previous]}" "${3:-}"
		;;
	latest)
		for cand in $(release_tags | vsort -r); do
			if image_published console-migrate "${cand#v}"; then
				print_tag "$cand"
				exit 0
			fi
		done
		echo "no v* tag has a published console-migrate image" >&2
		exit 1
		;;
	*)
		echo "usage: $0 tree | tag <tag> [previous] | latest | candidate <version> | candidate-chart-tags <version> | --self-test" >&2
		exit 64
		;;
esac
