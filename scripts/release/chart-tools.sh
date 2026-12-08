#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# chart-tools.sh — install what scripts/release/chart-release.sh needs beyond the runner image, for
# .github/workflows/release-chart.yml: Trivy (the vulnerability gate) and skopeo (the digest-preserving
# mirror copy). Helm comes from azure/setup-helm; yq, jq and docker are on ubuntu-latest.
#
# Trivy is installed from a PINNED release asset checked against that release's checksums file, the way
# .github/actions/iac-checks does it and for the same reasons (#8399): no moving install script, no
# action whose sub-version tags get deleted. Bump TRIVY_VERSION together with iac-checks, only to a
# non-prerelease release published at least 7 days earlier.
set -euo pipefail

TRIVY_VERSION="${TRIVY_VERSION:-0.76.2}"

# install_trivy: the pinned Trivy, verified against its checksums file.
install_trivy() {
  if command -v trivy >/dev/null 2>&1 && trivy --version 2>/dev/null | grep -q "Version: ${TRIVY_VERSION}\$"; then
    return 0
  fi
  local tmp asset sums base attempt
  tmp="$(mktemp -d)"
  asset="trivy_${TRIVY_VERSION}_Linux-64bit.tar.gz"
  sums="trivy_${TRIVY_VERSION}_checksums.txt"
  base="https://github.com/aquasecurity/trivy/releases/download/v${TRIVY_VERSION}"
  dl() { curl -fsSL --retry 5 --retry-all-errors --retry-delay 3 --connect-timeout 20 "$@"; }
  for attempt in 1 2 3 4 5; do
    if dl -o "$tmp/$asset" "$base/$asset" && dl -o "$tmp/$sums" "$base/$sums"; then break; fi
    [ "$attempt" = 5 ] && { echo "::error::Trivy download failed after 5 attempts"; exit 1; }
    sleep $((attempt * 3))
  done
  (cd "$tmp" && grep " ${asset}\$" "$sums" | sha256sum -c -)
  tar -xzf "$tmp/$asset" -C "$tmp" trivy
  sudo install -m 0755 "$tmp/trivy" /usr/local/bin/trivy
  trivy --version
}

# install_skopeo: skopeo from the distribution (it is on the ubuntu-latest image today; this covers an
# image that drops it).
install_skopeo() {
  command -v skopeo >/dev/null 2>&1 || { sudo apt-get update -qq && sudo apt-get install -y -qq skopeo; }
  skopeo --version
}

install_trivy
install_skopeo
