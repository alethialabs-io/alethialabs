# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
# shellcheck shell=sh disable=SC2034  # STORE_STOPPED, HELPER_CREATED: read by the caller's EXIT trap
#
# Shared by deploy/helm/backup.sh and deploy/helm/restore.sh (sourced, POSIX sh): how they find a
# release's objects, and the short-lived pod that mounts the object store's volume. Both scripts set
# KUBECTL, NS, REL and TIMEOUT before they source it. The archive format itself is defined once, by
# deploy/selfhost/restore.sh --verify-only.

log() { printf '\033[1m▸ %s\033[0m\n' "$1"; }
warn() { printf '\033[33m! %s\033[0m\n' "$1" >&2; }
die() { printf '\033[31m✗ %s\033[0m\n' "$1" >&2; exit "${2:-1}"; }

# k ARGS… — kubectl in the release's namespace.
k() { "$KUBECTL" -n "$NS" "$@"; }

# sha256_of FILE — the hex SHA-256 of FILE.
sha256_of() {
	if command -v sha256sum >/dev/null 2>&1; then
		sha256sum "$1" | awk '{print $1}'
	else
		shasum -a 256 "$1" | awk '{print $1}'
	fi
}

# component_object KIND COMPONENT — the name of the release's KIND labelled with COMPONENT, or empty.
component_object() {
	k get "$1" -l "app.kubernetes.io/instance=$REL,app.kubernetes.io/component=$2" \
		-o 'jsonpath={.items[0].metadata.name}' 2>/dev/null || true
}

# resolve_release VERB — find the release's objects and set CONSOLE, PG_STS, STORE_STS, SECRET,
# VERSION, DB_USER, DB_NAME, PG_POD, STORE_POD and STORE_PVC. Exits 3 when there is no such release,
# and when it runs an external Postgres or S3 store: backing those up is the operator's job.
resolve_release() {
	CONSOLE="$(component_object deployment console)"
	[ -n "$CONSOLE" ] || die "no Alethia release '$REL' in namespace $NS (no console Deployment labelled app.kubernetes.io/instance=$REL). Pass -n NAMESPACE and -r RELEASE." 3
	PG_STS="$(component_object statefulset postgres)"
	STORE_STS="$(component_object statefulset seaweedfs)"
	_external=""
	[ -n "$PG_STS" ] || _external="the database (postgres.enabled=false)"
	[ -n "$STORE_STS" ] || _external="${_external:+$_external and }the object store (objectStore.enabled=false)"
	if [ -n "$_external" ]; then
		die "release $REL runs with an external service: $_external. Backing up and restoring an external service is the operator's job, with that service's own tools; this script handles only an instance whose Postgres and object store the chart runs. Keep the instance Secret with your backups: it holds ALETHIA_CRED_ENCRYPTION_KEY. Nothing was changed, so nothing was $1." 3
	fi
	SECRET="$(k get deployment "$CONSOLE" -o 'jsonpath={.spec.template.spec.containers[?(@.name=="console")].envFrom[0].secretRef.name}')"
	[ -n "$SECRET" ] || die "could not tell which Secret the console reads (deployment/$CONSOLE has no envFrom secretRef)."
	VERSION="$(k get statefulset "$PG_STS" -o 'jsonpath={.metadata.labels.app\.kubernetes\.io/version}')"
	case "$VERSION" in
		'' | *[!A-Za-z0-9._-]*) die "statefulset/$PG_STS carries no usable app.kubernetes.io/version label, so the release's version is unknown." ;;
	esac
	DB_USER="$(pg_env POSTGRES_USER)"
	DB_NAME="$(pg_env POSTGRES_DB)"
	[ -n "$DB_USER" ] && [ -n "$DB_NAME" ] || die "could not read POSTGRES_USER and POSTGRES_DB from statefulset/$PG_STS."
	PG_POD="$PG_STS-0"
	STORE_POD="$STORE_STS-0"
	STORE_PVC="data-$STORE_POD"
	[ "$(k get pod "$PG_POD" -o 'jsonpath={.status.conditions[?(@.type=="Ready")].status}' 2>/dev/null)" = True ] ||
		die "pod/$PG_POD is not Ready — the database must be running."
	k get pvc "$STORE_PVC" >/dev/null 2>&1 || die "the object store's volume pvc/$STORE_PVC does not exist."
}

# pg_env NAME — a plain env value of the Postgres container (POSTGRES_USER, POSTGRES_DB).
pg_env() {
	k get statefulset "$PG_STS" -o "jsonpath={.spec.template.spec.containers[?(@.name==\"postgres\")].env[?(@.name==\"$1\")].value}"
}

