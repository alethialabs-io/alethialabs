#!/bin/sh
# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# Restore an Alethia instance that the Helm chart runs from an archive in the compose archive format:
# one written by deploy/helm/backup.sh, by the chart's backup.schedule CronJob, or by the compose
# install's deploy/selfhost/backup.sh, which is how an instance moves from a VM to a cluster
# (editions spec H9 §1.3 D6). POSIX sh: it needs a shell, tar, a SHA-256 tool and kubectl pointed at
# the cluster. Run it from a checkout of the repository at the release the backup names:
#
#   sh deploy/helm/restore.sh -n alethia -r alethia /srv/bak/alethia-backup-<time>-<version>.tar
#
# On a new cluster: install the chart at the version the backup names
# (helm install alethia … --set url=… --version <version>, or image.tag=<version>), wait until it is
# up, then run this script. The fresh install's generated Secret, empty database and empty store are
# what it replaces.
#
# What it does, in order. Nothing in the cluster is changed before step 3.
#   1. Verifies the archive with deploy/selfhost/restore.sh --verify-only: the same checks, the same
#      refusals and the same exit code (2) as a compose restore. Wrong checksum, unknown format
#      version, an entry the MANIFEST does not name, a .env whose version disagrees with it.
#   2. Refuses (exit 3) a target it must not restore into: no such release, an external Postgres or
#      S3 store (the operator owns those backups), a release at another version than the backup's
#      (install the backup's version first; restoring one version's data under another's code is what
#      the upgrade policy rules out), a different database user or name, or an instance that already
#      has users. --force replaces an instance that has users: take a backup of it first.
#      With secrets.existingSecret (a Secret the operator brings), the script does not write that
#      Secret: it refuses unless it already holds the archive's values, naming the keys that differ.
#   3. Scales the console, docs and runner to zero; writes the instance Secret from the archive;
#      gives the database superuser the archive's password; drops and recreates the database, its
#      roles and its contents from the dump; replaces the object store's volume contents.
#   4. Scales the store and then the console, docs and runner back to what they were.
#
# Which keys the instance Secret gets: from a chart backup, exactly the keys the backed-up Secret had
# (MANIFEST secret_keys). From a compose backup, every entry of deploy/selfhost/secrets.manifest the
# .env holds; the rest of a .env is the VM's own configuration (domain, ACME email, OAuth and email
# settings), and the script names the keys it left out so they can be set in the chart's values or
# in a further Secret (console.extraEnvFrom).
#
# A failure in step 3 leaves the console, docs and runner at zero, so nothing serves a half-restored
# instance; run the script again with --force once the cause is fixed. Nothing here prints a secret
# value: values travel in files under a private temporary directory and in kubectl's stdin.
#
# Exit codes: 0 restored · 2 the archive failed verification · 3 the target refused (see step 2) ·
# 64 usage · 1 anything else.
#
# Env: KUBECTL — the kubectl binary (default kubectl). ALETHIA_RESTORE_TIMEOUT — seconds to wait for
#      a pod to stop or become Ready (default 300).
set -eu

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
KUBECTL="${KUBECTL:-kubectl}"
TIMEOUT="${ALETHIA_RESTORE_TIMEOUT:-300}"
export TIMEOUT # read by backup-lib.sh
MANIFEST_FILE="$ROOT/deploy/selfhost/secrets.manifest"
# The services of the bundle the chart runs, as secrets.manifest names its consumers.
CHART_SERVICES="postgres migrate app runner seaweedfs"
WRITERS="console,docs,runner"

usage() {
	printf 'Usage: sh %s [-n NAMESPACE] [-r RELEASE] [--force] <archive.tar>\n' "$0" >&2
	exit 64
}

NS=""
REL="alethia"
FORCE=0
ARCHIVE=""
while [ $# -gt 0 ]; do
	case "$1" in
		-n | --namespace) [ $# -ge 2 ] || usage; NS="$2"; shift 2 ;;
		-r | --release) [ $# -ge 2 ] || usage; REL="$2"; shift 2 ;;
		--force) FORCE=1; shift ;;
		-h | --help) usage ;;
		-*) usage ;;
		*) [ -z "$ARCHIVE" ] || usage; ARCHIVE="$1"; shift ;;
	esac
done
[ -n "$ARCHIVE" ] || usage
[ -f "$ARCHIVE" ] || { printf 'no such archive: %s\n' "$ARCHIVE" >&2; exit 64; }
ARCHIVE="$(cd "$(dirname "$ARCHIVE")" && pwd)/$(basename "$ARCHIVE")"

