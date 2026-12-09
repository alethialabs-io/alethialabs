#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# Verify that an OpenTofu release is the one the OpenTofu project published, not just an intact
# download (#9057, IAC-P1b).
#
#   scripts/verify-opentofu-release.sh --version <v> --dir <d> [--asset <file>]... [--self-test]
#
# Each OpenTofu release ships tofu_<v>_SHA256SUMS with a keyless cosign signature (.sig) and its
# Fulcio certificate (.pem). This script fetches the three into <d> (unless already there), then
# runs `cosign verify-blob` with the identity OpenTofu documents for its release workflow:
#
#   certificate identity  https://github.com/opentofu/opentofu/.github/workflows/release.yml@refs/heads/v<MAJOR.MINOR>
#                         (alpha and beta builds are signed from refs/heads/main)
#   OIDC issuer           https://token.actions.githubusercontent.com
#
# Source: https://opentofu.org/docs/intro/install/standalone/ ("Verify the signature" / cosign).
# Only after the signature verifies is any line of the SUMS file trusted: each --asset is then
# checked against its line there. Any failure exits non-zero, so a RUN that calls this fails the
# image build.
#
# --self-test also flips one byte of a copy of the verified SUMS file and requires cosign to REJECT
# it. It runs only after the genuine file verified, so a rejection there is the signature check
# doing its job, not a network or setup failure. The runner image build runs it every time.
#
# The runner image (apps/runner/Dockerfile.base) runs this at build time for every engine it bakes,
# and ships the same pinned cosign for the runtime download of any other engine
# (packages/core/tofu/download.go). That download applies this identity rule and these two constants
# in Go, so build and run time share one trust root; the compat couplings drift test holds both equal
# to the catalog's `verify` block.
# Requires: bash, curl, cosign on PATH (or $COSIGN), and sha256sum or shasum.

set -euo pipefail

readonly OIDC_ISSUER="https://token.actions.githubusercontent.com"
readonly IDENTITY_PREFIX="https://github.com/opentofu/opentofu/.github/workflows/release.yml@refs/heads/"
COSIGN="${COSIGN:-cosign}"

version=""
dir=""
self_test=0
assets=()

# usage prints the synopsis to stderr and exits 2.
usage() {
  echo "usage: $0 --version <v> --dir <d> [--asset <file>]... [--self-test]" >&2
  exit 2
}

while [ $# -gt 0 ]; do
  case "$1" in
    --version) version="${2:-}"; shift 2 ;;
    --dir) dir="${2:-}"; shift 2 ;;
    --asset) assets+=("${2:-}"); shift 2 ;;
    --self-test) self_test=1; shift ;;
    -h|--help) usage ;;
    *) echo "unknown argument: $1" >&2; usage ;;
  esac
done
[ -n "$version" ] && [ -n "$dir" ] || usage
version="${version#v}"

# The signing identity's branch: v<MAJOR.MINOR> for a release, main for alpha and beta builds.
case "$version" in
  *-alpha*|*-beta*) ref="main" ;;
  *)
    majmin="$(printf '%s' "$version" | sed -nE 's/^([0-9]+\.[0-9]+)\.[0-9]+.*$/\1/p')"
    [ -n "$majmin" ] || { echo "cannot derive MAJOR.MINOR from OpenTofu version '$version'" >&2; exit 2; }
    ref="v${majmin}"
    ;;
esac
identity="${IDENTITY_PREFIX}${ref}"

sums="tofu_${version}_SHA256SUMS"
base="https://github.com/opentofu/opentofu/releases/download/v${version}"
mkdir -p "$dir"

# fetch downloads one release asset into $dir unless it is already there.
fetch() {
  [ -s "$dir/$1" ] && return 0
  curl -fsSL --retry 5 --retry-all-errors --retry-delay 5 "$base/$1" -o "$dir/$1"
}

# sha256_of prints the sha256 of a file with whichever tool the host has.
sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | awk '{print $1}'
  else shasum -a 256 "$1" | awk '{print $1}'; fi
}

# verify_sums runs cosign against the given SUMS file with the release's .sig and .pem.
verify_sums() {
  "$COSIGN" verify-blob \
    --certificate-identity "$identity" \
    --certificate-oidc-issuer "$OIDC_ISSUER" \
    --signature "$dir/$sums.sig" \
    --certificate "$dir/$sums.pem" \
    "$1"
}

fetch "$sums"
fetch "$sums.sig"
fetch "$sums.pem"

echo "verifying $sums: identity=$identity issuer=$OIDC_ISSUER"
if ! verify_sums "$dir/$sums"; then
  echo "OpenTofu $version: SHA256SUMS signature did NOT verify — refusing to trust it" >&2
  exit 1
fi

if [ "$self_test" = 1 ]; then
  tampered="$(mktemp)"
  # Flip the first checksum's first hex digit: the smallest change that still parses as a SUMS file.
  awk 'NR==1 { c = substr($0,1,1); r = (c == "0") ? "1" : "0"; $0 = r substr($0,2) } { print }' \
    "$dir/$sums" > "$tampered"
  if cmp -s "$tampered" "$dir/$sums"; then echo "self-test: tampering changed nothing" >&2; exit 1; fi
  if verify_sums "$tampered" >/dev/null 2>&1; then
    rm -f "$tampered"
    echo "self-test FAILED: cosign accepted a tampered SUMS file" >&2
    exit 1
  fi
  rm -f "$tampered"
  echo "self-test: a tampered SUMS file is rejected"
fi

for asset in ${assets[@]+"${assets[@]}"}; do
  name="$(basename "$asset")"
  want="$(awk -v n="$name" '$2 == n || $2 == "*" n { print $1 }' "$dir/$sums")"
  [ -n "$want" ] || { echo "$name is not listed in the signed $sums" >&2; exit 1; }
  got="$(sha256_of "$asset")"
  if [ "$got" != "$want" ]; then
    echo "$name: sha256 $got does not match the signed $sums ($want)" >&2
    exit 1
  fi
  echo "$name: matches the signed $sums"
done
