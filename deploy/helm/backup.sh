#!/bin/sh
# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# Back up an Alethia instance that the Helm chart runs, into the SAME archive format as the compose
# install's deploy/selfhost/backup.sh (editions spec H9 §1.3 D6). POSIX sh: it needs a shell, tar, a
# SHA-256 tool and kubectl pointed at the cluster (the current context, or KUBECONFIG). Run it from a
# checkout of the repository at the release the instance runs:
#
#   sh deploy/helm/backup.sh                                   # release alethia, the context's namespace
#   sh deploy/helm/backup.sh -n alethia -r alethia --out /srv/bak
#
# What one backup holds, in one tar archive named alethia-backup-<UTC time>-<version>.tar:
#
#   MANIFEST       format, time, the release's version, the checkout's commit, the files below, and
#                  for a chart backup: `source helm`, the namespace and the instance Secret's keys
#   env            the instance Secret, one KEY=value line per key, plus ALETHIA_VERSION. It holds
#                  every instance secret, and a restore needs them: stored credentials are encrypted
#                  under ALETHIA_CRED_ENCRYPTION_KEY. Keep the archive as you keep the secrets.
#   roles.sql      the database roles other than the superuser (pg_dumpall --roles-only)
#   postgres.dump  the application database (pg_dump, custom format)
#   objects.tar.gz the object store's volume, copied while its StatefulSet is scaled to zero
#   SHA256SUMS     a SHA-256 checksum of every file above
#
# Next to the archive it writes <archive>.sha256. Before it reports success it verifies the archive
# with deploy/selfhost/restore.sh --verify-only, the one definition of the format, so every archive
# this script writes is one the compose restore would accept, and the reverse.
#
# The database is dumped while the instance runs (pg_dump takes a consistent snapshot). The object
# store is scaled to zero for the copy and back to one afterwards, also when the copy fails; the
# console and the runner retry storage calls, so the stop is a short storage outage, not an error.
# The copy runs in a short-lived pod that mounts the store's volume, in the chart's own Postgres
# image (it has tar) and as the store's own user, at the `restricted` Pod Security Standard.
#
# With an external Postgres (postgres.enabled=false) or an external S3 store
# (objectStore.enabled=false), backing that service up is the operator's job: this script refuses,
# says so, and changes nothing. The in-cluster schedule (backup.schedule) has the same rule.
#
# Running it again is safe: every run writes a new archive and never changes an earlier one. The
# archive is written under a temporary name and renamed only when it is complete. Nothing here prints
# a secret value.
#
# Exit codes: 0 written · 3 the release is not one this script can back up (not found, external
# Postgres or S3) · 64 usage · 1 anything else.
#
# Env: KUBECTL — the kubectl binary (default kubectl). ALETHIA_BACKUP_TIMEOUT — seconds to wait for
#      the store to stop and to serve again (default 180).
set -eu

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
KUBECTL="${KUBECTL:-kubectl}"
TIMEOUT="${ALETHIA_BACKUP_TIMEOUT:-180}"
export TIMEOUT  # read by backup-lib.sh
BACKUP_FORMAT=1

usage() {
	printf 'Usage: sh %s [-n NAMESPACE] [-r RELEASE] [--out DIR]\n' "$0" >&2
	exit 64
}

NS=""
REL="alethia"
OUT="$(pwd)/backups"
while [ $# -gt 0 ]; do
	case "$1" in
		-n | --namespace) [ $# -ge 2 ] || usage; NS="$2"; shift 2 ;;
		-r | --release) [ $# -ge 2 ] || usage; REL="$2"; shift 2 ;;
		--out) [ $# -ge 2 ] || usage; OUT="$2"; shift 2 ;;
		-h | --help) usage ;;
		*) usage ;;
	esac
done

command -v "$KUBECTL" >/dev/null 2>&1 || { printf 'kubectl is required (or set KUBECTL).\n' >&2; exit 1; }
[ -n "$NS" ] || NS="$("$KUBECTL" config view --minify -o 'jsonpath={..namespace}' 2>/dev/null || true)"
NS="${NS:-default}"

# shellcheck source=SCRIPTDIR/backup-lib.sh
. "$ROOT/deploy/helm/backup-lib.sh"

resolve_release "backed up"

COMMIT="$(git -C "$ROOT" rev-parse HEAD 2>/dev/null || echo unknown)"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
NAME="alethia-backup-$STAMP-$VERSION"

umask 077
mkdir -p "$OUT" 2>/dev/null && [ -w "$OUT" ] || die "cannot write to $OUT — pass --out a directory you can write."
OUT="$(cd "$OUT" && pwd)"
[ ! -e "$OUT/$NAME.tar" ] || die "$OUT/$NAME.tar already exists — not overwriting it."

