#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# Install CI, leg L3: upgrade from the previous platform release, the way the docs tell an operator
# to — re-run the installer at the new release with ALETHIA_VERSION set. Used by
# .github/workflows/selfhost-release.yml. CI only.
#
#   scripts/ci/selfhost-upgrade.sh <previous-tag> <previous-version> <tag> <version>
#
# Installs <previous-tag> with `curl | sh`, asserts it, writes a probe row, then runs the installer
# of <tag> over it. The upgraded instance must be healthy with a runner online and no container
# restarted more than once, run every Alethia image at <version>, and still hold the probe row:
# `migrate` moved the schema forward without losing data.
#
# Env: ALETHIA_DIR (default /opt/alethia).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
# shellcheck source=scripts/ci/selfhost-lib.sh
. "$ROOT/scripts/ci/selfhost-lib.sh"

PREV_TAG="${1:?usage: $0 <previous-tag> <previous-version> <tag> <version>}"
PREV_VERSION="${2:?}"
TAG="${3:?}"
VERSION="${4:?}"
ALETHIA_DIR="${ALETHIA_DIR:-/opt/alethia}"
trap diagnostics_on_failure EXIT

ci_log "install the previous release, $PREV_TAG"
# The previous release is installed WITH an ACME email. Up to v1.0.0-alpha.4 the self-host Caddyfile
# wrote `email {$ALETHIA_ACME_EMAIL}` unquoted, so an install without one left `email` with no argument,
# Caddy refused the whole file and nothing was served (fixed for later releases by #8890). An operator
# on such a release could only have a working instance by setting one, so that is the instance this
# leg upgrades. The address is never contacted: without DOMAIN Caddy serves :80 and requests no
# certificate. `.env` keeps the value through the upgrade; the current Caddyfile accepts it either way.
ACME_EMAIL="selfhost-ci@example.com" ALETHIA_VERSION="$PREV_VERSION" \
	bash "$ROOT/scripts/ci/selfhost-install.sh" tag "$PREV_TAG"
bash "$ROOT/scripts/ci/selfhost-assert.sh" --max-restarts 1 --skip-mcp

marker="$(openssl rand -hex 8)"
psql_query "$ALETHIA_DIR" "CREATE TABLE IF NOT EXISTS ci_upgrade_probe (v text PRIMARY KEY); INSERT INTO ci_upgrade_probe VALUES ('$marker')" >/dev/null

ci_log "upgrade to $TAG"
since="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
ALETHIA_VERSION="$VERSION" bash "$ROOT/scripts/ci/selfhost-install.sh" tag "$TAG"
RUNNER_SINCE="$since" bash "$ROOT/scripts/ci/selfhost-assert.sh" --max-restarts 1

[ "$(env_value "$ALETHIA_DIR" ALETHIA_VERSION)" = "$VERSION" ] || ci_fail ".env does not pin ALETHIA_VERSION=$VERSION after the upgrade"
stale="$(sudo docker ps --filter "label=com.docker.compose.project=$SELFHOST_PROJECT" --format '{{.Image}}' |
	grep '^ghcr.io/alethialabs-io/' | grep -v ":$VERSION\$" || true)"
[ -z "$stale" ] || ci_fail "containers still run another release's image: $stale"
[ "$(psql_query "$ALETHIA_DIR" "SELECT count(*) FROM ci_upgrade_probe WHERE v = '$marker'")" = 1 ] ||
	ci_fail "the probe row did not survive the upgrade"
ci_pass "upgraded $PREV_TAG → $TAG: healthy, runner online, every image at $VERSION, data kept"
