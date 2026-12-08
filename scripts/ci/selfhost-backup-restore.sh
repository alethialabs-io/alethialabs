#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# Install CI: deploy/selfhost/backup.sh and restore.sh against a real, throwaway instance. Used by
# legs L2 (.github/workflows/selfhost-compose.yml) and L3 (selfhost-release.yml). CI only: it
# removes the instance it backs up, as losing the VM would.
#
#   scripts/ci/selfhost-backup-restore.sh <repo-url> <ref>
#
# <repo-url> and <ref> are what a clean VM clones before it restores: L2 passes this checkout
# (file://…, the branch selfhost-install.sh made), L3 GitHub at the release tag.
#
# The round trip:
#   1. Seed a probe row in the database and a probe object in the object store.
#   2. Back up. The archive's .sha256 sidecar verifies.
#   3. Refusals that must leave the running instance untouched:
#        a damaged archive (sidecar mismatch)            → exit 2, even with --force
#        a tampered file under an intact archive          → exit 2, even with --force
#        a good archive onto this non-empty instance      → exit 3 without --force
#   4. Change the data after the backup (a second row, the object deleted).
#   5. Lose the VM: `down -v`, the instance directory removed. Clone <ref> afresh and restore into
#      it. The stack comes up healthy at the recorded version with a runner online; the probe row
#      and object are back, and the post-backup row is gone.
#   6. Restore the same archive again with --force (idempotent), assert again.
#   7. Back up the restored instance: a second, distinct archive.
#
# Env: ALETHIA_DIR (default /opt/alethia) · RESTORE_DIR (default /opt/alethia-restored) ·
#      BACKUP_DIR (default $RUNNER_TEMP/selfhost-backups) · MAX_RESTARTS for the asserts (default 0)
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
# shellcheck source=scripts/ci/selfhost-lib.sh
. "$ROOT/scripts/ci/selfhost-lib.sh"

REPO_URL="${1:?usage: $0 <repo-url> <ref>}"
REF="${2:?usage: $0 <repo-url> <ref>}"
ALETHIA_DIR="${ALETHIA_DIR:-/opt/alethia}"
RESTORE_DIR="${RESTORE_DIR:-/opt/alethia-restored}"
BACKUP_DIR="${BACKUP_DIR:-${RUNNER_TEMP:-/tmp}/selfhost-backups}"
MAX_RESTARTS="${MAX_RESTARTS:-0}"
BUCKET="ci-restore-probe"
KEY="probe.txt"

mask_instance_secrets "$ALETHIA_DIR"
trap diagnostics_on_failure EXIT

# expect_exit CODE CMD… — run CMD and require exit CODE.
expect_exit() {
	local want="$1" got=0
	shift
	"$@" || got=$?
	[ "$got" -eq "$want" ] || ci_fail "expected exit $want from: $*  (got $got)"
	ci_pass "exit $want from: $*"
}

# probe_rows DIR — the probe table's values, sorted, comma-separated.
probe_rows() {
	psql_query "$1" "SELECT string_agg(v, ',' ORDER BY v) FROM ci_restore_probe"
}

