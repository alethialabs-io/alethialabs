#!/bin/sh
# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# Back up a self-hosted Alethia instance: the database, the object store and the instance's .env.
# POSIX sh: it needs only a shell, tar, a SHA-256 tool and docker compose. Run it as the user that
# runs the stack (it uses sudo for docker and .env when not root, like deploy/install.sh):
#
#   sh /opt/alethia/deploy/selfhost/backup.sh                 # writes into /opt/alethia/backups
#   sh /opt/alethia/deploy/selfhost/backup.sh --out /srv/bak  # writes into /srv/bak
#
# What one backup holds, in one tar archive named alethia-backup-<UTC time>-<version>.tar:
#
#   MANIFEST      format, time, ALETHIA_VERSION, the checkout's commit, the files below
#   env           the instance's .env. It holds every instance secret, and a restore needs them:
#                 stored credentials are encrypted under ALETHIA_CRED_ENCRYPTION_KEY. Keep the
#                 archive as you would keep the secrets themselves.
#   roles.sql     the database roles other than the superuser (pg_dumpall --roles-only)
#   postgres.dump the application database (pg_dump, custom format)
#   openfga.dump  the OpenFGA database, when the `enterprise` profile is running
#   objects.tar.gz the object store's data directory, copied while the store is stopped
#   SHA256SUMS    a SHA-256 checksum of every file above
#
# Next to the archive it writes <archive>.sha256, the checksum of the archive itself.
# deploy/selfhost/restore.sh verifies both before it changes anything.
#
# The database is dumped while the stack runs (pg_dump takes a consistent snapshot). The object
# store is stopped for the copy and started again afterwards, also when the copy fails, and the script
# returns only once the store serves objects again; the console
# and the runner retry storage calls, so the stop shows as a short storage outage, not an error.
#
# A backup that stays on the VM does not survive losing the VM: copy the archive and its .sha256
# somewhere else.
#
# Running it again is safe: every run writes a new archive and never changes an earlier one. The
# archive is written under a temporary name and renamed only when it is complete.
# Nothing here prints a secret value.
#
# Env: ALETHIA_COMPOSE_FILES — the compose files the stack runs with (default: the files
#      deploy/install.sh uses). COMPOSE_PROJECT_NAME — the compose project (default: alethia).
set -eu

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"

log() { printf '\033[1m▸ %s\033[0m\n' "$1"; }
die() { printf '\033[31m✗ %s\033[0m\n' "$1" >&2; exit 1; }

SUDO=""
[ "$(id -u)" -eq 0 ] || SUDO="sudo"
export SUDO

# shellcheck source=SCRIPTDIR/secrets.sh
. deploy/selfhost/secrets.sh

COMPOSE_FILES="${ALETHIA_COMPOSE_FILES:--f docker-compose.yml -f deploy/selfhost/docker-compose.selfhost.yml}"
PROJECT="${COMPOSE_PROJECT_NAME:-alethia}"
# The image the object-store copy runs in. The stack already pulled it for Postgres, and it has tar.
TAR_IMAGE="postgres:17-alpine"
BACKUP_FORMAT=1

# compose ARGS… — docker compose with the stack's files. COMPOSE_FILES is split on purpose.
compose() {
	# shellcheck disable=SC2086
	$SUDO docker compose -p "$PROJECT" $COMPOSE_FILES "$@"
}

# sha256_of FILE — the hex SHA-256 of FILE.
sha256_of() {
	if command -v sha256sum >/dev/null 2>&1; then
		sha256sum "$1" | awk '{print $1}'
	else
		shasum -a 256 "$1" | awk '{print $1}'
	fi
}

# running SERVICE — succeeds when SERVICE has a running container in the project.
running() {
	[ -n "$(compose ps -q --status running "$1" 2>/dev/null)" ]
}

# store_serving — succeeds when the object store serves again: its volume server has registered
# with the master (without that, no stored object can be read) and the S3 port answers HTTP (any
# status: an anonymous request is refused with 403, which still means the gateway is up). Asked
# from inside the container, whose image ships curl, so it needs no published port.
store_serving() {
	# shellcheck disable=SC2016  # expanded by the container's shell, not this one
	compose exec -T seaweedfs sh -c '
		curl -fsS http://localhost:9333/dir/status | grep -q "\"Url\"" &&
		[ "$(curl -s -o /dev/null -w "%{http_code}" http://localhost:8333/)" != 000 ]
	' >/dev/null 2>&1
}

# wait_store_serving SECONDS — wait up to SECONDS for store_serving. A started container is not a
# serving store: for some seconds after a start the master is still electing itself and no volume
# is registered, so an object read fails. The backup is not done until that outage has ended.
wait_store_serving() {
	_waited=0
	until store_serving; do
		[ "$_waited" -lt "$1" ] || return 1
		sleep 2
		_waited=$((_waited + 2))
	done
}

usage() {
	printf 'Usage: sh %s [--out DIR]\n' "$0" >&2
	exit 64
}

OUT="$ROOT/backups"
while [ $# -gt 0 ]; do
	case "$1" in
		--out) [ $# -ge 2 ] || usage; OUT="$2"; shift 2 ;;
		-h | --help) usage ;;
		*) usage ;;
	esac
done

command -v docker >/dev/null 2>&1 || die "docker is required"
[ -f .env ] || die "no .env in $ROOT — there is no instance here to back up."
running postgres || die "the postgres service is not running — start the stack first (deploy/install.sh)."