# shellcheck source=SCRIPTDIR/backup-lib.sh
. "$ROOT/deploy/helm/backup-lib.sh"

# ── 1. verify ─────────────────────────────────────────────────────────────────────────────────
rc=0
sh "$ROOT/deploy/selfhost/restore.sh" --verify-only "$ARCHIVE" || rc=$?
[ "$rc" -eq 0 ] || exit "$rc"

command -v "$KUBECTL" >/dev/null 2>&1 || die "kubectl is required (or set KUBECTL)."
[ -n "$NS" ] || NS="$("$KUBECTL" config view --minify -o 'jsonpath={..namespace}' 2>/dev/null || true)"
NS="${NS:-default}"

umask 077
WORK="$(mktemp -d)"
HELPER=""
STORE_STOPPED=0
HELPER_CREATED=0
WRITERS_STOPPED=0
cleanup() {
	if [ "$HELPER_CREATED" -eq 1 ]; then
		k delete pod "$HELPER" --wait=false >/dev/null 2>&1 || warn "could not delete pod/$HELPER; delete it with: kubectl -n $NS delete pod $HELPER"
	fi
	if [ "$STORE_STOPPED" -eq 1 ]; then
		k scale statefulset "$STORE_STS" --replicas=1 >/dev/null 2>&1 || warn "could not scale the object store up again: kubectl -n $NS scale statefulset $STORE_STS --replicas=1"
	fi
	if [ "$WRITERS_STOPPED" -eq 1 ]; then
		warn "the restore did not finish, so the console, docs and runner stay at zero replicas. Fix the cause and run this again with --force."
	fi
	rm -rf "$WORK"
}
trap cleanup EXIT
trap 'exit 130' INT TERM
mkdir "$WORK/b"
tar -C "$WORK/b" -xf "$ARCHIVE" || die "could not unpack $ARCHIVE."
# manifest KEY — the value of KEY in the backup's MANIFEST.
manifest() { sed -n "s/^$1 //p" "$WORK/b/MANIFEST" | head -n 1; }
# env_value FILE KEY — KEY's value in an env file, as deploy/selfhost/secrets.sh reads one.
env_value() { sed -n "s/^$2=//p" "$1" | tail -n 1 | sed -e 's/^"\(.*\)"$/\1/' -e "s/^'\(.*\)'\$/\1/"; }

ARCHIVE_VERSION="$(manifest alethia_version)"
ARCHIVE_DB_USER="$(manifest db_user)"
ARCHIVE_DB_NAME="$(manifest db_name)"
SOURCE="$(manifest source)"

# ── 2. the target ─────────────────────────────────────────────────────────────────────────────
resolve_release "restored"
[ "$VERSION" = "$ARCHIVE_VERSION" ] ||
	die "release $REL runs version $VERSION but the backup is of $ARCHIVE_VERSION. Install or upgrade the chart to $ARCHIVE_VERSION first (helm upgrade --install $REL … --version $ARCHIVE_VERSION), then restore. Nothing was changed." 3
[ "$DB_USER" = "$ARCHIVE_DB_USER" ] && [ "$DB_NAME" = "$ARCHIVE_DB_NAME" ] ||
	die "the backup's database is $ARCHIVE_DB_NAME owned by $ARCHIVE_DB_USER, but release $REL runs $DB_NAME owned by $DB_USER. Set postgres.user and postgres.database to match. Nothing was changed." 3

users="$(k exec "$PG_POD" -c postgres -- psql -X -tA -U "$DB_USER" -d "$DB_NAME" -c 'SELECT count(*) FROM "user"' 2>/dev/null)" ||
	die "could not count the instance's users — has the chart's migrate Job completed? Nothing was changed."
if [ "$users" != 0 ]; then
	[ "$FORCE" -eq 1 ] ||
		die "release $REL already has $users user(s). Nothing was changed. Restore into a fresh install, or pass --force to REPLACE this instance's data — take a backup of it first (deploy/helm/backup.sh)." 3
	warn "--force: replacing release $REL's data ($users user(s))."
fi

# The keys the instance Secret gets, written as KEY=value lines to $WORK/secret.env.
if [ "$SOURCE" = helm ]; then
	CARRY="$(manifest secret_keys)"
	LEFT=""
