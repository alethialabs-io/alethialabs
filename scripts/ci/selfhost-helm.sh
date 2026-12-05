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
# minimum, and it is what keeps the chart honest afterwards. It installs the way values.yaml tells an
# operator to: every `required` instance secret is generated per run from
# deploy/selfhost/secrets.manifest (fill_required_secrets, as the compose installer does) into an env
# file only this user can read, loaded into one Kubernetes Secret, and named by
# secrets.existingSecret — the chart never takes a secret as a value. None is printed, and each is
# masked in the Actions log.
#
# <image-tag> is one release tag for every Alethia image. Empty installs the chart's appVersion, the
# chart's own default; `latest` is refused by the chart.
#
# Env: URL (default http://localhost:3000, the port-forward below) · SECRET (default alethia-instance) ·
#      RELEASE (default ci) · NAMESPACE (default alethia) · HELM_TIMEOUT (default 15m) ·
#      HEALTH_TIMEOUT (seconds, default 300) · RUNNER_TIMEOUT (seconds, default 120)
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"
# shellcheck source=scripts/ci/selfhost-lib.sh
. scripts/ci/selfhost-lib.sh
# shellcheck source=deploy/selfhost/secrets.sh
. deploy/selfhost/secrets.sh

TAG="${1-}"
URL="${URL:-http://localhost:3000}"
SECRET="${SECRET:-alethia-instance}"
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
			# State, last termination (exit code, reason) and probe failures.
			kubectl -n "$NAMESPACE" describe "$pod" | sed -n '/^Init Containers:/,/^Conditions:/p' || true
			# A Go service that dies through glog.Fatal prints one F-line and then every goroutine's
			# stack, so a plain tail shows only stacks. Print the log levels first, then the tail.
			ci_log "diagnostics: $pod — warning, error and fatal lines (this and the previous container)"
			{
				kubectl -n "$NAMESPACE" logs "$pod" --all-containers --previous 2>/dev/null || true
				kubectl -n "$NAMESPACE" logs "$pod" --all-containers 2>/dev/null || true
			} | grep -E '^[WEF][0-9]{4} |panic|[Ff]atal|level=(error|ERROR)|"level":"(error|ERROR)"' | tail -n 40 || true
			ci_log "diagnostics: $pod — log tail"
			kubectl -n "$NAMESPACE" logs "$pod" --all-containers --tail 80 | grep -vE '^(goroutine |	|created by |$)' | tail -n 60 || true
		done
	fi
	[ -z "${PF_PID:-}" ] || kill "$PF_PID" 2>/dev/null || true
	rm -f "${SECRETS_ENV:-}"
	return "$rc"
}
trap diagnostics EXIT

ci_log "generating the instance secrets into the Secret $SECRET"
umask 077
SECRETS_ENV="$(mktemp)"
fill_required_secrets "$SECRETS_ENV" >/dev/null
if [ -n "${GITHUB_ACTIONS:-}" ]; then
	for name in $(manifest_secrets required); do
		printf '::add-mask::%s\n' "$(env_get "$name" "$SECRETS_ENV")"
	done
fi
kubectl create namespace "$NAMESPACE" --dry-run=client -o yaml | kubectl apply -f - >/dev/null
kubectl -n "$NAMESPACE" create secret generic "$SECRET" --from-env-file="$SECRETS_ENV" >/dev/null
rm -f "$SECRETS_ENV"

ci_log "helm install $RELEASE ($CHART at image tag ${TAG:-the chart appVersion})"
helm install "$RELEASE" "$CHART" --namespace "$NAMESPACE" \
	--set-string url="$URL" \
	--set-string secrets.existingSecret="$SECRET" \
	--set-string image.tag="$TAG" \
	--set ingress.enabled=false \
	--wait --timeout "$HELM_TIMEOUT"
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
