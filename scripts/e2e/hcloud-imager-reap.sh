#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# hcloud-imager-reap.sh — reap the imager upload helpers an e2e run provably left behind (#9248).
#
# The hcloud-talos/imager provider leaves `hcloud-upload-image-*` servers and ssh keys behind when an
# image build fails. They carry no label, so hcloud-cleanup.sh can only report them as UNATTRIBUTABLE
# (#2463), and the reaper's receipt keeps B9 false on hetzner for as long as they stand.
#
# This script attributes them by TIME instead of by label. scripts/e2e/imager-attribution.mjs holds
# the rule and its tests. This file only gathers the two inputs and acts on the answer:
#
#   1. the helpers, from `hcloud server list` and `hcloud ssh-key list` (account-wide READS);
#   2. the windows of the e2e-nightly.yml hetzner provision jobs that were running when each helper
#      was created, from the GitHub API (read-only, `actions: read`).
#
# Only an ATTRIBUTED helper is deleted, and only after it is described again by id and still carries
# the same name and creation time. IN_FLIGHT and UNATTRIBUTABLE helpers are listed and left alone,
# and hcloud-cleanup.sh goes on reporting whatever is left. If any GitHub call fails, nothing is
# attributed, because a missing window must not read as "no e2e run was there".
#
# It never fails the job. A helper it could not reap is still standing, and the sweep step after it
# reports that helper as UNATTRIBUTABLE in the receipt, so the finding is not lost. Exiting non-zero
# here would skip that sweep.
#
# Env:
#   HCLOUD_TOKEN        the e2e project's API token (required unless --self-test)
#   GH_TOKEN            a token that can read this repository's Actions runs
#   GITHUB_REPOSITORY   owner/repo whose e2e-nightly.yml runs are read
#   DRY_RUN             1 prints what it would delete and deletes nothing (default 1)
#   IMAGER_LOOKBACK_HOURS  how far before a helper's creation to look for the run that made it
#                       (default 4: the nightly's hetzner job is capped below 2h)
#
# Usage:
#   hcloud-imager-reap.sh
#   hcloud-imager-reap.sh --self-test
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ATTRIBUTION="${HERE}/imager-attribution.mjs"
PREFIX="hcloud-upload-image-"