else
	CARRY=""
	LEFT=""
	known="$(awk '/^[[:space:]]*#/ { next } $1 == "secret" { print $2 }' "$MANIFEST_FILE")"
	# shellcheck disable=SC2013  # env names have no spaces
	for key in $(sed -n 's/^\([A-Za-z_][A-Za-z0-9_]*\)=.*/\1/p' "$WORK/b/env" | sort -u); do
		[ -n "$(env_value "$WORK/b/env" "$key")" ] || continue
		if printf '%s\n' "$known" | grep -qx "$key"; then CARRY="$CARRY $key"; elif [ "$key" != ALETHIA_VERSION ]; then LEFT="$LEFT $key"; fi
	done
fi
: >"$WORK/secret.env"
for key in $CARRY; do
	printf '%s=%s\n' "$key" "$(env_value "$WORK/b/env" "$key")" >>"$WORK/secret.env"
done
required="$(awk -v svcs="$CHART_SERVICES" '
	BEGIN { n = split(svcs, s, " "); for (i = 1; i <= n; i++) run[s[i]] = 1 }
	/^[[:space:]]*#/ { next }
	$1 == "secret" && $4 == "required" { m = split($6, c, ","); for (i = 1; i <= m; i++) if (c[i] in run) { print $2; break } }' "$MANIFEST_FILE")"
missing=""
for key in $required; do
	[ -n "$(env_value "$WORK/secret.env" "$key")" ] || missing="$missing $key"
done
[ -z "$missing" ] || die "the backup holds no value for:$missing. The chart cannot run without them. Nothing was changed." 2

# The Secret is the chart's own when the chart's secrets Job made it; otherwise the operator brought
# it (secrets.existingSecret) and whatever manages it would overwrite a write from here.
OWN_SECRET=0
[ -z "$(component_object configmap secrets)" ] || OWN_SECRET=1
if [ "$OWN_SECRET" -eq 0 ]; then
	# shellcheck disable=SC2016  # a go template, not a shell expansion
	k get secret "$SECRET" -o 'go-template={{range $k, $v := .data}}{{$k}}={{$v | base64decode}}{{"\n"}}{{end}}' >"$WORK/current.env" ||
		die "could not read secret/$SECRET."
	differ=""
	for key in $CARRY; do
		[ "$(env_value "$WORK/secret.env" "$key" | sha256_of /dev/stdin)" = "$(env_value "$WORK/current.env" "$key" | sha256_of /dev/stdin)" ] || differ="$differ $key"
	done
	[ -z "$differ" ] ||
		die "secret/$SECRET is the operator's own (secrets.existingSecret), and it does not hold the backup's values for:$differ. Put the archive's env values for those keys into the store that manages that Secret, let it sync, then restore again. Nothing was changed." 3
fi
log "Target checked: release $REL in $NS at $VERSION, Secret $SECRET$([ "$OWN_SECRET" -eq 1 ] || printf ' (operator-managed, already matching)')."

# ── 3. load ───────────────────────────────────────────────────────────────────────────────────
log "Scaling the console, docs and runner to zero…"
k get deployment -l "app.kubernetes.io/instance=$REL,app.kubernetes.io/component in ($WRITERS)" \
	-o 'jsonpath={range .items[*]}{.metadata.name}={.spec.replicas}{"\n"}{end}' >"$WORK/writers"
WRITERS_STOPPED=1
while IFS='=' read -r deploy _replicas; do
	[ -n "$deploy" ] || continue
	k scale deployment "$deploy" --replicas=0 >/dev/null
done <"$WORK/writers"
k wait --for=delete pod -l "app.kubernetes.io/instance=$REL,app.kubernetes.io/component in ($WRITERS)" --timeout="${TIMEOUT}s" >/dev/null 2>&1 || true
[ -z "$(k get pod -l "app.kubernetes.io/instance=$REL,app.kubernetes.io/component in ($WRITERS)" -o name 2>/dev/null)" ] ||
	die "the console, docs or runner pods did not stop within ${TIMEOUT}s."

if [ "$OWN_SECRET" -eq 1 ]; then
	log "Writing the instance Secret from the backup…"
	{
		printf '[{"op":"replace","path":"/data","value":{'
		sep=""
		for key in $CARRY; do
			printf '%s"%s":"%s"' "$sep" "$key" "$(env_value "$WORK/secret.env" "$key" | tr -d '\n' | base64 | tr -d '\n')"
			sep=","
		done
		printf '}}]\n'
	} >"$WORK/secret-patch.json"
	k patch secret "$SECRET" --type=json --patch-file "$WORK/secret-patch.json" >/dev/null ||
		die "writing secret/$SECRET failed."
