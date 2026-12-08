#!/bin/sh
# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# Restore a self-hosted Alethia instance from an archive deploy/selfhost/backup.sh wrote, and bring
# the stack up at the ALETHIA_VERSION the backup recorded. POSIX sh: it needs only a shell, tar, a
# SHA-256 tool and docker compose. Run it as the user that runs the stack (it uses sudo for docker
# and .env when not root, like deploy/install.sh):
#
#   sh /opt/alethia/deploy/selfhost/restore.sh /srv/bak/alethia-backup-<time>-<version>.tar
#
# On a clean VM: install Docker with the compose plugin, clone the repository at the release the
# backup names (git clone --branch v<version> https://github.com/alethialabs-io/alethialabs.git
# /opt/alethia), then run this script from that clone. Do not run deploy/install.sh first: it
# creates a new instance, and this script refuses to restore over one.
#
# What it does, in order. Nothing is changed before step 3.
#   1. Verifies the archive: <archive>.sha256 when it is there, then the SHA256SUMS inside, then
#      that the archive holds only the files its MANIFEST names.
#   2. Refuses to continue when this checkout already has an instance: a .env, or any of the
#      stack's data volumes. --force replaces it: its containers and data volumes are removed and
#      its .env is kept as .env.replaced-<UTC time>. Take a backup of it first.
#   3. Writes the backup's .env, creates the data volumes, loads the object store, starts Postgres,
#      restores the database roles and the database (and OpenFGA's, when the backup has it).
#   4. Starts the whole stack at the recorded ALETHIA_VERSION (skipped with --no-start). The
#      `migrate` one-shot runs first, as on every start, and finds the schema already current.
#
# Running it again with --force restores the same state again. Nothing here prints a secret value.
#
# --verify-only runs step 1 alone and exits: it needs no docker and changes nothing. It is the one
# definition of the archive format: deploy/helm/restore.sh verifies an archive with it before a
# restore into a cluster, and deploy/helm/backup.sh checks every archive it writes with it, so a
# compose archive and a chart archive are refused for the same reasons.
#
# Exit codes: 0 restored · 2 the archive failed verification · 3 the target already has an
# instance and --force was not given · 64 usage · 1 anything else.
#
# Env: ALETHIA_COMPOSE_FILES — the compose files the stack runs with (default: the files
#      deploy/install.sh uses). COMPOSE_PROJECT_NAME — the compose project (default: the one the
#      backup recorded).
set -eu

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"

log() { printf '\033[1m▸ %s\033[0m\n' "$1"; }
warn() { printf '\033[33m! %s\033[0m\n' "$1" >&2; }
die() { printf '\033[31m✗ %s\033[0m\n' "$1" >&2; exit "${2:-1}"; }

SUDO=""
[ "$(id -u)" -eq 0 ] || SUDO="sudo"
export SUDO

COMPOSE_FILES="${ALETHIA_COMPOSE_FILES:--f docker-compose.yml -f deploy/selfhost/docker-compose.selfhost.yml}"
# The image the object-store load runs in; the stack runs it for Postgres anyway, and it has tar.
TAR_IMAGE="postgres:17-alpine"
DATA_VOLUMES="postgres-data seaweedfs-data openfga-data"
READY_TIMEOUT="${ALETHIA_RESTORE_TIMEOUT:-180}"

usage() {
	printf 'Usage: sh %s [--force] [--no-start] [--verify-only] <archive.tar>\n' "$0" >&2
	exit 64
}

FORCE=0
START=1
VERIFY_ONLY=0
ARCHIVE=""
while [ $# -gt 0 ]; do
	case "$1" in
		--force) FORCE=1; shift ;;
		--no-start) START=0; shift ;;
		--verify-only) VERIFY_ONLY=1; shift ;;
		-h | --help) usage ;;
		-*) usage ;;
		*) [ -z "$ARCHIVE" ] || usage; ARCHIVE="$1"; shift ;;
	esac
done
[ -n "$ARCHIVE" ] || usage
[ -f "$ARCHIVE" ] || die "no such archive: $ARCHIVE" 64
ARCHIVE="$(cd "$(dirname "$ARCHIVE")" && pwd)/$(basename "$ARCHIVE")"
[ "$VERIFY_ONLY" -eq 1 ] || command -v docker >/dev/null 2>&1 || die "docker is required"

# sha256_of FILE — the hex SHA-256 of FILE.
sha256_of() {
	if command -v sha256sum >/dev/null 2>&1; then
		sha256sum "$1" | awk '{print $1}'
	else
		shasum -a 256 "$1" | awk '{print $1}'
	fi
}

