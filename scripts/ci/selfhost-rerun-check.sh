#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# Install CI: a second run of the installer on an installed instance changes nothing. Used by leg
# L2 (.github/workflows/selfhost-compose.yml).
#
#   scripts/ci/selfhost-rerun-check.sh local          # the same arguments selfhost-install.sh took
#
# "Changes nothing" is measured, not read from compose's output: every container keeps its id, and
# every long-running service (restart policy other than `no`) keeps its start time. The one-shots
# (preflight, migrate) may run again — `up` runs them on every start, by design — but must not be
# recreated. .env must be byte-identical: a re-run fills only MISSING secrets.
#
# Env: ALETHIA_DIR (default /opt/alethia), ALETHIA_VERSION (as for selfhost-install.sh).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
# shellcheck source=scripts/ci/selfhost-lib.sh
. "$ROOT/scripts/ci/selfhost-lib.sh"

ALETHIA_DIR="${ALETHIA_DIR:-/opt/alethia}"

# snapshot — one line per container: name, id, and the start time of a long-running one.
snapshot() {
	sudo docker ps -aq --filter "label=com.docker.compose.project=$SELFHOST_PROJECT" |
		xargs -r sudo docker inspect -f '{{.Name}} {{.Id}} {{.HostConfig.RestartPolicy.Name}} {{.State.StartedAt}}' |
		awk '{ if ($3 == "no") print $1, $2; else print $1, $2, $4 }' | sort
}

before="$(snapshot)"
env_before="$(sudo sha256sum "$ALETHIA_DIR/.env" | awk '{print $1}')"
[ -n "$before" ] || ci_fail "no containers in project $SELFHOST_PROJECT — install first"

ci_log "re-running the installer"
bash "$ROOT/scripts/ci/selfhost-install.sh" "$@"

after="$(snapshot)"
env_after="$(sudo sha256sum "$ALETHIA_DIR/.env" | awk '{print $1}')"
if [ "$before" != "$after" ]; then
	echo "before:"; printf '%s\n' "$before"
	echo "after:"; printf '%s\n' "$after"
	ci_fail "the second installer run recreated or restarted a container (diff above)"
fi
[ "$env_before" = "$env_after" ] || ci_fail "the second installer run changed .env"
ci_pass "the second installer run changed nothing: same containers, same start times, same .env"
