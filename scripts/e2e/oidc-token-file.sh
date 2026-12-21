#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# oidc-token-file.sh — keep a GitHub OIDC token for one audience FRESH in a file, for the whole job.
#
#   oidc-token-file.sh mint  <audience> <file>             mint once, atomically (exit 1 on failure)
#   oidc-token-file.sh start <audience> <file> [seconds]   mint once (fail loudly), then re-mint every
#                                                           <seconds> (default 180) in the background
#   oidc-token-file.sh --self-test                          stubbed curl, no network
#
# WHY A FILE. The SDKs that exchange a web-identity token re-read it from a FILE every time they
# renew their session: the AWS SDK and the aws CLI from `web_identity_token_file`, the aliyun CLI and
# the alicloud credential chain from ALIBABA_CLOUD_OIDC_TOKEN_FILE. A credential handed over as static
# keys at minute 0 dies with its session (aws: role-duration-seconds 7200; alibaba: the STS session),
# while one that names a fresh file renews itself for as long as the job runs. The runner does the
# same for a managed job (apps/runner/internal/agent/aws_credentials.go, alibaba_credentials.go).
#
# A GitHub OIDC token lives about five minutes, so 180s keeps one always valid with margin.
# ACTIONS_ID_TOKEN_REQUEST_URL / _TOKEN stay valid for the whole job (`id-token: write`).
#
# The write is write-then-rename: a reader that catches a half-written file would present a
# malformed assertion and fail with an error that names the cloud, not this file. Nothing here
# prints a token.
set -uo pipefail

# mint AUDIENCE FILE — write a fresh token for AUDIENCE to FILE atomically. Returns 1 on any failure,
# leaving an existing FILE untouched.
mint() {
	local aud="$1" out="$2"
	[ -n "${ACTIONS_ID_TOKEN_REQUEST_URL:-}" ] && [ -n "${ACTIONS_ID_TOKEN_REQUEST_TOKEN:-}" ] || {
		echo "oidc-token-file: ACTIONS_ID_TOKEN_REQUEST_URL/_TOKEN are unset — the job needs id-token: write" >&2
		return 1
	}
	curl -fsS --retry 3 --retry-delay 2 --connect-timeout 10 \
		"${ACTIONS_ID_TOKEN_REQUEST_URL}&audience=${aud}" \
		-H "Authorization: bearer ${ACTIONS_ID_TOKEN_REQUEST_TOKEN}" 2>/dev/null |
		jq -r '.value // empty' >"${out}.tmp" 2>/dev/null || {
		rm -f "${out}.tmp"
		return 1
	}
	[ -s "${out}.tmp" ] || {
		rm -f "${out}.tmp"
		return 1
	}
	chmod 600 "${out}.tmp"
	mv "${out}.tmp" "$out"
}

# start AUDIENCE FILE [SECONDS] — mint once (a failure here is fatal: a refresher that never wrote
# leaves the credential exactly as broken as before), then re-mint every SECONDS, detached. One failed
# re-mint is tolerated; the next tick repairs the file before the current token expires.
start() {
	local aud="$1" out="$2" every="${3:-180}"
	if ! mint "$aud" "$out"; then
		echo "::error::could not mint a GitHub OIDC token for audience ${aud} into ${out}" >&2
		return 1
	fi
	# shellcheck disable=SC2016  # $0..$3 are the loop's OWN positional args.
	nohup bash -c 'while true; do sleep "$3"; "$0" mint "$1" "$2" || true; done' \
		"${BASH_SOURCE[0]}" "$aud" "$out" "$every" >/dev/null 2>&1 &
	# The job ending reaps the loop; OIDC_REFRESHER_PIDFILE lets the self-test stop it sooner.
	[ -z "${OIDC_REFRESHER_PIDFILE:-}" ] || echo "$!" >"$OIDC_REFRESHER_PIDFILE"
	echo "::notice::OIDC token refresher started for audience ${aud} (every ${every}s → ${out})"
}

