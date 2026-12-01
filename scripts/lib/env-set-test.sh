#!/usr/bin/env bash
# shellcheck shell=bash
# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# Offline test for `pnpm env:set` (scripts/lib/env-set.sh). The EXIT CODE is the test; the text is
# a report.
#
# WHAT IS DRIVEN. The real scripts/env.sh and the real scripts/creds.py, run as `env.sh set …` in a
# throwaway git repo. Stubs on PATH: `ssh` (records argv, captures stdin, then runs the remote
# command locally with /opt/alethia mapped to a fixture "box" directory), `security` (a fixture
# Keychain, so creds.py resolves profiles exactly as it does for real), `tofu` and `hcloud` (the
# box is "up"). HOME points at a fixture with a machine-local creds profile overlay. No box, no
# network, no Keychain. Every fixture key is assembled at run time, so this file carries no literal
# credential shape.
#
# WHAT EACH CASE PINS
#   1  a sandbox profile + non-secret --set: every value lands in the .env, other keys are kept
#      byte for byte, a present key is replaced IN PLACE, the file is 0600, no temp file is left,
#      the values travelled on ssh STDIN and never on its argv, and the output names keys only —
#      with no ‹redacted› marker either, so the script printed nothing the broker had to mask
#   2  a LIVE Paddle key in a profile → refused before any ssh; .env untouched; value not printed
#   3  a LIVE Stripe key renamed through --keys → refused; a TEST one lands under the new name
#   4  a profile NAMED live, and prod-env → refused before the Keychain is ever read
#   5  key names off the allowlist (--set, --keys, a profile var with no --keys) → refused
#   6  a secret-named key on --set (its value would be on argv) → refused
#   7  a Paddle client token that is not test_…, PADDLE_ENVIRONMENT=live → refused
#   8  an env held by another instance, and a branch with no env → refused, .env untouched
#   9  --dry-run → names what would change, never reaches ssh
#  10  --unset removes a key; an unset of an absent key says `absent`
#  11  without --no-restart the console is bounced through env-mode.sh … keep
#  12  a value the boot's `. .env` would execute → refused
#
# Section M mutates env-set.sh and requires each mutant to FAIL a named case.
#
#   bash scripts/lib/env-set-test.sh

set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

for t in jq python3 awk; do
	command -v "$t" >/dev/null 2>&1 || {
		echo "FAIL - $t is required" >&2
		exit 1
	}
done

fails=0
ok() { echo "ok   - $1"; }
bad() {
	echo "FAIL - $1" >&2
	fails=$((fails + 1))
}

BOX_IP=192.0.2.10
SLUG=feat-x

# Fixture values, assembled so no literal credential shape is in this file.
P_SBX="pdl_""sdbx_apikey_""01hsandboxfixturevalue0001"
P_LIVE="pdl_""live_apikey_""01hlivefixturevalue00000001"
P_TOK="test_""clienttokenfixture0001"
P_TOK_LIVE="live_""clienttokenfixture0002"
P_WH="pdl_ntfset_""webhookfixture00000001"
S_TEST="sk_""test_""stripefixture000000000001"
S_LIVE="sk_""live_""stripefixture000000000002"
ALL_VALUES="$P_SBX $P_LIVE $P_TOK $P_TOK_LIVE $P_WH $S_TEST $S_LIVE"

# ── stubs ─────────────────────────────────────────────────────────────────────────────────────
STUBS="$TMP/bin"
mkdir -p "$STUBS"

