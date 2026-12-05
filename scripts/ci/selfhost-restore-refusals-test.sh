#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# Install CI, leg L1 (hermetic): deploy/selfhost/restore.sh refuses before it changes anything.
# No Docker: `docker` and `sudo` are replaced on PATH by shims that log every call, and the test
# asserts what restore.sh asked of them. The live round trip (selfhost-backup-restore.sh, leg L2)
# proves the same refusals against a real instance; this one runs on every PR in seconds.
#
#   scripts/ci/selfhost-restore-refusals-test.sh
#
# Cases, each with its expected exit code:
#   usage (no archive)                                  64
#   a damaged archive (does not match its .sha256)      2   even with --force
#   a file inside that does not match SHA256SUMS        2   even with --force
#   an entry the MANIFEST does not account for          2
#   a .env whose ALETHIA_VERSION disagrees with MANIFEST 2
#   a good archive onto a checkout that has a .env      3   without --force
#   a good archive onto a host with a data volume       3   without --force
# For every case, restore.sh must not have run any docker command other than `volume inspect`, and
# must not have written .env.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT

fails=0
pass() { printf '\033[32m✓\033[0m %s\n' "$*"; }
fail() { printf '\033[31m✗ %s\033[0m\n' "$*" >&2; fails=$((fails + 1)); }

sha() { if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | awk '{print $1}'; else shasum -a 256 "$1" | awk '{print $1}'; fi; }

# A checkout restore.sh can run from: only the files it reads.
CO="$T/checkout"
mkdir -p "$CO/deploy/selfhost"
cp "$ROOT/deploy/selfhost/restore.sh" "$CO/deploy/selfhost/"
printf '{ "version": "0.0.0" }\n' >"$CO/deploy/releases.json"

# Shims. FAKE_VOLUMES names the volumes `docker volume inspect` reports as present.
BIN="$T/bin"
mkdir -p "$BIN"
cat >"$BIN/docker" <<'EOF'
#!/bin/sh
printf '%s\n' "$*" >>"$SHIM_LOG"
if [ "$1" = volume ] && [ "$2" = inspect ]; then
	for v in $FAKE_VOLUMES; do [ "$v" = "$3" ] && exit 0; done
	exit 1
fi
exit 0
EOF
cat >"$BIN/sudo" <<'EOF'
#!/bin/sh
exec "$@"
EOF
chmod +x "$BIN/docker" "$BIN/sudo"

# make_archive DIR NAME [MUTATION] — a well-formed backup archive (with its .sha256) built the way
# backup.sh builds one, then optionally broken by MUTATION.
make_archive() {
	local d="$1/src" name="$2" mutation="${3:-}"
	rm -rf "$d"
	mkdir -p "$d"
	printf 'ALETHIA_VERSION=1.2.3\nALETHIA_DB_USER=alethia\n' >"$d/env"
	printf -- '-- roles\n' >"$d/roles.sql"
	printf 'PGDMP' >"$d/postgres.dump"
	(cd "$d" && tar -czf objects.tar.gz env)
	local manifest_version=1.2.3
	[ "$mutation" != version-mismatch ] || manifest_version=1.2.4
	printf 'format 1\ncreated 20270101T000000Z\nalethia_version %s\ncommit abc\nproject alethia\ndb_user alethia\ndb_name alethia\nfiles env roles.sql postgres.dump objects.tar.gz\n' "$manifest_version" >"$d/MANIFEST"
	(cd "$d" && for f in MANIFEST env roles.sql postgres.dump objects.tar.gz; do printf '%s  %s\n' "$(sha "$f")" "$f"; done) >"$d/SHA256SUMS"
	local extra=""
	case "$mutation" in
		tampered) printf 'x' >>"$d/roles.sql" ;;
		extra-entry) printf 'surprise\n' >"$d/notes.txt"; extra="notes.txt" ;;
	esac
	# shellcheck disable=SC2086
	(cd "$d" && tar -cf "$1/$name" MANIFEST SHA256SUMS env roles.sql postgres.dump objects.tar.gz $extra)
	printf '%s  %s\n' "$(sha "$1/$name")" "$name" >"$1/$name.sha256"
	if [ "$mutation" = damaged ]; then printf 'x' >>"$1/$name"; fi
	return 0
}

# run_case NAME WANT_EXIT [restore.sh args…] — run restore.sh in the checkout with the shims.
run_case() {
	local name="$1" want="$2"
	shift 2
	: >"$T/shim.log"
	local got=0
	(cd "$CO" && PATH="$BIN:$PATH" SHIM_LOG="$T/shim.log" FAKE_VOLUMES="${FAKE_VOLUMES:-}" \
		sh deploy/selfhost/restore.sh "$@") >"$T/out.log" 2>&1 || got=$?
	if [ "$got" -ne "$want" ]; then
		fail "$name: exit $got, expected $want"
		sed 's/^/    /' "$T/out.log" >&2
		return 0
	fi
	if grep -v '^volume inspect ' "$T/shim.log" | grep -q .; then
		fail "$name: refused, but ran docker commands first:"
		sed 's/^/    /' "$T/shim.log" >&2
		return 0
	fi
	pass "$name: exit $want, no change made"
}

A="$T/archives"
mkdir -p "$A"
make_archive "$A" good.tar
make_archive "$A" damaged.tar damaged
make_archive "$A" tampered.tar tampered
rm -f "$A/tampered.tar.sha256" # the inner check is the one under test
make_archive "$A" extra.tar extra-entry
make_archive "$A" version.tar version-mismatch

run_case "usage" 64
run_case "damaged archive (--force)" 2 --force "$A/damaged.tar"
run_case "tampered file (--force)" 2 --force "$A/tampered.tar"
run_case "unexpected entry" 2 "$A/extra.tar"
run_case ".env and MANIFEST disagree on the version" 2 "$A/version.tar"

printf 'ALETHIA_VERSION=9.9.9\n' >"$CO/.env"
before="$(sha "$CO/.env")"
run_case "good archive onto a checkout with a .env" 3 "$A/good.tar"
if [ "$(sha "$CO/.env")" = "$before" ]; then pass "the existing .env is untouched"; else fail "restore.sh changed the existing .env"; fi
rm -f "$CO/.env"

FAKE_VOLUMES="alethia_postgres-data" run_case "good archive onto a host with a data volume" 3 "$A/good.tar"
if [ ! -e "$CO/.env" ]; then pass "no .env was written"; else fail "restore.sh wrote .env before refusing"; fi

if [ "$fails" -ne 0 ]; then
	echo "$fails case(s) failed" >&2
	exit 1
fi
echo "restore.sh refusals: all cases pass"