# store_stop — scale the object store to zero and wait for its pod to be gone. Sets STORE_STOPPED,
# which the caller's EXIT trap reads to scale it up again when anything after this fails.
store_stop() {
	k scale statefulset "$STORE_STS" --replicas=0 >/dev/null
	STORE_STOPPED=1
	k wait --for=delete "pod/$STORE_POD" --timeout="${TIMEOUT}s" >/dev/null 2>&1 ||
		[ -z "$(k get pod "$STORE_POD" -o name 2>/dev/null)" ] ||
		die "pod/$STORE_POD did not stop within ${TIMEOUT}s."
}

# store_start — scale the object store back to one and wait until it is Ready.
store_start() {
	k scale statefulset "$STORE_STS" --replicas=1 >/dev/null
	STORE_STOPPED=0
	k rollout status "statefulset/$STORE_STS" --timeout="${TIMEOUT}s" >/dev/null ||
		die "the object store was scaled up again but is not Ready after ${TIMEOUT}s — check: kubectl -n $NS logs $STORE_POD"
}

# helper_start NAME ro|rw — start the pod that mounts the store's volume, and wait until it is Ready.
# It runs the chart's own Postgres image (it has tar; nothing outside the chart's image map is
# pulled), as the store's own user and group, at the `restricted` Pod Security Standard, with no
# ServiceAccount token. Sets HELPER_CREATED, which the caller's EXIT trap reads to delete it.
helper_start() {
	_image="$(k get statefulset "$PG_STS" -o 'jsonpath={.spec.template.spec.containers[?(@.name=="postgres")].image}')"
	_uid="$(k get statefulset "$STORE_STS" -o 'jsonpath={.spec.template.spec.securityContext.runAsUser}')"
	_gid="$(k get statefulset "$STORE_STS" -o 'jsonpath={.spec.template.spec.securityContext.runAsGroup}')"
	_fsgid="$(k get statefulset "$STORE_STS" -o 'jsonpath={.spec.template.spec.securityContext.fsGroup}')"
	_pull="$(k get statefulset "$STORE_STS" -o 'jsonpath={range .spec.template.spec.imagePullSecrets[*]}{.name}{" "}{end}')"
	_ro=false
	[ "$2" = rw ] || _ro=true
	{
		printf 'apiVersion: v1\nkind: Pod\nmetadata:\n  name: %s\n' "$1"
		printf '  labels:\n    app.kubernetes.io/instance: %s\n    app.kubernetes.io/component: backup\n' "$REL"
		printf 'spec:\n  restartPolicy: Never\n  automountServiceAccountToken: false\n'
		printf '  nodeSelector:\n    kubernetes.io/arch: amd64\n'
		if [ -n "$_pull" ]; then
			printf '  imagePullSecrets:\n'
			for _s in $_pull; do printf '    - name: %s\n' "$_s"; done
		fi
		printf '  securityContext:\n    runAsNonRoot: true\n    runAsUser: %s\n    runAsGroup: %s\n' "${_uid:-1000}" "${_gid:-1000}"
		[ -z "$_fsgid" ] || printf '    fsGroup: %s\n' "$_fsgid"
		printf '    seccompProfile:\n      type: RuntimeDefault\n'
		printf '  containers:\n    - name: copy\n      image: "%s"\n      command: ["sleep", "3600"]\n' "$_image"
		printf '      securityContext:\n        allowPrivilegeEscalation: false\n        capabilities:\n          drop: ["ALL"]\n'
		printf '      resources:\n        requests:\n          cpu: 50m\n          memory: 64Mi\n'
		printf '      volumeMounts:\n        - name: data\n          mountPath: /data\n          readOnly: %s\n' "$_ro"
		printf '  volumes:\n    - name: data\n      persistentVolumeClaim:\n        claimName: %s\n        readOnly: %s\n' "$STORE_PVC" "$_ro"
	} | k apply -f - >/dev/null
	HELPER_CREATED=1
	k wait --for=condition=Ready "pod/$1" --timeout="${TIMEOUT}s" >/dev/null ||
		die "the copy pod pod/$1 did not start within ${TIMEOUT}s (kubectl -n $NS describe pod $1)."
}

# helper_delete NAME — delete the copy pod and wait for it, so the store can mount its volume again.
helper_delete() {
	k delete pod "$1" --wait=true >/dev/null
	HELPER_CREATED=0
}