# The work directory sits next to the archive, so the final rename stays on one filesystem.
WORK="$(mktemp -d "$OUT/.backup-$STAMP.XXXXXX")"
HELPER="$STORE_STS-backup-$(date -u +%H%M%S)"
STORE_STOPPED=0
HELPER_CREATED=0
cleanup() {
	if [ "$HELPER_CREATED" -eq 1 ]; then
		k delete pod "$HELPER" --wait=false >/dev/null 2>&1 || printf '\033[31m✗ could not delete pod/%s; delete it with: kubectl -n %s delete pod %s\033[0m\n' "$HELPER" "$NS" "$HELPER" >&2
	fi
	if [ "$STORE_STOPPED" -eq 1 ]; then
		k scale statefulset "$STORE_STS" --replicas=1 >/dev/null 2>&1 ||
			printf '\033[31m✗ could not scale the object store up again; run: kubectl -n %s scale statefulset %s --replicas=1\033[0m\n' "$NS" "$STORE_STS" >&2
	fi
	rm -rf "$WORK"
}
trap cleanup EXIT
trap 'exit 130' INT TERM
mkdir "$WORK/b"

log "Exporting the instance Secret ($SECRET)…"
# Keys, then KEY=value lines. Every value the installer and the secrets Job generate is one line;
# a value with a newline cannot be written as an env line, so it is refused rather than mangled.
# shellcheck disable=SC2016  # go templates, not shell expansions
KEYS_TPL='go-template={{range $k, $v := .data}}{{$k}}{{"\n"}}{{end}}'
# shellcheck disable=SC2016
ENV_TPL='go-template={{range $k, $v := .data}}{{$k}}={{$v | base64decode}}{{"\n"}}{{end}}'
k get secret "$SECRET" -o "$KEYS_TPL" >"$WORK/keys"
[ -s "$WORK/keys" ] || die "secret/$SECRET is empty or unreadable."
k get secret "$SECRET" -o "$ENV_TPL" >"$WORK/b/env"
[ "$(wc -l <"$WORK/b/env")" -eq "$(wc -l <"$WORK/keys")" ] ||
	die "secret/$SECRET holds a value with a line break, which an env line cannot hold. Nothing was written."
SECRET_KEYS="$(tr '\n' ' ' <"$WORK/keys" | sed 's/ $//')"
grep -qx ALETHIA_VERSION "$WORK/keys" && die "secret/$SECRET holds ALETHIA_VERSION; the version is the chart's to set, so remove that key first."
printf 'ALETHIA_VERSION=%s\n' "$VERSION" >>"$WORK/b/env"

log "Dumping database roles…"
# The superuser is created by the Postgres image on a fresh volume, so it is left out at restore;
# every other role (the app role the row-level policies grant to) is kept with its password hash.
k exec "$PG_POD" -c postgres -- pg_dumpall -U "$DB_USER" --roles-only >"$WORK/b/roles.sql" ||
	die "pg_dumpall --roles-only failed."

log "Dumping the database ($DB_NAME)…"
k exec "$PG_POD" -c postgres -- pg_dump -U "$DB_USER" -d "$DB_NAME" --format=custom >"$WORK/b/postgres.dump" ||
	die "pg_dump failed."
[ -s "$WORK/b/postgres.dump" ] || die "pg_dump wrote nothing."

log "Copying the object store (scaled to zero for the copy)…"
store_stop
helper_start "$HELPER" ro
k exec "$HELPER" -- tar -C /data -czf - . >"$WORK/b/objects.tar.gz" || die "copying the object store failed."
gzip -t "$WORK/b/objects.tar.gz" 2>/dev/null || die "the object store copy is not a complete gzip stream."
helper_delete "$HELPER"
store_start

FILES="env roles.sql postgres.dump objects.tar.gz"
{
	printf 'format %s\n' "$BACKUP_FORMAT"
	printf 'created %s\n' "$STAMP"
	printf 'alethia_version %s\n' "$VERSION"
	printf 'commit %s\n' "$COMMIT"
	printf 'project %s\n' "$REL"
	printf 'db_user %s\n' "$DB_USER"
	printf 'db_name %s\n' "$DB_NAME"
	printf 'source helm\n'
	printf 'namespace %s\n' "$NS"
	printf 'secret_keys %s\n' "$SECRET_KEYS"
	printf 'files %s\n' "$FILES"
} >"$WORK/b/MANIFEST"

(
	cd "$WORK/b"
	for f in MANIFEST $FILES; do
		printf '%s  %s\n' "$(sha256_of "$f")" "$f"
	done
) >"$WORK/b/SHA256SUMS"

# shellcheck disable=SC2086
tar -C "$WORK/b" -cf "$WORK/$NAME.tar" MANIFEST SHA256SUMS $FILES
printf '%s  %s\n' "$(sha256_of "$WORK/$NAME.tar")" "$NAME.tar" >"$WORK/$NAME.tar.sha256"

log "Verifying the archive against the compose format…"
sh "$ROOT/deploy/selfhost/restore.sh" --verify-only "$WORK/$NAME.tar" >/dev/null ||
	die "the archive failed deploy/selfhost/restore.sh --verify-only; nothing was written."

mv "$WORK/$NAME.tar.sha256" "$OUT/$NAME.tar.sha256"
mv "$WORK/$NAME.tar" "$OUT/$NAME.tar"

log "Backup written: $OUT/$NAME.tar"
printf '  Release %s, version %s. It contains every instance secret: store it as you store them.\n' "$REL" "$VERSION"
printf '  Restore: sh %s/deploy/helm/restore.sh -n %s -r %s %s/%s.tar\n' "$ROOT" "$NS" "$REL" "$OUT" "$NAME"
