#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# Install CI, leg L4: the operator's lifecycle around the Helm chart (editions spec H9 §1.4 item 3),
# on a throwaway kind cluster. Used by .github/workflows/selfhost-helm.yml. CI only: it uninstalls
# releases and deletes namespaces.
#
#   scripts/ci/selfhost-helm-lifecycle.sh backup-restore
#   scripts/ci/selfhost-helm-lifecycle.sh upgrade <previous-version>
#   scripts/ci/selfhost-helm-lifecycle.sh compose-backup <local|tag> <version>
#   scripts/ci/selfhost-helm-lifecycle.sh compose-restore
#
# backup-restore (a)  Install the packaged chart; seed a probe row and a probe object; back up with
#                     deploy/helm/backup.sh (the .sha256 sidecar verifies, the archive is mode 600); a
#                     damaged archive is refused (exit 2, even with --force) and changes nothing;
#                     change the data after the backup; `helm uninstall`, delete the namespace and with
#                     it the PVCs and the instance Secret; install again (a NEW generated Secret);
#                     restore with deploy/helm/restore.sh. The release passes the L3 assertions, the
#                     probe row and object are back, the post-backup row is gone, and the instance
#                     Secret holds the backup's credential key again. Then restore once more with
#                     --force (idempotent) and assert again.
# upgrade (b)         Install the previous release's OCI chart, seed the probe, `helm upgrade` to the
#                     chart under test. Every running container is at an image the new revision names,
#                     the probe data is kept, nothing restarted, and the L3 assertions pass.
# compose-backup and  A compose install (scripts/ci/selfhost-install.sh, as legs L2 and L3 run it) at
# compose-restore (c) the version the chart deploys, seeded and backed up with deploy/selfhost/backup.sh,
#                     then removed (`down -v`); on the kind cluster the workflow then makes, the chart
#                     is installed and that compose archive restored into it with deploy/helm/restore.sh.
#                     The probe data is back and the credential key is the compose instance's.
#
# Env: see scripts/ci/selfhost-helm-lib.sh · BACKUP_DIR (default $RUNNER_TEMP/selfhost-helm-backups)
#      · ALETHIA_DIR (the compose instance, default /opt/alethia) · MAX_RESTARTS (default 0)
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"
# shellcheck source=scripts/ci/selfhost-lib.sh
. scripts/ci/selfhost-lib.sh
# shellcheck source=scripts/ci/selfhost-helm-lib.sh
. scripts/ci/selfhost-helm-lib.sh

BACKUP_DIR="${BACKUP_DIR:-${RUNNER_TEMP:-/tmp}/selfhost-helm-backups}"
ALETHIA_DIR="${ALETHIA_DIR:-/opt/alethia}"
MAX_RESTARTS="${MAX_RESTARTS:-0}"
BUCKET="ci-restore-probe"
KEY="probe.txt"
# Where compose-backup leaves the archive's path for compose-restore (a later step of the same job).
COMPOSE_ARCHIVE_NOTE="$BACKUP_DIR/compose-archive"

# expect_exit CODE CMD… — run CMD and require exit CODE.
expect_exit() {
	local want="$1" got=0
	shift
	"$@" || got=$?
	[ "$got" -eq "$want" ] || ci_fail "expected exit $want from: $*  (got $got)"
	ci_pass "exit $want from: $*"
}

# assert_release [ARGS…] — the L3 assertions against the release (selfhost-assert.sh --kubernetes).
assert_release() {
	bash scripts/ci/selfhost-assert.sh --kubernetes --max-restarts "$MAX_RESTARTS" "$@"
}

# probe_rows — the probe table's values, sorted, comma-separated.
probe_rows() {
	k8s_psql "SELECT string_agg(v, ',' ORDER BY v) FROM ci_restore_probe"
}

