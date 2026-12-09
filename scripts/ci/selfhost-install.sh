#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# Install CI: run the self-host installer the way an operator does, on a throwaway GitHub-hosted
# runner. Used by .github/workflows/selfhost-compose.yml (leg L2) and selfhost-release.yml (L3).
# CI only — it installs into a root-owned directory with sudo, as install.sh does on a VM.
#
#   scripts/ci/selfhost-install.sh local            # this checkout's deploy/install.sh and tree
#   scripts/ci/selfhost-install.sh tag v1.2.3       # curl | sh of the installer AT that tag
#
# Env: ALETHIA_DIR      where the instance lives (default /opt/alethia)
#      ALETHIA_VERSION  the image tag every Alethia service runs (required)
#      ACME_EMAIL       passed to the installer as an operator would (optional; see selfhost-upgrade.sh)
#
# `local` serves this checkout to the installer as its repository (REPO_URL=file://…, a branch
# made at HEAD), so a pull request's own installer, overlay and scripts are what get installed.
# `tag` fetches the installer from raw.githubusercontent.com at the tag and lets it clone the tag
# from GitHub: exactly the published `curl | sh` path.
#
# After the installer, the instance's public origin is set to http://localhost — where this runner
# reaches Caddy — because an install without DOMAIN keeps .env.example's development origin, and
# the MCP discovery chain advertises that origin. Running this again is the installer's idempotent
# re-run (selfhost-rerun-check.sh measures that it changes nothing).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
# shellcheck source=scripts/ci/selfhost-lib.sh
. "$ROOT/scripts/ci/selfhost-lib.sh"

ALETHIA_DIR="${ALETHIA_DIR:-/opt/alethia}"
: "${ALETHIA_VERSION:?ALETHIA_VERSION is required}"
CI_ORIGIN="http://localhost"
CI_BRANCH="selfhost-ci"

mode="${1:-}"
case "$mode" in
	local)
		# The checkout is shallow and detached; a branch at HEAD is what install.sh can clone.
		git -C "$ROOT" branch -f "$CI_BRANCH" HEAD
		# install.sh runs git as root against a checkout the runner user owns.
		sudo git config --system --add safe.directory '*'
		ci_log "installer: this checkout (HEAD $(git -C "$ROOT" rev-parse --short HEAD)), ALETHIA_VERSION=$ALETHIA_VERSION"
		sudo env REPO_URL="file://$ROOT" REF="$CI_BRANCH" ALETHIA_DIR="$ALETHIA_DIR" \
			ALETHIA_VERSION="$ALETHIA_VERSION" ACME_EMAIL="${ACME_EMAIL:-}" sh "$ROOT/deploy/install.sh"
		;;
	tag)
		tag="${2:?usage: selfhost-install.sh tag <tag>}"
		repo="${GITHUB_REPOSITORY:-alethialabs-io/alethialabs}"
		ci_log "installer: curl | sh at $tag, ALETHIA_VERSION=$ALETHIA_VERSION"
		curl -fsSL "https://raw.githubusercontent.com/$repo/$tag/deploy/install.sh" |
			sudo env REPO_URL="https://github.com/$repo.git" REF="$tag" ALETHIA_DIR="$ALETHIA_DIR" \
				ALETHIA_VERSION="$ALETHIA_VERSION" ACME_EMAIL="${ACME_EMAIL:-}" sh
		;;
	*)
		echo "usage: $0 local | tag <tag>" >&2
		exit 64
		;;
esac

mask_instance_secrets "$ALETHIA_DIR"

if [ "$(env_value "$ALETHIA_DIR" BETTER_AUTH_URL)" != "$CI_ORIGIN" ] ||
	[ "$(env_value "$ALETHIA_DIR" NEXT_PUBLIC_APP_URL)" != "$CI_ORIGIN" ]; then
	ci_log "setting the instance origin to $CI_ORIGIN (where this runner reaches Caddy)"
	(
		cd "$ALETHIA_DIR"
		SUDO=sudo
		export SUDO
		# shellcheck source=deploy/selfhost/secrets.sh
		. deploy/selfhost/secrets.sh
		env_set BETTER_AUTH_URL "$CI_ORIGIN" .env
		env_set NEXT_PUBLIC_APP_URL "$CI_ORIGIN" .env
		sudo docker compose -f docker-compose.yml -f deploy/selfhost/docker-compose.selfhost.yml up -d --remove-orphans
	)
fi
ci_pass "installed into $ALETHIA_DIR at ALETHIA_VERSION=$ALETHIA_VERSION"
