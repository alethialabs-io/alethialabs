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
#
# tree  version=<deploy/releases.json's version>, or `latest` while it is 0.0.0 (no platform
#       release cut from this tree yet: on dev, release-please writes the file only on main).
# tag   tag, version (the tag without its v) and previous / previous_version: the given previous
#       tag, else the highest `v*` tag below this one, by version sort, whose console-migrate image
#       is published. Empty when there is none, and the upgrade job then says so and skips.
# latest the same lines for the highest `v*` tag whose console-migrate image is published: the
#       release an operator following the docs installs today (selfhost-nightly.yml's weekly run).
#       Fails when no tag has published images.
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

# image_published IMAGE TAG — succeeds when ghcr.io/alethialabs-io/IMAGE:TAG resolves anonymously.
image_published() {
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

case "${1:-}" in
	tree)
		v="$(jq -r '.version' "$ROOT/deploy/releases.json")"
		[ "$v" != 0.0.0 ] || v=latest
		echo "version=$v"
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
		echo "usage: $0 tree | tag <tag> [previous] | latest" >&2
		exit 64
		;;
esac