umask 077
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
trap 'exit 130' INT TERM

# ── 1. verify ─────────────────────────────────────────────────────────────────────────────────
log "Verifying $(basename "$ARCHIVE")…"
if [ -f "$ARCHIVE.sha256" ]; then
	want="$(awk 'NR == 1 {print $1}' "$ARCHIVE.sha256")"
	[ "$want" = "$(sha256_of "$ARCHIVE")" ] || die "the archive does not match $ARCHIVE.sha256 — it is damaged or not the file that was backed up." 2
else
	warn "no $(basename "$ARCHIVE").sha256 next to the archive; verifying the checksums inside it only."
fi

ALLOWED="MANIFEST SHA256SUMS env roles.sql postgres.dump openfga.dump objects.tar.gz"
entries="$(tar -tf "$ARCHIVE" 2>/dev/null)" || die "$ARCHIVE is not a tar archive." 2
for entry in $entries; do
	case " $ALLOWED " in
		*" $entry "*) ;;
		*) die "the archive holds an unexpected entry ($entry); it was not written by backup.sh." 2 ;;
	esac
done
mkdir "$WORK/b"
tar -C "$WORK/b" -xf "$ARCHIVE" || die "could not unpack $ARCHIVE." 2

[ -f "$WORK/b/MANIFEST" ] && [ -f "$WORK/b/SHA256SUMS" ] || die "the archive has no MANIFEST or SHA256SUMS." 2
# manifest KEY — the value of KEY in the backup's MANIFEST.
manifest() { sed -n "s/^$1 //p" "$WORK/b/MANIFEST" | head -n 1; }
[ "$(manifest format)" = 1 ] || die "unknown backup format '$(manifest format)'; this restore.sh reads format 1." 2
FILES="$(manifest files)"
for f in MANIFEST $FILES; do
	want="$(awk -v f="$f" '$2 == f {print $1}' "$WORK/b/SHA256SUMS")"
	[ -n "$want" ] || die "SHA256SUMS does not list $f." 2
	[ -f "$WORK/b/$f" ] || die "the archive is missing $f." 2
	[ "$want" = "$(sha256_of "$WORK/b/$f")" ] || die "$f does not match its checksum — the archive is damaged." 2
done
for f in env roles.sql postgres.dump objects.tar.gz; do
	case " $FILES " in *" $f "*) ;; *) die "the archive's MANIFEST does not name $f." 2 ;; esac
done

VERSION="$(manifest alethia_version)"
case "$VERSION" in
	'' | *[!A-Za-z0-9._-]*) die "the MANIFEST's alethia_version is not an image tag." 2 ;;
esac
DB_USER="$(manifest db_user)"
DB_NAME="$(manifest db_name)"
PROJECT="${COMPOSE_PROJECT_NAME:-$(manifest project)}"
PROJECT="${PROJECT:-alethia}"
# The version .env pins must be the one the MANIFEST records; restoring one and running another
# would put a different release's code over this schema.
env_version="$(sed -n 's/^ALETHIA_VERSION=//p' "$WORK/b/env" | tail -n 1 | sed -e 's/^"\(.*\)"$/\1/' -e "s/^'\(.*\)'\$/\1/")"
[ "$env_version" = "$VERSION" ] || die "the backup's .env pins ALETHIA_VERSION=$env_version but its MANIFEST records $VERSION." 2
log "Archive verified: ALETHIA_VERSION $VERSION, taken $(manifest created), files: $FILES"
[ "$VERIFY_ONLY" -eq 0 ] || exit 0

# compose ARGS… — docker compose with the stack's files, this backup's project and, when the backup
# has OpenFGA, the `enterprise` profile. COMPOSE_FILES is split on purpose.
PROFILE_ARGS=""
case " $FILES " in *" openfga.dump "*) PROFILE_ARGS="--profile enterprise" ;; esac
compose() {
	# shellcheck disable=SC2086
	$SUDO docker compose -p "$PROJECT" $COMPOSE_FILES $PROFILE_ARGS "$@"
}

# ── 2. the target ─────────────────────────────────────────────────────────────────────────────
present=""
[ ! -e .env ] || present="$present $ROOT/.env"
for v in $DATA_VOLUMES; do
	if $SUDO docker volume inspect "${PROJECT}_$v" >/dev/null 2>&1; then present="$present volume:${PROJECT}_$v"; fi