cat >"$STUBS/ssh" <<'SH'
#!/usr/bin/env bash
# argv to the log, stdin to its own file, then the remote command run here against the fixture box.
n=$(( $(ls "$STUB_STDIN_DIR" | wc -l) + 1 ))
printf 'ssh %s\n' "$*" >>"$STUB_LOG"
cat >"$STUB_STDIN_DIR/$n"
cmd="${!#}"
cmd="${cmd//\/opt\/alethia/$STUB_REMOTE}"
exec sh -c "$cmd" <"$STUB_STDIN_DIR/$n"
SH
cat >"$STUBS/security" <<'SH'
#!/usr/bin/env bash
acct=""
while [ $# -gt 0 ]; do [ "$1" = -a ] && acct="$2"; shift; done
printf 'security %s\n' "$acct" >>"$STUB_LOG"
f="$STUB_KC/${acct//\//__}"
[ -f "$f" ] || exit 44
cat "$f"
SH
cat >"$STUBS/tofu" <<'SH'
#!/usr/bin/env bash
case "$*" in *"output -raw server_ipv4"*) printf '%s' "$STUB_BOX_IP"; exit 0 ;; esac
printf 'tofu %s\n' "$*" >>"$STUB_LOG"
SH
cat >"$STUBS/hcloud" <<'SH'
#!/usr/bin/env bash
exit 0
SH
chmod +x "$STUBS"/*

# The identity env.sh will compute for itself (CLAUDE_PID is pinned for every run below).
export CLAUDE_PID=$$
ME="$(cd "$ROOT" && bash -c '. scripts/lib/env-owner.sh; env_owner')"

ENV_BEFORE='# Minted by scripts/env.sh
OTHER_KEY=keep-me-exactly
PADDLE_ENVIRONMENT=placeholder
LAST=1'

# repo <env-set.sh source> — a repo holding env.sh, the libs (env-set.sh from <source>), creds.py
# and its profiles; a fixture box; a fixture HOME and Keychain. Prints the repo path; the box, HOME
# and Keychain sit beside it.
repo() {
	local r
	r="$(mktemp -d "$TMP/case.XXXXXX")"
	mkdir -p "$r/repo/scripts/lib" "$r/repo/scripts/creds" "$r/repo/infra/sandbox" \
		"$r/box/bin" "$r/box/envs/$SLUG" "$r/home/.alethia" "$r/kc" "$r/stdin"
	cp "$ROOT/scripts/env.sh" "$r/repo/scripts/env.sh"
	cp "$ROOT"/scripts/lib/*.sh "$r/repo/scripts/lib/"
	cp "$1" "$r/repo/scripts/lib/env-set.sh"
	cp "$ROOT/scripts/creds.py" "$r/repo/scripts/creds.py"
	cp "$ROOT/scripts/creds/profiles.json" "$r/repo/scripts/creds/profiles.json"
	echo '{"version":4,"resources":[]}' >"$r/repo/infra/sandbox/terraform.tfstate"
	git -C "$r/repo" init -q
	printf '%s\n' "$ENV_BEFORE" >"$r/box/envs/$SLUG/.env"
	cat >"$r/box/bin/env-registry.sh" <<'SH'
#!/bin/sh
cat "$(dirname "$0")/registry.json"
SH
	cat >"$r/box/bin/env-mode.sh" <<'SH'
#!/bin/sh
echo "env-mode $*" >>"$STUB_LOG"
SH
	chmod +x "$r/box/bin/"*.sh
	registry "$r" "$ME"
	cat >"$r/home/.alethia/creds-profiles.json" <<'JSON'
{"profiles": {
  "paddle-fx": {"source": "keychain", "vars": ["PADDLE_API_KEY", "NEXT_PUBLIC_PADDLE_CLIENT_TOKEN", "PADDLE_WEBHOOK_SECRET"]},
  "stripe-fx": {"source": "keychain", "vars": ["STRIPE_API_KEY"]},
  "stripe-live": {"source": "keychain", "vars": ["STRIPE_API_KEY"]},
  "mixed-fx": {"source": "keychain", "vars": ["PADDLE_API_KEY", "ALETHIA_CRED_ENCRYPTION_KEY"]}
}}
JSON
	kc "$r" paddle-fx PADDLE_API_KEY "$P_SBX"
	kc "$r" paddle-fx NEXT_PUBLIC_PADDLE_CLIENT_TOKEN "$P_TOK"
	kc "$r" paddle-fx PADDLE_WEBHOOK_SECRET "$P_WH"
	kc "$r" stripe-fx STRIPE_API_KEY "$S_TEST"
	kc "$r" stripe-live STRIPE_API_KEY "$S_TEST"
	kc "$r" mixed-fx PADDLE_API_KEY "$P_SBX"
	kc "$r" mixed-fx ALETHIA_CRED_ENCRYPTION_KEY "abcdefgh12345678"
	printf '%s' "$r"
}

kc() { printf '%s' "$4" >"$1/kc/$2__$3"; } # <case> <profile> <var> <value>

registry() { # <case> <owner of SLUG, or empty for no row>
	if [ -n "$2" ]; then
		jq -n --arg s "$SLUG" --arg o "$2" \
			'{($s): {consolePort: 3100, storagePort: 8400, database: "alethia_x", owner: $o}}' >"$1/box/bin/registry.json"
	else
		echo '{}' >"$1/box/bin/registry.json"
	fi
}

RC=0
OUT=""
LOG=""
C=""
run() { # <case dir> <env.sh set args…>
	C="$1"
	shift
	LOG="$C/log"
	: >"$LOG"
	rm -f "$C/stdin/"*
	OUT="$(cd "$C/repo" && HOME="$C/home" STUB_LOG="$LOG" STUB_KC="$C/kc" STUB_REMOTE="$C/box" \
		STUB_STDIN_DIR="$C/stdin" STUB_BOX_IP="$BOX_IP" ALETHIA_ENV_SLUG="$SLUG" \
		ALETHIA_SANDBOX_NO_IP_REFRESH=1 PATH="$STUBS:$PATH" bash scripts/env.sh set "$@" </dev/null 2>&1)"
	RC=$?
}

envfile() { cat "$C/box/envs/$SLUG/.env"; }
has() { grep -q -e "$1" "$LOG"; }
no_values_out() { # the output and the ssh argv carry no fixture value, and nothing needed redacting
	local v
	for v in $ALL_VALUES; do
		case "$OUT" in *"$v"*) echo "  a value reached the output"; return 1 ;; esac
		grep -q -F -- "$v" "$LOG" && { echo "  a value reached a logged argv"; return 1; }
	done
	case "$OUT" in *redacted*) echo "  the broker had to redact the output: $OUT"; return 1 ;; esac
	return 0
}
unchanged() { [ "$(envfile)" = "$ENV_BEFORE" ] || { echo "  .env changed"; return 1; }; }
no_ssh() { ! has '^ssh ' || { echo "  reached ssh"; return 1; }; }
refused() { # <label>
	[ "$RC" = 3 ] || { echo "  $1: rc=$RC (want 3): $OUT"; return 1; }
	no_ssh && unchanged && no_values_out
}

# ── cases ──────────────────────────────────────────────────────────────────────────────────────
case_1() {
	local r mode
	r="$(repo "$1")"
	run "$r" --profile paddle-fx --set PADDLE_ENVIRONMENT=sandbox --set BILLING_PROVIDER=paddle --no-restart
	[ "$RC" = 0 ] || { echo "  rc=$RC: $OUT"; return 1; }
	envfile | grep -qx "PADDLE_API_KEY=$P_SBX" || { echo "  PADDLE_API_KEY not written"; return 1; }
	envfile | grep -qx "NEXT_PUBLIC_PADDLE_CLIENT_TOKEN=$P_TOK" || { echo "  client token not written"; return 1; }
	envfile | grep -qx "PADDLE_WEBHOOK_SECRET=$P_WH" || { echo "  webhook secret not written"; return 1; }
	envfile | grep -qx "BILLING_PROVIDER=paddle" || { echo "  BILLING_PROVIDER not written"; return 1; }
	envfile | grep -qx "OTHER_KEY=keep-me-exactly" || { echo "  another key was disturbed"; return 1; }
	# Replaced IN PLACE: still the third line, exactly once.
	[ "$(envfile | sed -n 3p)" = "PADDLE_ENVIRONMENT=sandbox" ] || { echo "  PADDLE_ENVIRONMENT not replaced in place"; return 1; }
	[ "$(envfile | grep -c '^PADDLE_ENVIRONMENT=')" = 1 ] || { echo "  PADDLE_ENVIRONMENT duplicated"; return 1; }
	mode="$(stat -c %a "$C/box/envs/$SLUG/.env" 2>/dev/null || stat -f %Lp "$C/box/envs/$SLUG/.env")"
	[ "$mode" = 600 ] || { echo "  mode $mode, want 600"; return 1; }
	[ "$(find "$C/box/envs/$SLUG" -name '*.env-set.*' | wc -l | tr -d ' ')" = 0 ] || { echo "  temp file left"; return 1; }
	# Transport: the secret was on ssh's stdin.
	cat "$C/stdin/"* | grep -qxF "S PADDLE_API_KEY=$P_SBX" || { echo "  the key did not travel on stdin"; return 1; }
	no_values_out || return 1
	printf '%s' "$OUT" | grep -q 'set: PADDLE_API_KEY' || { echo "  output does not name the key: $OUT"; return 1; }
	printf '%s' "$OUT" | grep -q 'replaced: PADDLE_ENVIRONMENT' || { echo "  output does not name the replacement: $OUT"; return 1; }
	has 'env-mode' && { echo "  restarted despite --no-restart"; return 1; }
	return 0
}

case_2() {
	local r
	r="$(repo "$1")"
	kc "$r" paddle-fx PADDLE_API_KEY "$P_LIVE"
	run "$r" --profile paddle-fx --no-restart
	refused "live paddle key" || return 1
	printf '%s' "$OUT" | grep -q 'LIVE' || { echo "  refusal does not say live: $OUT"; return 1; }
}

case_3() {
	local r
	r="$(repo "$1")"
	kc "$r" stripe-fx STRIPE_API_KEY "$S_LIVE"
	run "$r" --profile stripe-fx --keys STRIPE_SECRET_KEY=STRIPE_API_KEY --no-restart
	refused "live stripe key" || return 1
	kc "$r" stripe-fx STRIPE_API_KEY "$S_TEST"
	run "$r" --profile stripe-fx --keys STRIPE_SECRET_KEY=STRIPE_API_KEY --no-restart
	[ "$RC" = 0 ] || { echo "  test key: rc=$RC: $OUT"; return 1; }
	envfile | grep -qx "STRIPE_SECRET_KEY=$S_TEST" || { echo "  renamed key not written"; return 1; }
	envfile | grep -q '^STRIPE_API_KEY=' && { echo "  wrote the profile var's own name too"; return 1; }
	no_values_out
}

case_4() {
	local r p
	r="$(repo "$1")"
	for p in stripe-live prod-env; do
		run "$r" --profile "$p" --no-restart
		refused "profile $p" || return 1
		has '^security ' && { echo "  profile $p: the Keychain was read"; return 1; }
	done
	return 0
}

case_5() {
	local r
	r="$(repo "$1")"
	run "$r" --set ALETHIA_DEPLOYMENT_MODE=self --no-restart
	refused "--set off-list" || return 1
	run "$r" --profile mixed-fx --keys ALETHIA_CRED_ENCRYPTION_KEY --no-restart
	refused "--keys off-list" || return 1
	run "$r" --profile mixed-fx --no-restart
	refused "profile var off-list" || return 1
	run "$r" --unset BETTER_AUTH_SECRET --no-restart
	refused "--unset off-list"
}

case_6() {
	local r
	r="$(repo "$1")"
	run "$r" --set "STRIPE_WEBHOOK_SECRET=whsec_fixture000000000" --no-restart
	refused "secret name on argv" || return 1
	printf '%s' "$OUT" | grep -q 'creds profile' || { echo "  refusal does not name the profile route: $OUT"; return 1; }
}

case_7() {
	local r
	r="$(repo "$1")"
	kc "$r" paddle-fx NEXT_PUBLIC_PADDLE_CLIENT_TOKEN "$P_TOK_LIVE"
	run "$r" --profile paddle-fx --no-restart
	refused "live client token" || return 1
	run "$r" --set PADDLE_ENVIRONMENT=live --no-restart
	refused "PADDLE_ENVIRONMENT=live"
}

case_8() {
	local r
	r="$(repo "$1")"
	registry "$r" "someone@elsewhere#1.2"
	run "$r" --profile paddle-fx --no-restart
	[ "$RC" = 3 ] || { echo "  foreign env: rc=$RC: $OUT"; return 1; }
	unchanged || return 1
	no_values_out || return 1
	printf '%s' "$OUT" | grep -q 'someone@elsewhere' || { echo "  refusal does not name the holder: $OUT"; return 1; }
	registry "$r" ""
	run "$r" --set BILLING_PROVIDER=stripe --no-restart
	[ "$RC" = 3 ] || { echo "  no env: rc=$RC: $OUT"; return 1; }
	unchanged || return 1
	printf '%s' "$OUT" | grep -q 'env:up' || { echo "  no-env refusal does not name env:up: $OUT"; return 1; }
}

case_9() {
	local r
	r="$(repo "$1")"
	run "$r" --profile paddle-fx --set BILLING_PROVIDER=paddle --unset STRIPE_CARD_CHECKOUT --dry-run
	[ "$RC" = 0 ] || { echo "  rc=$RC: $OUT"; return 1; }
	no_ssh && unchanged && no_values_out || return 1
	printf '%s' "$OUT" | grep -q 'would set: .*PADDLE_API_KEY.*BILLING_PROVIDER' || { echo "  names missing: $OUT"; return 1; }
	printf '%s' "$OUT" | grep -q 'would unset: *STRIPE_CARD_CHECKOUT' || { echo "  unset missing: $OUT"; return 1; }
}

case_10() {
	local r
	r="$(repo "$1")"
	run "$r" --unset PADDLE_ENVIRONMENT --unset PADDLE_PRICE_TEAM --no-restart
	[ "$RC" = 0 ] || { echo "  rc=$RC: $OUT"; return 1; }
	envfile | grep -q '^PADDLE_ENVIRONMENT=' && { echo "  not removed"; return 1; }
	envfile | grep -qx 'LAST=1' || { echo "  another key was disturbed"; return 1; }
	printf '%s' "$OUT" | grep -q 'unset: PADDLE_ENVIRONMENT' || { echo "  $OUT"; return 1; }
	printf '%s' "$OUT" | grep -q 'absent: PADDLE_PRICE_TEAM' || { echo "  $OUT"; return 1; }
}

case_11() {
	local r
	r="$(repo "$1")"
	run "$r" --set BILLING_PROVIDER=stripe
	[ "$RC" = 0 ] || { echo "  rc=$RC: $OUT"; return 1; }
	has "env-mode $SLUG 3100 8400 alethia_x  keep" || { echo "  console not bounced:"; sed 's/^/    /' "$LOG"; return 1; }
}

case_12() {
	local r
	r="$(repo "$1")"
	run "$r" --set 'NRA_ESHOP_NUMBER=1;touch /tmp/x' --no-restart
	refused "shell metacharacters"
}

ALL="1 2 3 4 5 6 7 8 9 10 11 12"
SRC="$ROOT/scripts/lib/env-set.sh"
for c in $ALL; do
	if why="$(case_"$c" "$SRC" 2>&1)"; then ok "case $c"; else bad "case $c"$'\n'"$why"; fi
done

# ── M: mutants — each must fail the case named ─────────────────────────────────────────────────
mutant() { # <label> <case> <sed expression>
	local m="$TMP/mutant.sh"
	sed -e "$3" "$SRC" >"$m"
	cmp -s "$m" "$SRC" && {
		bad "mutant '$1' did not change the file (stale sed)"
		return
	}
	if case_"$2" "$m" >/dev/null 2>&1; then bad "mutant '$1' survived case $2"; else ok "mutant '$1' killed by case $2"; fi
}

# shellcheck disable=SC2016  # a sed program over env-set.sh, not a shell expansion
mutant "no live-shape check" 2 's/sk_live_\* | rk_live_\* | pk_live_\* | pdl_live_\* | live_\* | \*_live_\*)/NEVER_MATCHES)/; s/\[\[ "\$v" == pdl_sdbx_\* \]\]/true/'
# shellcheck disable=SC2016  # a sed program over env-set.sh, not a shell expansion
mutant "no owner check" 8 "s/\[ \\\\\"\\\\\$_o\\\\\" = '\$me' \]/true/"
# shellcheck disable=SC2016  # a sed program over env-set.sh, not a shell expansion
mutant "values on argv" 1 's/^env_set_apply '"'"'\$REMOTE/: '"'"'\$(env_set_payload)'"'"'; env_set_apply '"'"'$REMOTE/'
# shellcheck disable=SC2016  # a sed program over env-set.sh, not a shell expansion
mutant "no secret-name refusal" 6 's/^    env_set_secret_name "\$n" &&$/    false \&\&/'
# shellcheck disable=SC2016  # a sed program over env-set.sh, not a shell expansion
mutant "no profile-name refusal" 4 's/\*live\* | \*prod\*) return 0/NEVER) return 0/'

if [ "$fails" -eq 0 ]; then
	echo "✓ env:set self-test passed"
else
	echo "✗ env:set self-test: $fails failed"
fi
[ "$fails" -eq 0 ]