ci_log "1. seed the probe data"
# The leading 0 sorts the marker ahead of 'after-backup' (step 4), so probe_rows' ORDER BY gives
# "$marker,after-backup" whatever hex digits openssl draws. A bare hex marker starting b-f sorted
# after it and failed step 4 on 5 runs in 16.
marker="0$(openssl rand -hex 8)"
psql_query "$ALETHIA_DIR" "CREATE TABLE IF NOT EXISTS ci_restore_probe (v text PRIMARY KEY); INSERT INTO ci_restore_probe VALUES ('$marker')" >/dev/null
s3 "$ALETHIA_DIR" s3 mb "s3://$BUCKET" >/dev/null
printf '%s' "$marker" | s3 "$ALETHIA_DIR" s3 cp - "s3://$BUCKET/$KEY" >/dev/null
[ "$(s3 "$ALETHIA_DIR" s3 cp "s3://$BUCKET/$KEY" -)" = "$marker" ] || ci_fail "the probe object did not read back"
ci_pass "probe row and object written"

ci_log "2. back up"
sudo rm -rf "$BACKUP_DIR"
sudo mkdir -p "$BACKUP_DIR"
sudo sh "$ALETHIA_DIR/deploy/selfhost/backup.sh" --out "$BACKUP_DIR"
archive="$(sudo find "$BACKUP_DIR" -maxdepth 1 -name 'alethia-backup-*.tar' | sort | tail -n 1)"
[ -n "$archive" ] || ci_fail "backup.sh wrote no archive into $BACKUP_DIR"
sudo test -f "$archive.sha256" || ci_fail "backup.sh wrote no .sha256 next to the archive"
(cd "$BACKUP_DIR" && sudo sha256sum -c "$(basename "$archive").sha256") || ci_fail "the archive does not match its .sha256"
[ "$(sudo stat -c %a "$archive")" = 600 ] || ci_fail "the archive holds every instance secret but is not mode 600"
ci_pass "archive $(basename "$archive") verifies"
# The stack keeps serving after the object store's stop/start.
bash "$ROOT/scripts/ci/selfhost-assert.sh" --skip-mcp --max-restarts "$MAX_RESTARTS"
[ "$(s3 "$ALETHIA_DIR" s3 cp "s3://$BUCKET/$KEY" -)" = "$marker" ] || ci_fail "the probe object is unreadable after the backup"

ci_log "3. refusals leave the running instance untouched"
bad="$(sudo mktemp -d)"
# a) The archive itself damaged: one byte flipped in the middle; the sidecar no longer matches.
sudo cp "$archive" "$bad/damaged.tar"
sudo cp "$archive.sha256" "$bad/damaged.tar.sha256"
size="$(sudo stat -c %s "$bad/damaged.tar")"
printf '\xff' | sudo dd of="$bad/damaged.tar" bs=1 seek=$((size / 2)) count=1 conv=notrunc status=none
expect_exit 2 sudo sh "$ALETHIA_DIR/deploy/selfhost/restore.sh" --force "$bad/damaged.tar"
# b) A file inside replaced, the archive re-packed with the original SHA256SUMS and no sidecar.
sudo mkdir "$bad/x"
sudo tar -C "$bad/x" -xf "$archive"
echo 'tampered' | sudo tee -a "$bad/x/roles.sql" >/dev/null
# shellcheck disable=SC2046
sudo tar -C "$bad/x" -cf "$bad/tampered.tar" $(sudo tar -tf "$archive")
expect_exit 2 sudo sh "$ALETHIA_DIR/deploy/selfhost/restore.sh" --force "$bad/tampered.tar"
# c) A good archive onto this instance, which is not empty, without --force.
expect_exit 3 sudo sh "$ALETHIA_DIR/deploy/selfhost/restore.sh" "$archive"
sudo rm -rf "$bad"
[ "$(probe_rows "$ALETHIA_DIR")" = "$marker" ] || ci_fail "a refused restore changed the database"
bash "$ROOT/scripts/ci/selfhost-assert.sh" --skip-mcp --max-restarts "$MAX_RESTARTS"
ci_pass "every refusal left the instance as it was"

ci_log "4. change the data after the backup"
psql_query "$ALETHIA_DIR" "INSERT INTO ci_restore_probe VALUES ('after-backup')" >/dev/null
s3 "$ALETHIA_DIR" s3 rm "s3://$BUCKET/$KEY" >/dev/null
[ "$(probe_rows "$ALETHIA_DIR")" = "$marker,after-backup" ] || ci_fail "could not change the probe data"

ci_log "5. lose the VM, clone $REF afresh, restore"
(cd "$ALETHIA_DIR" && sudo docker compose -f docker-compose.yml -f deploy/selfhost/docker-compose.selfhost.yml down -v --remove-orphans)
sudo rm -rf "$ALETHIA_DIR"
sudo rm -rf "$RESTORE_DIR"
sudo git clone --quiet --depth 1 --branch "$REF" "$REPO_URL" "$RESTORE_DIR"
RUNNER_SINCE="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
export RUNNER_SINCE
sudo sh "$RESTORE_DIR/deploy/selfhost/restore.sh" "$archive"

# verify_restored — the restored instance is healthy and holds exactly the backed-up data.
verify_restored() {
	ALETHIA_DIR="$RESTORE_DIR" bash "$ROOT/scripts/ci/selfhost-assert.sh" --max-restarts "$MAX_RESTARTS"
	[ "$(probe_rows "$RESTORE_DIR")" = "$marker" ] || ci_fail "the restored database does not hold exactly the backed-up probe row"
	[ "$(s3 "$RESTORE_DIR" s3 cp "s3://$BUCKET/$KEY" -)" = "$marker" ] || ci_fail "the restored object store does not hold the probe object"
	local want got
	want="$(sudo tar -xOf "$archive" MANIFEST | sed -n 's/^alethia_version //p')"
	got="$(env_value "$RESTORE_DIR" ALETHIA_VERSION)"
	[ "$want" = "$got" ] || ci_fail "restored at ALETHIA_VERSION=$got, the backup recorded $want"
	ci_pass "restored at $got: healthy, runner online, probe row and object back, post-backup row gone"
}
verify_restored

ci_log "6. restore the same archive again, with --force"
RUNNER_SINCE="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
sudo sh "$RESTORE_DIR/deploy/selfhost/restore.sh" --force "$archive"
verify_restored
sudo find "$RESTORE_DIR" -maxdepth 1 -name '.env.replaced-*' | grep -q . || ci_fail "--force did not keep the replaced .env"

ci_log "7. back up the restored instance"
sudo sh "$RESTORE_DIR/deploy/selfhost/backup.sh" --out "$BACKUP_DIR"
count="$(sudo find "$BACKUP_DIR" -maxdepth 1 -name 'alethia-backup-*.tar' | wc -l)"
[ "$count" -eq 2 ] || ci_fail "expected two archives after the second backup, found $count"
ci_pass "a second backup wrote a second archive and left the first as it was"
