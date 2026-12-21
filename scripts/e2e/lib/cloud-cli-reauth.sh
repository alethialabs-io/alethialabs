# shellcheck shell=bash
# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# cloud-cli-reauth.sh — sign a cloud CLI in AGAIN, from a GitHub OIDC token minted NOW.
#
# Sourced by scripts/e2e/azure-cleanup.sh and scripts/e2e/aws-cleanup.sh. The Go twin, for the CLI
# calls the T2 test makes itself, is test/e2e/cloud_cli_reauth.go — keep the two in step. Run
# directly with `--self-test` to exercise this file on its own (stubbed curl/az/aws, no cloud).
#
# ── THE DEFECT ──────────────────────────────────────────────────────────────────────────────────
#
# The nightly signs each cloud CLI in ONCE, at the top of the job, from the GitHub OIDC token of
# that moment:
#
#   azure  `azure/login` hands the CLI a federated client assertion valid for FIVE MINUTES. The CLI
#          presents the same assertion again when its access token needs renewing, about an hour
#          later. Full bar run 50857767023 passed every product assertion and still went red,
#          because the BYO-IaC out-of-band mutation ran at 18:39 on an assertion that had expired
#          at 17:40: `AADSTS700024: Client assertion is not within its valid time range`.
#   aws    `aws-actions/configure-aws-credentials` exports static STS keys for a role session of
#          `role-duration-seconds: 7200`, the role's own `max_session_duration`. A leg that runs past
#          two hours would call the CLI with expired keys. The full bars so far finished inside an
#          hour, so this has never fired; nothing bounds a full bar to two hours.
#
# GCP does not have this defect: google-github-actions/auth writes an `external_account` config
# whose `credential_source` is the ACTIONS_ID_TOKEN_REQUEST_URL itself, so gcloud fetches a new
# GitHub token on every exchange. Hetzner uses a static API token.
#
# ── THE FIX ─────────────────────────────────────────────────────────────────────────────────────
#
# ACTIONS_ID_TOKEN_REQUEST_URL / _TOKEN stay valid for the whole job (that is what `id-token: write`
# grants), so a step can ask for a new OIDC token at any point and exchange it the same way the
# login action did at minute 0. Each function below is a no-op outside that setting, so the same
# sweeper still runs by hand, from the orphan reaper, and in its own self-test unchanged.
#
# Nothing here prints a token or a key. Every function returns 0 when it re-signed in OR when it
# does not apply, and 1 (with a ::warning::) when it applied and failed; callers treat a failure as
# best-effort, because the sweepers already report a probe that cannot answer as UNVERIFIABLE.

# e2e_github_oidc_token AUDIENCE — print a freshly minted GitHub OIDC token for AUDIENCE. Returns 1,
# printing nothing, when this is not a GitHub Actions job with `id-token: write`, or the mint fails.
e2e_github_oidc_token() {
	local aud="$1" tok
	[ -n "${ACTIONS_ID_TOKEN_REQUEST_URL:-}" ] && [ -n "${ACTIONS_ID_TOKEN_REQUEST_TOKEN:-}" ] || return 1
	tok="$(curl -fsS --retry 3 --retry-delay 2 --connect-timeout 10 \
		"${ACTIONS_ID_TOKEN_REQUEST_URL}&audience=${aud}" \
		-H "Authorization: bearer ${ACTIONS_ID_TOKEN_REQUEST_TOKEN}" 2>/dev/null | jq -r '.value // empty' 2>/dev/null)" || return 1
	[ -n "$tok" ] || return 1
	printf '%s' "$tok"
}

# e2e_az_relogin — sign the az CLI in again as the federated service principal. The token is minted
# now; when that is not possible it falls back to AZURE_FEDERATED_TOKEN_FILE, which the nightly's
# refresher rewrites every 240s. Applies only when AZURE_CLIENT_ID and AZURE_TENANT_ID are set.
e2e_az_relogin() {
	[ -n "${AZURE_CLIENT_ID:-}" ] && [ -n "${AZURE_TENANT_ID:-}" ] || return 0
	local tok="" src="a freshly minted GitHub OIDC token"
	if ! tok="$(e2e_github_oidc_token "api://AzureADTokenExchange")"; then
		tok=""
		if [ -n "${AZURE_FEDERATED_TOKEN_FILE:-}" ] && [ -s "${AZURE_FEDERATED_TOKEN_FILE}" ]; then
			tok="$(cat "$AZURE_FEDERATED_TOKEN_FILE")"
			src="the refreshed federated token file"
		fi
	fi
	[ -n "$tok" ] || return 0
	if ! az login --service-principal --username "$AZURE_CLIENT_ID" --tenant "$AZURE_TENANT_ID" \
		--federated-token "$tok" --allow-no-subscriptions --output none >/dev/null 2>&1; then
		echo "::warning::could not re-sign the az CLI in from ${src}; continuing on the job's original session, which expires about an hour after azure/login" >&2
		return 1
	fi
	if [ -n "${ARM_SUBSCRIPTION_ID:-}" ]; then
		az account set --subscription "$ARM_SUBSCRIPTION_ID" >/dev/null 2>&1 || true
	fi
	echo "  (az CLI re-signed-in from ${src})"
}