fi
if [ -n "$LEFT" ]; then
	warn "not carried into the Secret (the VM's own configuration, not instance secrets):$LEFT. Set the ones you need in the chart's values (console.env) or a further Secret (console.extraEnvFrom)."
fi

# psql_in DB — psql in the Postgres pod as the superuser, reading SQL from stdin. Over the pod's
# local socket, which the image trusts, so no password is passed.
psql_in() { k exec -i "$PG_POD" -c postgres -- psql -v ON_ERROR_STOP=1 -X -q -U "$DB_USER" -d "$1" >/dev/null; }
# sql_literal VALUE — VALUE as a single-quoted SQL string literal.
sql_literal() { printf "'%s'" "$(printf '%s' "$1" | sed "s/'/''/g")"; }

log "Setting the database superuser's password to the backup's…"
# The superuser was created from the fresh install's generated Secret; the restored Secret holds the
# backup's password, so the role takes that one. printf is a builtin: the value is in no argv.
printf 'ALTER ROLE "%s" WITH PASSWORD %s;\n' "$DB_USER" "$(sql_literal "$(env_value "$WORK/secret.env" ALETHIA_DB_PASSWORD)")" |
	psql_in postgres || die "setting the superuser's password failed."

log "Recreating the database ($DB_NAME) and its roles…"
roles="$(awk -v su="$DB_USER" '
	{ line = $0; gsub(/"/, "", line) }
	line ~ /^CREATE ROLE / { sub(/^CREATE ROLE /, "", line); sub(/;.*$/, "", line); if (line != su) print line }
' "$WORK/b/roles.sql")"
{
	printf 'DROP DATABASE IF EXISTS "%s" WITH (FORCE);\n' "$DB_NAME"
	for role in $roles; do printf 'DROP ROLE IF EXISTS "%s";\n' "$role"; done
	printf 'CREATE DATABASE "%s" OWNER "%s";\n' "$DB_NAME" "$DB_USER"
} | psql_in postgres || die "recreating the database failed."
# The superuser already exists; every other role is created here, so the policies and grants in the
# dump find the roles they name. The same filter as deploy/selfhost/restore.sh.
awk -v su="$DB_USER" '
	{ line = $0; gsub(/"/, "", line) }
	line ~ ("^(CREATE|ALTER) ROLE " su "( |;)") { next }
	{ print }
' "$WORK/b/roles.sql" | psql_in "$DB_NAME" || die "restoring the database roles failed."

log "Restoring the database ($DB_NAME)…"
k exec -i "$PG_POD" -c postgres -- pg_restore -U "$DB_USER" -d "$DB_NAME" --exit-on-error --single-transaction <"$WORK/b/postgres.dump" ||
	die "pg_restore failed; the database was left empty (the restore runs in one transaction). Re-run with --force once the cause is fixed."

log "Replacing the object store's data (scaled to zero for the load)…"
HELPER="$STORE_STS-restore-$(date -u +%H%M%S)"
store_stop
helper_start "$HELPER" rw
# Unpacked into a directory of its own and moved up, so tar never has to change the volume root's
# owner or mode, which the store's user may not own.
# shellcheck disable=SC2016  # expanded by the pod's shell
k exec -i "$HELPER" -- sh -c '
	set -e
	find /data -mindepth 1 -maxdepth 1 -exec rm -rf {} +
	mkdir /data/.restore
	tar -C /data/.restore -xzof -
	for e in /data/.restore/* /data/.restore/.[!.]* /data/.restore/..?*; do
		[ -e "$e" ] || [ -L "$e" ] || continue
		mv "$e" /data/
	done
	rmdir /data/.restore
' <"$WORK/b/objects.tar.gz" || die "loading the object store failed."
helper_delete "$HELPER"
store_start

# ── 4. start ──────────────────────────────────────────────────────────────────────────────────
log "Scaling the console, docs and runner back up…"
while IFS='=' read -r deploy replicas; do
	[ -n "$deploy" ] || continue
	k scale deployment "$deploy" --replicas="${replicas:-1}" >/dev/null
done <"$WORK/writers"
WRITERS_STOPPED=0
k rollout status "deployment/$CONSOLE" --timeout="${TIMEOUT}s" >/dev/null ||
	die "the console did not become Ready within ${TIMEOUT}s after the restore — check: kubectl -n $NS logs deployment/$CONSOLE"
log "Restored release $REL from $(basename "$ARCHIVE") (version $VERSION, taken $(manifest created))."