# seed_probe — a probe row and a probe object holding a fresh marker; sets MARKER.
seed_probe() {
	MARKER="$(openssl rand -hex 8)"
	k8s_psql "CREATE TABLE IF NOT EXISTS ci_restore_probe (v text PRIMARY KEY); INSERT INTO ci_restore_probe VALUES ('$MARKER')" >/dev/null
	k8s_s3 s3 mb "s3://$BUCKET" >/dev/null
	printf '%s' "$MARKER" | k8s_s3 s3 cp - "s3://$BUCKET/$KEY" >/dev/null
	[ "$(k8s_s3 s3 cp "s3://$BUCKET/$KEY" -)" = "$MARKER" ] || ci_fail "the probe object did not read back"
	ci_pass "probe row and object written"
}

# probe_is MARKER — the probe table holds exactly MARKER and the probe object reads MARKER.
probe_is() {
	[ "$(probe_rows)" = "$1" ] || ci_fail "the database does not hold exactly the probe row (got: $(probe_rows))"
	[ "$(k8s_s3 s3 cp "s3://$BUCKET/$KEY" -)" = "$1" ] || ci_fail "the object store does not hold the probe object"
	ci_pass "the probe row and object are there, and nothing else in the probe table"
}

# same_value A B — whether two secret values are equal, compared by hash so neither is printed.
same_value() {
	[ "$(printf '%s' "$1" | sha256sum)" = "$(printf '%s' "$2" | sha256sum)" ]
}

# archive_env KEY ARCHIVE — KEY's value in the archive's env file, for a caller that stores it.
archive_env() {
	tar -xOf "$2" env | sed -n "s/^$1=//p" | tail -n 1 | sed -e 's/^"\(.*\)"$/\1/' -e "s/^'\(.*\)'\$/\1/"
}

# credential_key_is_archives ARCHIVE — the instance Secret holds the archive's credential key, so the
# credentials stored under it are readable again.
credential_key_is_archives() {
	same_value "$(k8s_secret_value ALETHIA_CRED_ENCRYPTION_KEY)" "$(archive_env ALETHIA_CRED_ENCRYPTION_KEY "$1")" ||
		ci_fail "the instance Secret's ALETHIA_CRED_ENCRYPTION_KEY is not the backup's"
	ci_pass "the instance Secret holds the backup's ALETHIA_CRED_ENCRYPTION_KEY"
}

# restore ARGS… — deploy/helm/restore.sh against the release.
restore() {
	sh deploy/helm/restore.sh -n "$NAMESPACE" -r "$RELEASE" "$@"
}

# now_utc — the current UTC time as selfhost-assert.sh's RUNNER_SINCE reads it.
now_utc() { date -u +%Y-%m-%dT%H:%M:%SZ; }

backup_restore() {
	ci_log "a1. install the packaged chart and assert"
	helm_install
	assert_release

	ci_log "a2. seed the probe data"
	seed_probe

	ci_log "a3. back up (deploy/helm/backup.sh)"
	rm -rf "$BACKUP_DIR"
	mkdir -p "$BACKUP_DIR"
	sh deploy/helm/backup.sh -n "$NAMESPACE" -r "$RELEASE" --out "$BACKUP_DIR"
	local archive
	archive="$(find "$BACKUP_DIR" -maxdepth 1 -name 'alethia-backup-*.tar' | sort | tail -n 1)"
	[ -n "$archive" ] || ci_fail "backup.sh wrote no archive into $BACKUP_DIR"
	[ -f "$archive.sha256" ] || ci_fail "backup.sh wrote no .sha256 next to the archive"
	(cd "$BACKUP_DIR" && sha256sum -c "$(basename "$archive").sha256") || ci_fail "the archive does not match its .sha256"
	[ "$(stat -c %a "$archive")" = 600 ] || ci_fail "the archive holds every instance secret but is not mode 600"
	tar -xOf "$archive" MANIFEST | grep -qx 'source helm' || ci_fail "the archive's MANIFEST does not say source helm"
	ci_pass "archive $(basename "$archive") verifies"
	# The release keeps serving after the object store's stop and start.
	assert_release --skip-mcp
	[ "$(k8s_s3 s3 cp "s3://$BUCKET/$KEY" -)" = "$MARKER" ] || ci_fail "the probe object is unreadable after the backup"

	ci_log "a4. a damaged archive is refused and changes nothing"
	local bad size
	bad="$(mktemp -d)"
	cp "$archive" "$bad/damaged.tar"
	cp "$archive.sha256" "$bad/damaged.tar.sha256"
	size="$(stat -c %s "$bad/damaged.tar")"
	printf '\xff' | dd of="$bad/damaged.tar" bs=1 seek=$((size / 2)) count=1 conv=notrunc status=none
	expect_exit 2 restore --force "$bad/damaged.tar"
	rm -rf "$bad"
	probe_is "$MARKER"

	ci_log "a5. change the data after the backup"
	k8s_psql "INSERT INTO ci_restore_probe VALUES ('after-backup')" >/dev/null
	k8s_s3 s3 rm "s3://$BUCKET/$KEY" >/dev/null
	# Expected in the database's own collation order, which probe_rows sorts by.
	[ "$(probe_rows)" = "$(k8s_psql "SELECT string_agg(v, ',' ORDER BY v) FROM (VALUES ('$MARKER'), ('after-backup')) AS t(v)")" ] ||
		ci_fail "could not change the probe data (got: $(probe_rows))"

	ci_log "a6. helm uninstall, delete the namespace (its PVCs and the instance Secret go with it)"
	helm uninstall "$RELEASE" --namespace "$NAMESPACE" --wait --timeout "$HELM_TIMEOUT"
	# The Secret is not a Helm object, so uninstall must have left it: that is the documented caveat.
	k get secret "$INSTANCE_SECRET" >/dev/null 2>&1 || ci_fail "helm uninstall deleted the instance Secret; it must keep it"
	ci_pass "helm uninstall kept secret/$INSTANCE_SECRET"
	kubectl delete namespace "$NAMESPACE" --wait=true --timeout=5m
	# The PVCs went with the namespace; their volumes are reclaimed (kind's local-path: Delete).
	local waited=0
	until [ -z "$(kubectl get pv -o jsonpath="{.items[?(@.spec.claimRef.namespace==\"$NAMESPACE\")].metadata.name}")" ]; do
		[ "$waited" -lt 120 ] || ci_fail "the volumes of namespace $NAMESPACE were not reclaimed within 120s"
		sleep 5
		waited=$((waited + 5))
	done
	ci_pass "namespace $NAMESPACE deleted, with every PVC, volume and Secret in it"

	ci_log "a7. install again (a fresh generated Secret, an empty database and store), then restore"
	helm_install
	same_value "$(k8s_secret_value ALETHIA_CRED_ENCRYPTION_KEY)" "$(archive_env ALETHIA_CRED_ENCRYPTION_KEY "$archive")" &&
		ci_fail "the fresh install's generated credential key equals the backup's: the namespace was not really emptied"
	RUNNER_SINCE="$(now_utc)"
	export RUNNER_SINCE
	restore "$archive"
	k8s_mask
	assert_release
	probe_is "$MARKER"
	credential_key_is_archives "$archive"

	ci_log "a8. restore the same archive again, with --force"
	RUNNER_SINCE="$(now_utc)"
	restore --force "$archive"
	assert_release --skip-mcp
	probe_is "$MARKER"
	ci_pass "backup, uninstall, namespace deletion, reinstall and restore round-trip the data"
}

upgrade() {
	local prev="${1:?usage: $0 upgrade <previous-version>}"
	ci_log "b1. install the previous release's OCI chart ($prev)"
	(CHART_SOURCE=oci CHART_VERSION="$prev" helm_install)
	assert_release --skip-mcp
	seed_probe

	ci_log "b2. helm upgrade to the chart under test"
	chart_ref
	RUNNER_SINCE="$(now_utc)"
	export RUNNER_SINCE
	helm upgrade "$RELEASE" "$CHART" "${CHART_ARGS[@]}" --namespace "$NAMESPACE" \
		--set-string url="$URL" \
		--set ingress.enabled=false \
		--wait --timeout "$HELM_TIMEOUT"
	k get pods -o wide

	# `helm upgrade --wait` returns once the NEW pods are ready, not once the old revision's are gone,
	# and a terminating pod keeps phase=Running until it is deleted. So the image comparison below
	# would count the previous release's pods that are still shutting down (#9365). Wait for them to
	# go first. The limit is above the pods' default 30 s grace period, and a pod still terminating at
	# the limit is a failure that names it, never a pod the check skips.
	ci_log "b2a. the previous revision's pods have terminated"
	local terminating waited=0
	while :; do
		terminating="$(k get pods -l "app.kubernetes.io/instance=$RELEASE" -o jsonpath='{range .items[?(@.metadata.deletionTimestamp)]}{.metadata.name}{"\n"}{end}')"
		[ -n "$terminating" ] || break
		[ "$waited" -lt 180 ] || ci_fail "pods still terminating 180s after the upgrade: $(tr '\n' ' ' <<<"$terminating")"
		sleep 5
		waited=$((waited + 5))
	done
	ci_pass "no pod of the previous revision is still terminating (waited ${waited}s)"

	ci_log "b3. every running container is at an image the new revision names"
	local want got stray
	want="$(helm get manifest "$RELEASE" --namespace "$NAMESPACE" | sed -n 's/^[[:space:]]*image:[[:space:]]*"\{0,1\}\([^"]*\)"\{0,1\}[[:space:]]*$/\1/p' | sort -u)"
	got="$(k get pods -l "app.kubernetes.io/instance=$RELEASE" --field-selector=status.phase=Running -o jsonpath='{range .items[*]}{range .spec.containers[*]}{.image}{"\n"}{end}{end}' | sort -u)"
	printf '  new revision: %s\n' "${want//$'\n'/ }"
	printf '  running:      %s\n' "${got//$'\n'/ }"
	stray="$(comm -13 <(printf '%s\n' "$want") <(printf '%s\n' "$got"))"
	[ -z "$stray" ] || ci_fail "running containers are at images the new revision does not name: $(tr '\n' ' ' <<<"$stray")"
	ci_pass "every running container is at the new revision's image"

	ci_log "b4. the data is kept, nothing restarted, and the L3 assertions pass"
	probe_is "$MARKER"
	assert_release
	ci_pass "upgraded from $prev with the data kept"
}

compose_backup() {
	local mode="${1:?usage: $0 compose-backup <local|tag> <version>}" version="${2:?usage: $0 compose-backup <local|tag> <version>}"
	ci_log "c1. a compose install at $version ($mode)"
	case "$mode" in
		local) ALETHIA_VERSION="$version" bash scripts/ci/selfhost-install.sh local ;;
		tag) ALETHIA_VERSION="$version" bash scripts/ci/selfhost-install.sh tag "v$version" ;;
		*) ci_fail "compose-backup mode is local or tag, not '$mode'" ;;
	esac
	bash scripts/ci/selfhost-assert.sh --skip-mcp --max-restarts 1

	ci_log "c2. seed the compose instance and back it up (deploy/selfhost/backup.sh)"
	mask_instance_secrets "$ALETHIA_DIR"
	MARKER="$(openssl rand -hex 8)"
	psql_query "$ALETHIA_DIR" "CREATE TABLE IF NOT EXISTS ci_restore_probe (v text PRIMARY KEY); INSERT INTO ci_restore_probe VALUES ('$MARKER')" >/dev/null
	s3 "$ALETHIA_DIR" s3 mb "s3://$BUCKET" >/dev/null
	printf '%s' "$MARKER" | s3 "$ALETHIA_DIR" s3 cp - "s3://$BUCKET/$KEY" >/dev/null
	rm -rf "$BACKUP_DIR"
	mkdir -p "$BACKUP_DIR"
	sudo sh "$ALETHIA_DIR/deploy/selfhost/backup.sh" --out "$BACKUP_DIR"
	local archive
	archive="$(sudo find "$BACKUP_DIR" -maxdepth 1 -name 'alethia-backup-*.tar' | sort | tail -n 1)"
	[ -n "$archive" ] || ci_fail "the compose backup.sh wrote no archive into $BACKUP_DIR"
	# Hand the archive to this (non-root) user, as an operator copies it off the VM.
	sudo chown "$(id -u):$(id -g)" "$archive" "$archive.sha256"
	printf '%s\n%s\n' "$archive" "$MARKER" >"$COMPOSE_ARCHIVE_NOTE"
	ci_pass "compose archive $(basename "$archive")"

	ci_log "c3. the VM is gone: compose down -v, the instance directory removed"
	(cd "$ALETHIA_DIR" && sudo docker compose -f docker-compose.yml -f deploy/selfhost/docker-compose.selfhost.yml down -v --remove-orphans)
	sudo rm -rf "$ALETHIA_DIR"
}

compose_restore() {
	[ -f "$COMPOSE_ARCHIVE_NOTE" ] || ci_fail "no compose archive: run compose-backup first"
	local archive marker
	archive="$(sed -n 1p "$COMPOSE_ARCHIVE_NOTE")"
	marker="$(sed -n 2p "$COMPOSE_ARCHIVE_NOTE")"
	tar -xOf "$archive" MANIFEST | grep -qx 'source helm' && ci_fail "the archive is a chart backup, not a compose one"

	ci_log "c4. install the packaged chart, restore the compose archive into it"
	helm_install
	RUNNER_SINCE="$(now_utc)"
	export RUNNER_SINCE
	restore "$archive"
	k8s_mask
	assert_release
	probe_is "$marker"
	credential_key_is_archives "$archive"
	ci_pass "a compose backup restores into the chart"
}

case "${1:-}" in
	backup-restore) trap k8s_diagnostics_on_failure EXIT; backup_restore ;;
	upgrade) trap k8s_diagnostics_on_failure EXIT; upgrade "${2:-}" ;;
	compose-backup) trap diagnostics_on_failure EXIT; compose_backup "${2:-}" "${3:-}" ;;
	compose-restore) trap k8s_diagnostics_on_failure EXIT; compose_restore ;;
	*)
		echo "usage: $0 backup-restore | upgrade <previous-version> | compose-backup <local|tag> <version> | compose-restore" >&2
		exit 64
		;;
esac