DB_USER="$(env_get ALETHIA_DB_USER .env)"
DB_USER="${DB_USER:-alethia}"
DB_NAME="$(env_get ALETHIA_DB_NAME .env)"
DB_NAME="${DB_NAME:-alethia}"
VERSION="$(env_get ALETHIA_VERSION .env)"
[ -n "$VERSION" ] || die ".env records no ALETHIA_VERSION, so a restore could not tell which release to run."
case "$VERSION" in
	*[!A-Za-z0-9._-]*) die ".env's ALETHIA_VERSION is not an image tag." ;;
esac
[ "$VERSION" != latest ] || printf '\033[33m! ALETHIA_VERSION is "latest": a restore pulls whatever "latest" is then, not this build. Pin a release (ALETHIA_VERSION=X.Y.Z deploy/install.sh) before relying on this backup.\033[0m\n' >&2
COMMIT="$(git -C "$ROOT" rev-parse HEAD 2>/dev/null || echo unknown)"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
NAME="alethia-backup-$STAMP-$VERSION"

umask 077
mkdir -p "$OUT" 2>/dev/null && [ -w "$OUT" ] || die "cannot write to $OUT — run this with sudo, or pass --out a directory you can write."
OUT="$(cd "$OUT" && pwd)"
[ ! -e "$OUT/$NAME.tar" ] || die "$OUT/$NAME.tar already exists — not overwriting it."

# The work directory sits next to the archive, so the final rename stays on one filesystem.
WORK="$(mktemp -d "$OUT/.backup-$STAMP.XXXXXX")"
STORE_STOPPED=0
cleanup() {
	if [ "$STORE_STOPPED" -eq 1 ]; then
		compose start seaweedfs >/dev/null 2>&1 || printf '\033[31m✗ could not start the object store again; start it with: docker compose -p %s … start seaweedfs\033[0m\n' "$PROJECT" >&2
	fi
	rm -rf "$WORK"
}
trap cleanup EXIT
trap 'exit 130' INT TERM
mkdir "$WORK/b"

log "Copying .env…"
# shellcheck disable=SC2016
$SUDO sh -c 'cat "$1"' sh .env >"$WORK/b/env"

log "Dumping database roles…"
# The superuser is created by the Postgres image from .env on a fresh volume, so it is left out;
# every other role (the app role the row-level policies grant to) is kept with its password hash.
compose exec -T postgres pg_dumpall -U "$DB_USER" --roles-only >"$WORK/b/roles.sql" ||
	die "pg_dumpall --roles-only failed."

log "Dumping the database ($DB_NAME)…"
compose exec -T postgres pg_dump -U "$DB_USER" -d "$DB_NAME" --format=custom >"$WORK/b/postgres.dump" ||
	die "pg_dump failed."
[ -s "$WORK/b/postgres.dump" ] || die "pg_dump wrote nothing."

FILES="env roles.sql postgres.dump"
if running openfga-db; then
	log "Dumping the OpenFGA database…"
	compose exec -T openfga-db pg_dump -U openfga -d openfga --format=custom >"$WORK/b/openfga.dump" ||
		die "pg_dump of the OpenFGA database failed."
	FILES="$FILES openfga.dump"
fi

STORE_VOLUME="${PROJECT}_seaweedfs-data"
$SUDO docker volume inspect "$STORE_VOLUME" >/dev/null 2>&1 || die "the object store's volume $STORE_VOLUME does not exist."
log "Copying the object store (stopped for the copy)…"
if running seaweedfs; then
	compose stop seaweedfs >/dev/null
	STORE_STOPPED=1
fi
$SUDO docker run --rm --network none --entrypoint sh \
	-v "$STORE_VOLUME:/data:ro" -v "$WORK/b:/backup" \
	"$TAR_IMAGE" -c 'tar -C /data -czf /backup/objects.tar.gz .' ||
	die "copying the object store failed."
if [ "$STORE_STOPPED" -eq 1 ]; then
	compose start seaweedfs >/dev/null
	STORE_STOPPED=0
	wait_store_serving 180 ||
		die "the object store was started again but is not serving objects after 180s — check: docker compose -p $PROJECT … logs seaweedfs"
fi
FILES="$FILES objects.tar.gz"
# The copy ran as root inside the container; give the file back to whoever runs this script.
$SUDO chown "$(id -u):$(id -g)" "$WORK/b/objects.tar.gz"

{
	printf 'format %s\n' "$BACKUP_FORMAT"
	printf 'created %s\n' "$STAMP"
	printf 'alethia_version %s\n' "$VERSION"
	printf 'commit %s\n' "$COMMIT"
	printf 'project %s\n' "$PROJECT"
	printf 'db_user %s\n' "$DB_USER"
	printf 'db_name %s\n' "$DB_NAME"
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
mv "$WORK/$NAME.tar.sha256" "$OUT/$NAME.tar.sha256"
mv "$WORK/$NAME.tar" "$OUT/$NAME.tar"

log "Backup written: $OUT/$NAME.tar"
printf '  ALETHIA_VERSION %s. It contains every instance secret: store it as you store them.\n' "$VERSION"
printf '  Restore: sh %s/deploy/selfhost/restore.sh %s/%s.tar\n' "$ROOT" "$OUT" "$NAME"
