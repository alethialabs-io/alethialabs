#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# Boot the console's production image and prove that it serves (#8214).
#
# USAGE
#   console-image-smoke.sh <runner-image> <migrate-image>
#
#   Called by ci.yml's `build-console` job. That job builds both images from apps/console/Dockerfile
#   and starts a Postgres service on localhost:5432. The containers use `--network host` to reach it.
#
# WHY IT EXISTS. #8191 put a dynamic `import(variable)` into the instrumentation hook's graph. Every
# CI job passed, and so did all seven release-gate legs, because each of them runs `next start` from a
# workspace build. Production runs something else: `.next/standalone`, `node apps/console/server.js`,
# with only the traced files copied into the runner stage. There the webpack stub threw
# "Cannot find module as expression is too dynamic" (MODULE_NOT_FOUND), the instrumentation hook
# failed, and every server route answered 500 until #8210 reverted the change. Nothing in CI had
# ever started that server. This script starts it.
#
# WHAT IT CHECKS, for each deployment mode in MODES:
#   1. The migrate image applies the schema to a fresh database (only once, before the first boot).
#   2. The runner image starts with its own CMD and keeps running.
#   3. GET /api/health?shallow=1 answers 200 (liveness: no database read).
#   4. GET /login answers 200 (a server-rendered page that loads the full app graph).
#   5. The container log contains no FATAL_PATTERNS line. #8191's failure is logged as "An error
#      occurred while loading instrumentation hook", and the request that follows may still succeed
#      depending on the route, so the log is checked as well as the status codes.
#
# THE MODES. `hosted` is production's mode (deploy/prod/.env.production.example). #8191's import ran
# only in hosted mode, so a boot without it would have passed. The empty mode is what the release gate
# and a default install run. Explicit `self-managed` is not booted: it turns on the full self-host
# secret check (lib/config/selfhost-secrets.ts), which needs real key material that CI does not hold.
#
# THE ENV. Only non-secret, throwaway values, matching the release gate's `gate` job
# (.github/workflows/release-gate.yml). The database is the job's own service container and is
# discarded with the runner. No repository secret is read.

set -euo pipefail

RUNNER_IMAGE="${1:?usage: console-image-smoke.sh <runner-image> <migrate-image>}"
MIGRATE_IMAGE="${2:?usage: console-image-smoke.sh <runner-image> <migrate-image>}"

PORT=3000
BOOT_TIMEOUT_SECONDS=120
MODES=(hosted "")
# CONSOLE_SMOKE_MODES overrides the list, space-separated, with `unset` for the empty mode. The
# community image (release-platform.yml) boots `unset` only: hosted is production's mode, and
# production runs the enterprise image, never the community one.
if [ -n "${CONSOLE_SMOKE_MODES:-}" ]; then
	MODES=()
	for m in $CONSOLE_SMOKE_MODES; do
		[ "$m" = unset ] && m=""
		MODES+=("$m")
	done
fi
# Each one is a startup failure that the image's own boot reports only in its log.
FATAL_PATTERNS='instrumentation hook|MODULE_NOT_FOUND|Cannot find module|refusing to start'

DB_ADMIN_URL="postgres://alethia:alethia-dev-secret@localhost:5432/alethia"
DB_APP_URL="postgres://alethia_app:alethia-app-dev-secret@localhost:5432/alethia"
DB_APP_PASSWORD="alethia-app-dev-secret"

CONTAINER=console-image-smoke
LOG_DIR="${RUNNER_TEMP:-/tmp}/console-image-smoke"
mkdir -p "$LOG_DIR"

# Removes the runner container, if one is left over from an earlier mode or a failed step.
cleanup() {
	docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
}
trap cleanup EXIT

# Prints the HTTP status code for a GET on the console, or 000 when nothing answered.
status_of() {
	curl -s -o /dev/null -w '%{http_code}' --max-time 30 "http://localhost:${PORT}$1" || true
}

# Prints the container log once, inside a collapsed group, for whoever reads a red run.
dump_log() {
	local log_file="$1"
	echo "::group::console container log ($log_file)"
	cat "$log_file"
	echo "::endgroup::"
}

