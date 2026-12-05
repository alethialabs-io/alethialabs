#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# Install CI: assert a running self-hosted instance is what an operator was promised. Used by the
# compose legs L2 (.github/workflows/selfhost-compose.yml) and L3 (selfhost-release.yml).
#
#   scripts/ci/selfhost-assert.sh [--max-restarts N] [--skip-mcp]
#
# Asserts, in order:
#   1. /api/health answers 200 through Caddy (readiness: the database is reachable) within
#      HEALTH_TIMEOUT seconds (default 420; a first start pulls nothing here, it boots and migrates).
#   2. The bundled runner is ONLINE — a `runners` row with status ONLINE and a heartbeat in the last
#      two minutes — within RUNNER_TIMEOUT seconds of the console being healthy (default 120).
#   3. The MCP OAuth discovery chain resolves (scripts/check-mcp-discovery.sh), unless --skip-mcp.
#   4. No container restarted more than N times (default 0), no one-shot exited non-zero, and every
#      long-running service is running.
#
# Env: ALETHIA_DIR (default /opt/alethia), BASE_URL (default http://localhost), RUNNER_SINCE (a UTC
#      time, YYYY-MM-DDTHH:MM:SSZ: only a heartbeat after it counts — after a restore or an upgrade
#      the table holds the previous runner's recent heartbeats, which prove nothing about this one).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
# shellcheck source=scripts/ci/selfhost-lib.sh
. "$ROOT/scripts/ci/selfhost-lib.sh"

ALETHIA_DIR="${ALETHIA_DIR:-/opt/alethia}"
BASE_URL="${BASE_URL:-http://localhost}"
HEALTH_TIMEOUT="${HEALTH_TIMEOUT:-420}"
RUNNER_TIMEOUT="${RUNNER_TIMEOUT:-120}"
MAX_RESTARTS=0
MCP=1
while [ $# -gt 0 ]; do
	case "$1" in
		--max-restarts) MAX_RESTARTS="${2:?}"; shift 2 ;;
		--skip-mcp) MCP=0; shift ;;
		*) echo "usage: $0 [--max-restarts N] [--skip-mcp]" >&2; exit 64 ;;
	esac
done

mask_instance_secrets "$ALETHIA_DIR"
trap diagnostics_on_failure EXIT

ci_log "1. console health through Caddy ($BASE_URL/api/health, up to ${HEALTH_TIMEOUT}s)"
waited=0
until curl -fs -o /dev/null "$BASE_URL/api/health"; do
	[ "$waited" -lt "$HEALTH_TIMEOUT" ] || ci_fail "/api/health did not answer 200 within ${HEALTH_TIMEOUT}s"
	sleep 5
	waited=$((waited + 5))
done
ci_pass "/api/health 200 after ${waited}s"

ci_log "2. the bundled runner is online (up to ${RUNNER_TIMEOUT}s)"
waited=0
since="now() - interval '2 minutes'"
if [ -n "${RUNNER_SINCE:-}" ]; then
	[[ "$RUNNER_SINCE" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$ ]] || ci_fail "RUNNER_SINCE is not YYYY-MM-DDTHH:MM:SSZ: $RUNNER_SINCE"
	since="greatest($since, timestamptz '$RUNNER_SINCE')"
fi
online_sql="SELECT count(*) FROM runners WHERE status = 'ONLINE' AND last_heartbeat > $since"
until [ "$(psql_query "$ALETHIA_DIR" "$online_sql" 2>/dev/null || echo 0)" -ge 1 ]; do
	[ "$waited" -lt "$RUNNER_TIMEOUT" ] || ci_fail "no runner was ONLINE within ${RUNNER_TIMEOUT}s of the console being healthy"
	sleep 5
	waited=$((waited + 5))
done
ci_pass "a runner is ONLINE after ${waited}s"

if [ "$MCP" -eq 1 ]; then
	ci_log "3. MCP OAuth discovery chain"
	bash "$ROOT/scripts/check-mcp-discovery.sh" "$BASE_URL" || ci_fail "the MCP discovery chain is broken"
fi

ci_log "4. restarts and exits (at most $MAX_RESTARTS restart(s) per container)"
bad=0
while read -r name restarts status code policy; do
	[ -n "$name" ] || continue
	printf '  %-40s restarts=%s status=%s exit=%s restart=%s\n' "$name" "$restarts" "$status" "$code" "$policy"
	if [ "$restarts" -gt "$MAX_RESTARTS" ]; then
		echo "  ✗ $name restarted $restarts time(s)"
		bad=1
	fi
	if [ "$policy" = no ]; then
		# A one-shot (preflight, migrate): it must have finished cleanly, or still be running.
		if [ "$status" = exited ] && [ "$code" != 0 ]; then
			echo "  ✗ the one-shot $name exited $code"
			bad=1
		fi
	elif [ "$status" != running ]; then
		echo "  ✗ $name is $status, not running"
		bad=1
	fi
done < <(sudo docker ps -aq --filter "label=com.docker.compose.project=$SELFHOST_PROJECT" |
	xargs -r sudo docker inspect -f '{{.Name}} {{.RestartCount}} {{.State.Status}} {{.State.ExitCode}} {{.HostConfig.RestartPolicy.Name}}')
[ "$bad" -eq 0 ] || ci_fail "a container restarted, failed or stopped (above)"
ci_pass "no restarts beyond $MAX_RESTARTS, no failed one-shot, every service running"
