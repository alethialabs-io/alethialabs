#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# Install CI, leg L4: install the Helm chart (deploy/helm/alethia) on the kind cluster the workflow
# made, then assert the console is healthy and the bundled runner online. Used by
# .github/workflows/selfhost-helm.yml. CI only: it needs kubectl pointed at a throwaway cluster.
#
#   scripts/ci/selfhost-helm.sh <image-tag>
#
# The chart is experimental at beta (the editions spec): this leg is how lane H8 proves its
# minimum, and it is what keeps the chart honest afterwards. Every instance secret is generated per
# run from deploy/selfhost/secrets.manifest, exactly as the compose installer does, into a values
# file only this user can read. None is printed, and each is masked in the Actions log.
#
# Env: RELEASE (default ci) · NAMESPACE (default alethia) · HELM_TIMEOUT (default 15m) ·
#      HEALTH_TIMEOUT (seconds, default 300) · RUNNER_TIMEOUT (seconds, default 120)
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"
# shellcheck source=scripts/ci/selfhost-lib.sh
. scripts/ci/selfhost-lib.sh
# shellcheck source=deploy/selfhost/secrets.sh
. deploy/selfhost/secrets.sh

TAG="${1:?usage: $0 <image-tag>}"
RELEASE="${RELEASE:-ci}"
NAMESPACE="${NAMESPACE:-alethia}"
HELM_TIMEOUT="${HELM_TIMEOUT:-15m}"
HEALTH_TIMEOUT="${HEALTH_TIMEOUT:-300}"
RUNNER_TIMEOUT="${RUNNER_TIMEOUT:-120}"
FULLNAME="$RELEASE-alethia"
CHART="deploy/helm/alethia"

diagnostics() {
	local rc=$?
	if [ "$rc" -ne 0 ]; then
		ci_log "diagnostics"
		kubectl -n "$NAMESPACE" get pods -o wide || true
		kubectl -n "$NAMESPACE" get events --sort-by=.lastTimestamp | tail -n 40 || true
		local pod
		for pod in $(kubectl -n "$NAMESPACE" get pods -o name 2>/dev/null); do
			ci_log "diagnostics: $pod"
			kubectl -n "$NAMESPACE" logs "$pod" --all-containers --tail 80 || true
		done
	fi
	[ -z "${PF_PID:-}" ] || kill "$PF_PID" 2>/dev/null || true
	rm -f "${VALUES:-}"
	return "$rc"
}
trap diagnostics EXIT

ci_log "generating the instance secrets"
umask 077
VALUES="$(mktemp)"
declare -A S
for name in $(manifest_secrets required); do
	S[$name]="$(generate_secret "$name")"
	[ -z "${GITHUB_ACTIONS:-}" ] || printf '::add-mask::%s\n' "${S[$name]}"
done
{
	printf 'image:\n  tag: "%s"\n' "$TAG"
	printf 'ingress:\n  enabled: false\n'
	printf 'postgres:\n  password: "%s"\n  appPassword: "%s"\n' "${S[ALETHIA_DB_PASSWORD]}" "${S[ALETHIA_APP_DB_PASSWORD]}"
	printf 'objectStore:\n  accessKey: "%s"\n  secretKey: "%s"\n' "${S[ALETHIA_STORAGE_ACCESS_KEY_ID]}" "${S[ALETHIA_STORAGE_SECRET_ACCESS_KEY]}"
	printf 'secrets:\n  cliJwtSecret: "%s"\n  betterAuthSecret: "%s"\n  extraEnv:\n' "${S[CLI_JWT_SECRET]}" "${S[BETTER_AUTH_SECRET]}"
	printf '    BETTER_AUTH_URL: "http://localhost:3000"\n'
	printf '    NEXT_PUBLIC_APP_URL: "http://localhost:3000"\n'
	for name in "${!S[@]}"; do
		case "$name" in
			# Set through their own chart values above, or not used by the chart (no OpenFGA).
			ALETHIA_DB_PASSWORD | ALETHIA_APP_DB_PASSWORD | CLI_JWT_SECRET | BETTER_AUTH_SECRET | OPENFGA_DB_PASSWORD) ;;
			*) printf '    %s: "%s"\n' "$name" "${S[$name]}" ;;
		esac
	done
} >"$VALUES"
unset S

ci_log "helm install $RELEASE ($CHART at image tag $TAG)"
helm install "$RELEASE" "$CHART" --namespace "$NAMESPACE" --create-namespace \
	-f "$VALUES" --wait --timeout "$HELM_TIMEOUT"
rm -f "$VALUES"
kubectl -n "$NAMESPACE" get pods -o wide

ci_log "console health (port-forward, up to ${HEALTH_TIMEOUT}s)"
kubectl -n "$NAMESPACE" port-forward "svc/$FULLNAME-console" 3000:3000 >/dev/null 2>&1 &
PF_PID=$!
waited=0
until curl -fs -o /dev/null http://localhost:3000/api/health; do
	[ "$waited" -lt "$HEALTH_TIMEOUT" ] || ci_fail "/api/health did not answer 200 within ${HEALTH_TIMEOUT}s"
	sleep 5
	waited=$((waited + 5))
done
ci_pass "/api/health 200 after ${waited}s"

ci_log "the bundled runner is online (up to ${RUNNER_TIMEOUT}s)"
online_sql="SELECT count(*) FROM runners WHERE status = 'ONLINE' AND last_heartbeat > now() - interval '2 minutes'"
waited=0
until [ "$(kubectl -n "$NAMESPACE" exec "statefulset/$FULLNAME-postgres" -- \
	psql -X -q -tA -U alethia -d alethia -c "$online_sql" 2>/dev/null || echo 0)" -ge 1 ]; do
	[ "$waited" -lt "$RUNNER_TIMEOUT" ] || ci_fail "no runner was ONLINE within ${RUNNER_TIMEOUT}s of the console being healthy"
	sleep 5
	waited=$((waited + 5))
done
ci_pass "a runner is ONLINE after ${waited}s"

ci_log "restarts (reported)"
kubectl -n "$NAMESPACE" get pods -o jsonpath='{range .items[*]}{.metadata.name}{" restarts="}{range .status.containerStatuses[*]}{.restartCount}{" "}{end}{"\n"}{end}'
ci_pass "the chart installs, the console is healthy and the runner online"