# helper_rows <kind> <json> — the imager helpers of one `hcloud <kind> list -o json` answer, as JSON
# objects {kind,id,name,created}. Returns 1 when the answer is not a JSON array.
helper_rows() {
	printf '%s' "$2" | jq -c --arg kind "$1" --arg p "$PREFIX" '
		if . == null then [] elif type == "array" then . else error("not an array") end
		| [.[] | select((.name // "") | startswith($p)) | {kind: $kind, id: (.id | tostring), name, created: (.created // "")}]' 2>/dev/null
}

# windows_for <created> — every job of every e2e-nightly.yml run created in the lookback before
# <created>, as a JSON array of {run_id, job_name, status, started_at, completed_at}. Returns 1 when
# any GitHub call fails.
windows_for() {
	local created="$1" from runs run_id jobs out='[]'
	# node, not `date -d`: GNU and BSD date disagree on relative arithmetic, and a wrong `from` would
	# silently narrow the search to nothing.
	from="$(node -e 'const t = Date.parse(process.argv[1]) - Number(process.argv[2]) * 3600e3; if (Number.isNaN(t)) process.exit(1); process.stdout.write(new Date(t).toISOString().replace(/\.\d{3}Z$/, "Z"));' \
		"$created" "${IMAGER_LOOKBACK_HOURS:-4}")" || return 1
	runs="$(gh api "repos/${GITHUB_REPOSITORY}/actions/workflows/e2e-nightly.yml/runs?created=${from}..${created}&per_page=100")" || return 1
	runs="$(printf '%s' "$runs" | jq -c '[.workflow_runs[].id]')" || return 1
	for run_id in $(printf '%s' "$runs" | jq -r '.[]'); do
		# filter=all: a re-run attempt's jobs are separate windows, and either may have built the image.
		jobs="$(gh api "repos/${GITHUB_REPOSITORY}/actions/runs/${run_id}/jobs?filter=all&per_page=100")" || return 1
		jobs="$(printf '%s' "$jobs" | jq -c --arg run "$run_id" '[.jobs[] | {run_id: $run, job_name: .name, status, started_at, completed_at}]')" || return 1
		out="$(jq -cn --argjson a "$out" --argjson b "$jobs" '$a + $b')" || return 1
	done
	printf '%s' "$out"
}

# reap_one <kind> <id> <name> <created> — describe the helper again and delete it only if it is
# still the same helper. Prints one line; returns 1 on a refusal or a failed delete.
reap_one() {
	local kind="$1" id="$2" name="$3" created="$4" now
	if ! now="$(hcloud "$kind" describe "$id" -o json 2>/dev/null)"; then
		echo "  · ${kind} ${id} ${name}: could not be described again — NOT deleted"
		return 1
	fi
	if [ "$(printf '%s' "$now" | jq -r '.name // ""')" != "$name" ] || [ "$(printf '%s' "$now" | jq -r '.created // ""')" != "$created" ]; then
		echo "  · ${kind} ${id}: no longer the helper that was attributed (name or creation time changed) — REFUSED"
		return 1
	fi
	if [ "${DRY_RUN:-1}" = "1" ]; then
		echo "  would delete ${kind} ${id} ${name}"
		return 0
	fi
	if hcloud "$kind" delete "$id" >/dev/null 2>&1; then
		echo "  deleted ${kind} ${id} ${name}"
		return 0
	fi
	echo "  · ${kind} ${id} ${name}: delete FAILED"
	return 1
}

# reap — the whole pass. Always returns 0; see the header.
reap() {
	local raw servers keys helpers created windows all_windows='[]' classified failed=0 tmp
	echo "→ hetzner imager upload helpers: attributing by e2e job window (DRY_RUN=${DRY_RUN:-1})"
	if ! raw="$(hcloud server list -o json 2>/dev/null)" || ! servers="$(helper_rows server "$raw")"; then
		echo "::warning::imager reap: the server list did not answer — nothing attributed. The sweep below reports what stands."
		return 0
	fi
	if ! raw="$(hcloud ssh-key list -o json 2>/dev/null)" || ! keys="$(helper_rows ssh-key "$raw")"; then
		echo "::warning::imager reap: the ssh-key list did not answer — nothing attributed. The sweep below reports what stands."
		return 0
	fi
	helpers="$(jq -cn --argjson s "$servers" --argjson k "$keys" '$s + $k')"
	if [ "$(printf '%s' "$helpers" | jq 'length')" = "0" ]; then
		echo "  · no imager upload helpers present"
		return 0
	fi
	for created in $(printf '%s' "$helpers" | jq -r '.[].created' | sort -u); do
		if ! windows="$(windows_for "$created")"; then
			echo "::warning::imager reap: the GitHub API did not answer for the runs before ${created} — nothing attributed, because a missing window is not evidence that no e2e run was there."
			return 0
		fi
		all_windows="$(jq -cn --argjson a "$all_windows" --argjson b "$windows" '$a + $b')"
	done
	tmp="$(mktemp -d)"
	printf '%s' "$helpers" >"$tmp/helpers.json"
	printf '%s' "$all_windows" >"$tmp/windows.json"
	if ! classified="$(node "$ATTRIBUTION" classify --helpers "$tmp/helpers.json" --windows "$tmp/windows.json")"; then
		rm -rf "$tmp"
		echo "::warning::imager reap: the attribution could not be computed — nothing attributed."
		return 0
	fi
	rm -rf "$tmp"
	printf '%s' "$classified" | jq -r '.[] | "  · \(.kind) \(.id) \(.name) (created \(.created)): \(.class) — \(.reason)"'
	# Servers first: a server's key is useless once the server is gone, and deleting a key under a
	# live server would not stop the server billing.
	while IFS="$(printf '\t')" read -r kind id name created; do
		[ -n "$id" ] || continue
		reap_one "$kind" "$id" "$name" "$created" || failed=$((failed + 1))
	done <<-ROWS
		$(printf '%s' "$classified" | jq -r '[.[] | select(.class == "ATTRIBUTED")] | sort_by(.kind != "server") | .[] | [.kind, .id, .name, .created] | @tsv')
	ROWS
	if [ "$failed" -gt 0 ]; then
		echo "::error::imager reap: ${failed} attributed helper(s) could not be reaped. They are still standing, and the sweep below reports them."
	fi
	return 0
}

# run_self_test — stub hcloud and gh, and drive every branch. Exit status is the test.
run_self_test() {
	local fails=0 out deleted
	export GITHUB_REPOSITORY="example/repo"
	_a() { if [ "$1" = "$2" ]; then echo "ok   - $3"; else echo "FAIL - $3 (want [$1], got [$2])" >&2; fails=$((fails + 1)); fi; }
	ST_DIR="$(mktemp -d)"
	export ST_DIR
	# Fixture: one key from a finished nightly, one server inside a running job, one key from no run.
	ST_SERVERS='[{"id":30,"name":"hcloud-upload-image-live","created":"2026-12-10T08:00:00Z"},{"id":31,"name":"web-1","created":"2026-01-01T00:00:00Z"}]'
	ST_KEYS='[{"id":10,"name":"hcloud-upload-image-d4034d08","created":"2026-10-01T10:09:30Z"},{"id":20,"name":"hcloud-upload-image-nobody","created":"2026-11-01T00:00:00Z"}]'
	ST_GH_FAIL=0
	hcloud() {
		case "$1 $2" in
		"server list") printf '%s' "$ST_SERVERS" ;;
		"ssh-key list") printf '%s' "$ST_KEYS" ;;
		"server describe") printf '%s' "$ST_SERVERS" | jq -c --arg id "$3" '.[] | select((.id | tostring) == $id)' ;;
		"ssh-key describe") printf '%s' "${ST_DESCRIBE_KEY:-$ST_KEYS}" | jq -c --arg id "$3" '.[] | select((.id | tostring) == $id)' ;;
		"server delete" | "ssh-key delete") echo "$1 $3" >>"$ST_DIR/deleted" ;;
		*) return 1 ;;
		esac
	}
	gh() {
		[ "$ST_GH_FAIL" = "1" ] && return 1
		case "$2" in
		*e2e-nightly.yml/runs?created=2026-10-01T06:09:30Z..2026-10-01T10:09:30Z*) echo '{"workflow_runs":[{"id":36846963978}]}' ;;
		*e2e-nightly.yml/runs?created=2026-12-10T04:00:00Z..2026-12-10T08:00:00Z*) echo '{"workflow_runs":[{"id":99}]}' ;;
		*e2e-nightly.yml/runs*) echo '{"workflow_runs":[]}' ;;
		*runs/36846963978/jobs*) echo '{"jobs":[{"name":"Provision + verify + teardown (real cloud) (hetzner)","status":"completed","started_at":"2026-10-01T10:06:43Z","completed_at":"2026-10-01T10:36:31Z"}]}' ;;
		*runs/99/jobs*) echo '{"jobs":[{"name":"Provision + verify + teardown (real cloud) (hetzner)","status":"in_progress","started_at":"2026-12-10T07:55:00Z","completed_at":null}]}' ;;
		*) return 1 ;;
		esac
	}
	export -f hcloud gh

	: >"$ST_DIR/deleted"
	out="$(DRY_RUN=0 reap)"
	deleted="$(cat "$ST_DIR/deleted")"
	_a "ssh-key 10" "$deleted" "only the key created inside a finished nightly's hetzner job is deleted"
	_a "1" "$(printf '%s' "$out" | grep -c 'IN_FLIGHT')" "the server inside a running job is reported IN_FLIGHT"
	_a "1" "$(printf '%s' "$out" | grep -c 'ssh-key 20 .*UNATTRIBUTABLE')" "the key from no run stays UNATTRIBUTABLE"
	_a "0" "$(printf '%s' "$out" | grep -c 'web-1')" "a server without the imager prefix is never even listed"

	: >"$ST_DIR/deleted"
	out="$(DRY_RUN=1 reap)"
	_a "" "$(cat "$ST_DIR/deleted")" "DRY_RUN=1 deletes nothing"
	_a "1" "$(printf '%s' "$out" | grep -c 'would delete ssh-key 10')" "…and says what it would delete"

	: >"$ST_DIR/deleted"
	out="$(ST_GH_FAIL=1 DRY_RUN=0 reap)"
	_a "" "$(cat "$ST_DIR/deleted")" "a GitHub API failure attributes and deletes nothing"
	_a "1" "$(printf '%s' "$out" | grep -c 'nothing attributed')" "…and says so"

	: >"$ST_DIR/deleted"
	out="$(ST_DESCRIBE_KEY='[{"id":10,"name":"something-else","created":"2026-10-01T10:09:30Z"}]' DRY_RUN=0 reap)"
	_a "" "$(cat "$ST_DIR/deleted")" "a helper that changed between listing and delete is refused"
	_a "1" "$(printf '%s' "$out" | grep -c 'REFUSED')" "…loudly"

	: >"$ST_DIR/deleted"
	out="$(ST_SERVERS='{"error":"x"}' DRY_RUN=0 reap)"
	_a "" "$(cat "$ST_DIR/deleted")" "a server listing that is not an array attributes nothing"

	rm -rf "$ST_DIR"
	if [ "$fails" -gt 0 ]; then
		echo "✗ hcloud-imager-reap.sh self-test: ${fails} failure(s)" >&2
		exit 1
	fi
	echo "✓ hcloud-imager-reap.sh self-test passed"
}

if [ "${1:-}" = "--self-test" ]; then
	run_self_test
	exit $?
fi

: "${HCLOUD_TOKEN:?HCLOUD_TOKEN is required}"
: "${GITHUB_REPOSITORY:?GITHUB_REPOSITORY is required}"
command -v jq >/dev/null || { echo "::error::jq is required" >&2; exit 2; }
reap