self_test() {
	local fails=0 tmp
	tmp="$(mktemp -d)"
	trap 'rm -rf "$tmp"' RETURN
	check() {
		if [ "$2" = "0" ]; then echo "  ✓ $1"; else
			echo "  ✗ $1" >&2
			fails=$((fails + 1))
		fi
	}
	mkdir -p "$tmp/bin"
	cat >"$tmp/bin/curl" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$STUB_LOG"
[ "${CURL_FAIL:-0}" = "1" ] && exit 22
for a in "$@"; do case "$a" in *audience=*) aud="${a##*audience=}" ;; esac; done
n=$(wc -l <"$STUB_LOG" | tr -d ' ')
printf '{"value":"tok-%s-%s"}' "$aud" "$n"
EOF
	chmod +x "$tmp/bin/curl"
	echo "→ oidc-token-file.sh self-test"
	(
		export PATH="$tmp/bin:$PATH" STUB_LOG="$tmp/log"
		: >"$STUB_LOG"
		r() { if "$@"; then echo 0; else echo 1; fi; }
		unset ACTIONS_ID_TOKEN_REQUEST_URL ACTIONS_ID_TOKEN_REQUEST_TOKEN
		ok=1
		if ! mint sts.amazonaws.com "$tmp/t" 2>/dev/null && [ ! -e "$tmp/t" ]; then ok=0; fi
		echo "outside-actions $ok"
		export ACTIONS_ID_TOKEN_REQUEST_URL="https://example.invalid/t?x=1" ACTIONS_ID_TOKEN_REQUEST_TOKEN=rt
		ok=1
		if mint sts.amazonaws.com "$tmp/t" && grep -q '^tok-sts.amazonaws.com-' "$tmp/t" &&
			grep -q 'audience=sts.amazonaws.com' "$STUB_LOG"; then ok=0; fi
		echo "mint $ok"
		echo "mode $(r [ "$(stat -c %a "$tmp/t" 2>/dev/null || stat -f %Lp "$tmp/t")" = "600" ])"
		before="$(cat "$tmp/t")"
		ok=1
		if ! CURL_FAIL=1 mint sts.amazonaws.com "$tmp/t" && [ "$(cat "$tmp/t")" = "$before" ] &&
			[ ! -e "$tmp/t.tmp" ]; then ok=0; fi
		echo "failed-keeps $ok"
		ok=1
		if ! CURL_FAIL=1 start sts.aliyuncs.com "$tmp/a" 1 2>/dev/null; then ok=0; fi
		echo "start-fails $ok"
		OIDC_REFRESHER_PIDFILE="$tmp/pid" start sts.aliyuncs.com "$tmp/a" 1 >/dev/null
		first="$(cat "$tmp/a")"
		sleep 3
		kill "$(cat "$tmp/pid")" 2>/dev/null
		ok=1
		if [ -n "$first" ] && [ "$(cat "$tmp/a")" != "$first" ] && grep -q '^tok-sts.aliyuncs.com-' "$tmp/a"; then ok=0; fi
		echo "refreshes $ok"
	) >"$tmp/results" 2>/dev/null
	while read -r name rc; do
		check "$name" "$rc"
	done <"$tmp/results"
	[ "$(wc -l <"$tmp/results" | tr -d ' ')" = "6" ]
	check "all six cases reported" "$?"
	if [ "$fails" -ne 0 ]; then
		echo "✗ oidc-token-file.sh self-test: ${fails} failure(s)" >&2
		return 1
	fi
	echo "✓ oidc-token-file.sh self-test passed"
}

case "${1:-}" in
mint) mint "$2" "$3" ;;
start) start "$2" "$3" "${4:-180}" ;;
--self-test) self_test ;;
*)
	echo "usage: $0 mint|start <audience> <file> [seconds] | --self-test" >&2
	exit 2
	;;
esac