echo "::group::migrate a fresh database with $MIGRATE_IMAGE"
docker run --rm --network host \
	-e ALETHIA_DATABASE_URL="$DB_ADMIN_URL" \
	-e ALETHIA_APP_DB_PASSWORD="$DB_APP_PASSWORD" \
	"$MIGRATE_IMAGE"
echo "::endgroup::"

failed=0
for mode in "${MODES[@]}"; do
	label="${mode:-unset}"
	log_file="$LOG_DIR/console-${label}.log"
	echo "── boot $RUNNER_IMAGE with ALETHIA_DEPLOYMENT_MODE=${label}"
	cleanup
	docker run -d --name "$CONTAINER" --network host \
		-e PORT="$PORT" \
		-e ALETHIA_DEPLOYMENT_MODE="$mode" \
		-e ALETHIA_DATABASE_URL="$DB_ADMIN_URL" \
		-e ALETHIA_APP_DATABASE_URL="$DB_APP_URL" \
		-e ALETHIA_APP_DB_PASSWORD="$DB_APP_PASSWORD" \
		-e BETTER_AUTH_SECRET="ci-image-smoke-throwaway-auth-secret" \
		-e BETTER_AUTH_URL="http://localhost:${PORT}" \
		-e NEXT_PUBLIC_APP_URL="http://localhost:${PORT}" \
		-e ALETHIA_STORAGE_ENDPOINT="http://localhost:8333" \
		-e ALETHIA_STORAGE_ACCESS_KEY_ID="ci-image-smoke" \
		-e ALETHIA_STORAGE_SECRET_ACCESS_KEY="ci-image-smoke" \
		"$RUNNER_IMAGE" >/dev/null

	# Wait until the server answers anything at all, or the container exits, or the timeout passes.
	live=000
	for _ in $(seq 1 "$BOOT_TIMEOUT_SECONDS"); do
		if [ "$(docker inspect -f '{{.State.Running}}' "$CONTAINER" 2>/dev/null || echo false)" != true ]; then
			break
		fi
		live="$(status_of '/api/health?shallow=1')"
		if [ "$live" != 000 ]; then break; fi
		sleep 1
	done

	login="$(status_of /login)"
	# Readiness reads the database and the loop registry. It is printed for the reader, not asserted:
	# its answer depends on loops that this throwaway environment cannot satisfy.
	ready="$(status_of /api/health)"
	# Give the boot's asynchronous work (seeds, loop starts) a moment to log before reading it.
	sleep 5
	running="$(docker inspect -f '{{.State.Running}}' "$CONTAINER" 2>/dev/null || echo false)"
	docker logs "$CONTAINER" >"$log_file" 2>&1 || true

	echo "   running=${running}  /api/health?shallow=1=${live}  /login=${login}  /api/health=${ready} (not asserted)"

	mode_failed=0
	if [ "$running" != true ]; then
		echo "::error title=console image (${label})::the container exited during boot"
		mode_failed=1
	fi
	if [ "$live" != 200 ]; then
		echo "::error title=console image (${label})::GET /api/health?shallow=1 answered ${live}, expected 200"
		mode_failed=1
	fi
	if [ "$login" != 200 ]; then
		echo "::error title=console image (${label})::GET /login answered ${login}, expected 200"
		mode_failed=1
	fi
	if grep -Eq "$FATAL_PATTERNS" "$log_file"; then
		echo "::error title=console image (${label})::the console log reports a startup failure:"
		grep -En "$FATAL_PATTERNS" "$log_file" | head -20
		mode_failed=1
	fi

	if [ "$mode_failed" = 1 ]; then
		dump_log "$log_file"
		failed=1
	else
		echo "   ok: the standalone server booted and served in mode ${label}"
	fi
done

cleanup
if [ "$failed" = 1 ]; then
	echo "::error::The console's production image does not boot cleanly. CI's other jobs run 'next start' from a workspace build, so only this check sees the standalone server (#8191, #8214)."
	exit 1
fi
echo "The console's production image booted and served in every mode."