done
if [ -n "$present" ]; then
	if [ "$FORCE" -ne 1 ]; then
		die "this checkout already has an instance (${present# }). Nothing was changed. Restore onto a clean VM, or pass --force to REPLACE that instance's data — take a backup of it first." 3
	fi
	warn "--force: replacing the existing instance (${present# })."
	ids="$($SUDO docker ps -aq --filter "label=com.docker.compose.project=$PROJECT")"
	if [ -n "$ids" ]; then
		# shellcheck disable=SC2086
		$SUDO docker rm -f $ids >/dev/null
	fi
	for v in $DATA_VOLUMES; do
		if $SUDO docker volume inspect "${PROJECT}_$v" >/dev/null 2>&1; then
			$SUDO docker volume rm "${PROJECT}_$v" >/dev/null
		fi
	done
	if [ -e .env ]; then
		kept=".env.replaced-$(date -u +%Y%m%dT%H%M%SZ)"
		$SUDO mv .env "$kept"
		log "The replaced instance's .env is kept as $ROOT/$kept"
	fi
fi

# ── 3. load ───────────────────────────────────────────────────────────────────────────────────
releases_version="$(sed -n 's/^[[:space:]]*"version":[[:space:]]*"\([^"]*\)".*/\1/p' deploy/releases.json 2>/dev/null | head -n 1)"
if [ -n "$releases_version" ] && [ "$releases_version" != 0.0.0 ] && [ "$releases_version" != "$VERSION" ]; then
	warn "this checkout is release $releases_version but the backup runs $VERSION; check out v$VERSION so the compose files match the images."
fi

log "Writing .env from the backup…"
# shellcheck disable=SC2016
$SUDO sh -c 'umask 077 && cat "$1" > "$2"' sh "$WORK/b/env" .env

log "Pulling the images for $VERSION…"
compose pull --quiet

log "Creating the data volumes and loading the object store…"
compose create postgres seaweedfs >/dev/null
$SUDO docker run --rm --network none --entrypoint sh \
	-v "${PROJECT}_seaweedfs-data:/data" -v "$WORK/b:/backup:ro" \
	"$TAR_IMAGE" -c 'tar -C /data -xzf /backup/objects.tar.gz' ||
	die "loading the object store failed."

# wait_for_postgres SERVICE USER DB — wait until SERVICE accepts TCP connections. TCP, not the
# socket: on a fresh volume the image's init step runs a socket-only server first and then restarts.
wait_for_postgres() {
	_waited=0
	until compose exec -T "$1" pg_isready -q -h 127.0.0.1 -U "$2" -d "$3" >/dev/null 2>&1; do
		[ "$_waited" -lt "$READY_TIMEOUT" ] || die "$1 did not become ready within ${READY_TIMEOUT}s."
		sleep 2
		_waited=$((_waited + 2))
	done
}

log "Starting Postgres…"
compose up -d postgres >/dev/null
wait_for_postgres postgres "$DB_USER" "$DB_NAME"

log "Restoring the database roles…"
# The superuser already exists (the image created it from .env); every other role is created here,
# so the policies and grants in the dump find the roles they name.
awk -v su="$DB_USER" '
	{ line = $0; gsub(/"/, "", line) }
	line ~ ("^(CREATE|ALTER) ROLE " su "( |;)") { next }
	{ print }
' "$WORK/b/roles.sql" |
	compose exec -T postgres psql -v ON_ERROR_STOP=1 -X -q -U "$DB_USER" -d "$DB_NAME" >/dev/null ||
	die "restoring the database roles failed."

log "Restoring the database ($DB_NAME)…"
compose exec -T postgres pg_restore -U "$DB_USER" -d "$DB_NAME" --exit-on-error --single-transaction <"$WORK/b/postgres.dump" ||
	die "pg_restore failed; the database was left empty (the restore runs in one transaction). Re-run with --force once the cause is fixed."

case " $FILES " in
	*" openfga.dump "*)
		log "Restoring the OpenFGA database…"
		compose up -d openfga-db >/dev/null
		wait_for_postgres openfga-db openfga openfga
		compose exec -T openfga-db pg_restore -U openfga -d openfga --exit-on-error --single-transaction <"$WORK/b/openfga.dump" ||
			die "pg_restore of the OpenFGA database failed."
		;;
esac

# ── 4. start ──────────────────────────────────────────────────────────────────────────────────
if [ "$START" -eq 1 ]; then
	log "Starting the stack at $VERSION…"
	compose up -d --remove-orphans
	log "Restored. The stack is starting at ALETHIA_VERSION $VERSION."
else
	log "Restored the data. Start the stack with: docker compose -p $PROJECT $COMPOSE_FILES up -d"
fi
