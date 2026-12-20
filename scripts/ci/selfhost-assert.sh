#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# Install CI: assert a running self-hosted instance is what an operator was promised. Used by the
# compose legs L2 (.github/workflows/selfhost-compose.yml) and L3 (selfhost-release.yml), and by the
# Helm leg L4 (selfhost-helm.yml) through --kubernetes: the same four assertions, one script, with
# only the way each one reaches the instance swapped (editions spec H9 §1.4 items 2 and 6).
#
#   scripts/ci/selfhost-assert.sh [--kubernetes] [--max-restarts N] [--skip-mcp]
#
# The two targets:
#   compose     (default) the instance in ALETHIA_DIR: health through Caddy, SQL through
#               `docker exec` into its postgres container, the restart check from `docker inspect`.
#   kubernetes  a release of deploy/helm/alethia (NAMESPACE, RELEASE; scripts/ci/selfhost-helm-lib.sh):
#               health through a port-forward to the console Service (BASE_URL defaults to URL,
#               http://localhost:3000, the chart's `url`), SQL through `kubectl exec` into its Postgres
#               pod, the restart check over every container of the release's pods (a Job's pods and
#               init containers are the one-shots).
#
# Asserts, in order:
#   1. /api/health answers 200 (readiness: the database is reachable) within HEALTH_TIMEOUT seconds
#      (default 420; a first start pulls nothing here, it boots and migrates).
#   2. The bundled runner is ONLINE — a `runners` row with status ONLINE and a heartbeat in the last
#      two minutes — within RUNNER_TIMEOUT seconds of the console being healthy (default 120).
#   3. The MCP OAuth discovery chain resolves (scripts/check-mcp-discovery.sh), unless --skip-mcp.
#   4. No container restarted more than N times (default 0), no one-shot exited non-zero, and every
#      long-running service is running.
#
# Env: ALETHIA_DIR (default /opt/alethia; compose), BASE_URL (default http://localhost for compose, URL
#      for kubernetes), NAMESPACE and RELEASE (kubernetes; see selfhost-helm-lib.sh), RUNNER_SINCE (a UTC
#      time, YYYY-MM-DDTHH:MM:SSZ: only a heartbeat after it counts — after a restore or an upgrade
#      the table holds the previous runner's recent heartbeats, which prove nothing about this one),
#      CONNECT_TO (a curl --connect-to value, HOST:PORT:CONNECT_HOST:CONNECT_PORT: the health check
#      connects there instead of to BASE_URL's own address, while the URL, and so the TLS name the
#      certificate is verified against, stays BASE_URL. The one-click legs run this ON the VM against
#      https://<its public IP>, and a VM cannot always reach its own public address: an Azure VM's
#      request to it never answered in one-click Azure run 50607654757 (#9289), while the same request
#      from EC2 did. So there the check goes to 127.0.0.1:443, still through Caddy and its certificate
#      for the IP, and the public path is proved from outside the VM instead. Not applied to the MCP
#      check, so it requires --skip-mcp).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
# shellcheck source=scripts/ci/selfhost-lib.sh
. "$ROOT/scripts/ci/selfhost-lib.sh"

ALETHIA_DIR="${ALETHIA_DIR:-/opt/alethia}"
BASE_URL_GIVEN="${BASE_URL:-}"
BASE_URL="${BASE_URL:-http://localhost}"
HEALTH_TIMEOUT="${HEALTH_TIMEOUT:-420}"
RUNNER_TIMEOUT="${RUNNER_TIMEOUT:-120}"
MAX_RESTARTS=0
MCP=1
TARGET=compose
while [ $# -gt 0 ]; do
	case "$1" in
		--kubernetes) TARGET=kubernetes; shift ;;
		--max-restarts) MAX_RESTARTS="${2:?}"; shift 2 ;;
		--skip-mcp) MCP=0; shift ;;
		*) echo "usage: $0 [--kubernetes] [--max-restarts N] [--skip-mcp]" >&2; exit 64 ;;
	esac
done

# The adapter: how each assertion reaches the instance. Everything below it is target-blind.
if [ "$TARGET" = kubernetes ]; then
	# shellcheck source=scripts/ci/selfhost-helm-lib.sh
	. "$ROOT/scripts/ci/selfhost-helm-lib.sh"
	BASE_URL="${BASE_URL_GIVEN:-$URL}"
	VIA="a port-forward to svc/$FULLNAME-console"
	target_reach() { k8s_console_port_forward; }
	target_sql() { k8s_psql "$1"; }
	target_containers() { k8s_workloads; }
	k8s_mask
	trap k8s_diagnostics_on_failure EXIT
else
	VIA="Caddy"
	target_reach() { :; }
	target_sql() { psql_query "$ALETHIA_DIR" "$1"; }
	target_containers() {
		sudo docker ps -aq --filter "label=com.docker.compose.project=$SELFHOST_PROJECT" |
			xargs -r sudo docker inspect -f '{{.Name}} {{.RestartCount}} {{.State.Status}} {{.State.ExitCode}} {{.HostConfig.RestartPolicy.Name}}'
	}
	mask_instance_secrets "$ALETHIA_DIR"
	trap diagnostics_on_failure EXIT
fi

health_curl=(curl -fs -o /dev/null)
if [ -n "${CONNECT_TO:-}" ]; then
	[ "$MCP" -eq 0 ] || ci_fail "CONNECT_TO is applied to the health check only; the MCP check would still use BASE_URL's own address, so pass --skip-mcp and prove MCP from where that address is reachable"
	[[ "$CONNECT_TO" =~ ^[0-9A-Za-z.-]*:[0-9]*:[0-9A-Za-z.-]+:[0-9]+$ ]] || ci_fail "CONNECT_TO is not HOST:PORT:CONNECT_HOST:CONNECT_PORT: $CONNECT_TO"
	health_curl+=(--connect-to "$CONNECT_TO")
	VIA="$VIA, connecting to ${CONNECT_TO#*:*:}"
fi

ci_log "1. console health through $VIA ($BASE_URL/api/health, up to ${HEALTH_TIMEOUT}s)"
waited=0
until target_reach && "${health_curl[@]}" "$BASE_URL/api/health"; do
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
until [ "$(target_sql "$online_sql" 2>/dev/null || echo 0)" -ge 1 ]; do
	[ "$waited" -lt "$RUNNER_TIMEOUT" ] || ci_fail "no runner was ONLINE within ${RUNNER_TIMEOUT}s of the console being healthy"
	sleep 5
	waited=$((waited + 5))
done
ci_pass "a runner is ONLINE after ${waited}s"

if [ "$MCP" -eq 1 ]; then
	ci_log "3. MCP OAuth discovery chain"
	target_reach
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
done < <(target_containers)
[ "$bad" -eq 0 ] || ci_fail "a container restarted, failed or stopped (above)"
ci_pass "no restarts beyond $MAX_RESTARTS, no failed one-shot, every service running"