# e2e_aws_reassume — re-assume the e2e role from a freshly minted GitHub OIDC token and EXPORT the
# new session's keys into this shell. Applies only when ALETHIA_E2E_AWS_REASSUME_ROLE_ARN is set,
# which only the nightly sets: the orphan reaper and a hand run keep whatever identity they have.
e2e_aws_reassume() {
	local role="${ALETHIA_E2E_AWS_REASSUME_ROLE_ARN:-}"
	[ -n "$role" ] || return 0
	local tok out ak sk st
	if ! tok="$(e2e_github_oidc_token "sts.amazonaws.com")"; then
		[ -n "${ACTIONS_ID_TOKEN_REQUEST_URL:-}" ] || return 0
		echo "::warning::could not mint a GitHub OIDC token to re-assume the aws role; continuing on the job's original session (role-duration-seconds 7200)" >&2
		return 1
	fi
	# AssumeRoleWithWebIdentity is an UNSIGNED call, so it succeeds even when the exported keys have
	# already expired — which is exactly the moment this exists for.
	if ! out="$(aws sts assume-role-with-web-identity --role-arn "$role" \
		--role-session-name "e2e-${GITHUB_RUN_ID:-local}-reauth" --web-identity-token "$tok" \
		--duration-seconds 3600 \
		--query 'Credentials.[AccessKeyId,SecretAccessKey,SessionToken]' --output text 2>/dev/null)"; then
		echo "::warning::could not re-assume the aws role from a fresh GitHub OIDC token; continuing on the job's original session (role-duration-seconds 7200)" >&2
		return 1
	fi
	read -r ak sk st <<<"$out"
	if [ -z "$ak" ] || [ -z "$sk" ] || [ -z "$st" ] || [ "$ak" = "None" ]; then
		echo "::warning::aws sts assume-role-with-web-identity returned no credentials; continuing on the job's original session" >&2
		return 1
	fi
	export AWS_ACCESS_KEY_ID="$ak" AWS_SECRET_ACCESS_KEY="$sk" AWS_SESSION_TOKEN="$st"
	echo "  (aws CLI re-assumed the e2e role from a freshly minted GitHub OIDC token)"
}

# ── Self-test: stubbed curl/az/aws on PATH, every branch, no cloud and no credentials. ──
if [ "${BASH_SOURCE[0]}" = "${0}" ] && [ "${1:-}" = "--self-test" ]; then
	set -uo pipefail
	echo "→ cloud-cli-reauth.sh self-test"
	fails=0
	check() { # check NAME CONDITION-EXIT
		if [ "$2" = "0" ]; then echo "  ✓ $1"; else
			echo "  ✗ $1" >&2
			fails=$((fails + 1))
		fi
	}
	tmp="$(mktemp -d)"
	trap 'rm -rf "$tmp"' EXIT
	mkdir -p "$tmp/bin"
	# curl: records its argv and answers {"value":"tok-<audience>"}; CURL_FAIL=1 makes it fail.
	cat >"$tmp/bin/curl" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$STUB_LOG"
[ "${CURL_FAIL:-0}" = "1" ] && exit 22
for a in "$@"; do case "$a" in *audience=*) aud="${a##*audience=}" ;; esac; done
printf '{"count":1,"value":"tok-%s"}' "$aud"
EOF
	# az / aws: record argv; aws answers three credential fields.
	cat >"$tmp/bin/az" <<'EOF'
#!/usr/bin/env bash
printf 'az %s\n' "$*" >>"$STUB_LOG"
[ "${AZ_FAIL:-0}" = "1" ] && exit 1
exit 0
EOF
	cat >"$tmp/bin/aws" <<'EOF'
#!/usr/bin/env bash
printf 'aws %s\n' "$*" >>"$STUB_LOG"
printf 'AKIDNEW\tSECRETNEW\tSESSIONNEW\n'
EOF
	chmod +x "$tmp/bin/"*
	export PATH="$tmp/bin:$PATH" STUB_LOG="$tmp/log"
	unset ACTIONS_ID_TOKEN_REQUEST_URL ACTIONS_ID_TOKEN_REQUEST_TOKEN AZURE_CLIENT_ID AZURE_TENANT_ID \
		AZURE_FEDERATED_TOKEN_FILE ARM_SUBSCRIPTION_ID ALETHIA_E2E_AWS_REASSUME_ROLE_ARN CURL_FAIL AZ_FAIL

	# 1. azure, not applicable: no client/tenant ⇒ no az call, exit 0.
	: >"$STUB_LOG"
	e2e_az_relogin >/dev/null 2>&1
	check "azure without AZURE_CLIENT_ID is a no-op (exit 0)" "$?"
	! grep -q '^az ' "$STUB_LOG"
	check "azure without AZURE_CLIENT_ID makes no az call" "$?"

	# 2. azure in Actions: a FRESH token for the AzureADTokenExchange audience reaches az login.
	export AZURE_CLIENT_ID=cid AZURE_TENANT_ID=tid ARM_SUBSCRIPTION_ID=sub
	export ACTIONS_ID_TOKEN_REQUEST_URL="https://example.invalid/token?x=1" ACTIONS_ID_TOKEN_REQUEST_TOKEN=rt
	echo "stale-file-token" >"$tmp/fedtok"
	export AZURE_FEDERATED_TOKEN_FILE="$tmp/fedtok"
	: >"$STUB_LOG"
	e2e_az_relogin >/dev/null 2>&1
	check "azure fresh mint exits 0" "$?"
	grep -q 'audience=api://AzureADTokenExchange' "$STUB_LOG"
	check "azure mints for audience api://AzureADTokenExchange" "$?"
	grep -q -- '--federated-token tok-api://AzureADTokenExchange' "$STUB_LOG"
	check "azure signs in with the FRESH token, not the file" "$?"
	grep -q '^az account set --subscription sub' "$STUB_LOG"
	check "azure re-selects ARM_SUBSCRIPTION_ID" "$?"

	# 3. azure, mint fails ⇒ falls back to the refreshed file.
	: >"$STUB_LOG"
	CURL_FAIL=1 e2e_az_relogin >/dev/null 2>&1
	check "azure file fallback exits 0" "$?"
	grep -q -- '--federated-token stale-file-token' "$STUB_LOG"
	check "azure falls back to AZURE_FEDERATED_TOKEN_FILE when the mint fails" "$?"

	# 4. azure, az login fails ⇒ exit 1 with a warning.
	AZ_FAIL=1 e2e_az_relogin >/dev/null 2>"$tmp/err"
	rc=$?
	[ "$rc" = "1" ] && grep -q '::warning::' "$tmp/err"
	check "azure: a failed az login returns 1 and warns" "$?"
	! grep -q 'tok-' "$tmp/err"
	check "azure: the warning never carries the token" "$?"

	# 5. aws, not applicable without the opt-in role var ⇒ keys untouched.
	export AWS_ACCESS_KEY_ID=AKIDOLD
	: >"$STUB_LOG"
	e2e_aws_reassume >/dev/null 2>&1
	rc=$?
	[ "$rc" = "0" ] && [ "$AWS_ACCESS_KEY_ID" = "AKIDOLD" ] && ! grep -q '^aws ' "$STUB_LOG"
	check "aws without ALETHIA_E2E_AWS_REASSUME_ROLE_ARN is a no-op" "$?"

	# 6. aws in Actions: fresh sts.amazonaws.com token, new keys exported.
	export ALETHIA_E2E_AWS_REASSUME_ROLE_ARN="arn:aws:iam::123456789012:role/e2e"
	: >"$STUB_LOG"
	e2e_aws_reassume >/dev/null 2>&1
	check "aws re-assume exits 0" "$?"
	grep -q 'audience=sts.amazonaws.com' "$STUB_LOG"
	check "aws mints for audience sts.amazonaws.com" "$?"
	grep -q -- '--web-identity-token tok-sts.amazonaws.com' "$STUB_LOG" && grep -q -- '--role-arn arn:aws:iam::123456789012:role/e2e' "$STUB_LOG"
	check "aws assumes the named role with the fresh token" "$?"
	[ "$AWS_ACCESS_KEY_ID" = "AKIDNEW" ] && [ "$AWS_SECRET_ACCESS_KEY" = "SECRETNEW" ] && [ "$AWS_SESSION_TOKEN" = "SESSIONNEW" ]
	check "aws exports the new session's three keys" "$?"

	# 7. aws, mint fails ⇒ exit 1, keys untouched.
	export AWS_ACCESS_KEY_ID=AKIDOLD
	CURL_FAIL=1 e2e_aws_reassume >/dev/null 2>&1
	rc=$?
	[ "$rc" = "1" ] && [ "$AWS_ACCESS_KEY_ID" = "AKIDOLD" ]
	check "aws: a failed mint returns 1 and leaves the keys alone" "$?"

	# 8. outside Actions with the role var set ⇒ no-op, not a failure (a hand run of the sweeper).
	unset ACTIONS_ID_TOKEN_REQUEST_URL ACTIONS_ID_TOKEN_REQUEST_TOKEN
	e2e_aws_reassume >/dev/null 2>&1
	check "aws outside Actions is a no-op (exit 0)" "$?"

	if [ "$fails" -ne 0 ]; then
		echo "✗ cloud-cli-reauth.sh self-test: ${fails} failure(s)" >&2
		exit 1
	fi
	echo "✓ cloud-cli-reauth.sh self-test passed"
fi
