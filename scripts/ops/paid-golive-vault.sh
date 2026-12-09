#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# The paid go-live's vault switch: read or change the FOUR direct-card keys in the production vault
# (AWS Secrets Manager `alethia/prod/env`), and nothing else. docs/releases/paid-golive-2027.md says
# when each step runs.
#
#   paid-golive-vault.sh status
#   paid-golive-vault.sh set NRA_ESHOP_NUMBER=<number> [--dry-run]
#   paid-golive-vault.sh set STRIPE_TAX_ENABLED=true [--dry-run]
#   paid-golive-vault.sh set STRIPE_CARD_CHECKOUT=1 [--dry-run]
#   paid-golive-vault.sh set DIRECT_SALE_OPENS_ON=<YYYY-MM-DD> [--dry-run]  # moves the first sale day
#   paid-golive-vault.sh unset STRIPE_CARD_CHECKOUT [--dry-run]             # the rollback
#   paid-golive-vault.sh --self-test                                        # hermetic: stub aws, no vault
#
# WHAT IT TOUCHES. Only STRIPE_CARD_CHECKOUT, STRIPE_TAX_ENABLED, NRA_ESHOP_NUMBER and
# DIRECT_SALE_OPENS_ON. None of them is a
# secret (the e-shop number is printed on the imprint and on every фактура), so `status` prints their
# values; every OTHER key of the secret is carried through untouched and never printed. The secret is
# held in a shell variable, transformed with jq, and written back through a 0600 file in a private
# temp dir (`put-secret-value --secret-string file://…`), so no value is on any argv.
#
# WHAT IT REFUSES (exit 3):
#   · any other key name;
#   · a value of the wrong shape: STRIPE_CARD_CHECKOUT only "1", STRIPE_TAX_ENABLED only "true",
#     NRA_ESHOP_NUMBER only ≤10 letters, digits or hyphens (direct-card.ts NRA_ESHOP_NUMBER_SHAPE),
#     DIRECT_SALE_OPENS_ON only a real calendar day written YYYY-MM-DD (direct-card.ts
#     `directSaleOpensOn`, which refuses every live sale on anything else);
#   · STRIPE_CARD_CHECKOUT=1 while the vault does not already hold a well-formed NRA_ESHOP_NUMBER and
#     STRIPE_TAX_ENABLED=true — the console would refuse every sale anyway, and the order in the runbook
#     is what keeps the switch the last key.
#
# WHAT IT NO LONGER REFUSES: the switch before the first sale day. The DATE is the console's gate now
# (direct-card.ts `sale_not_started`): a live sale is refused before DIRECT_SALE_OPENS_ON, or
# 2027-01-02 in Sofia when that is unset, whatever the vault holds. So the switch can be written ahead
# of the day and the checkout opens at Sofia midnight by itself. The founder's preconditions (capital
# paid, IP pack signed) are NOT checkable here; the runbook asks for an explicit "go" before the
# switch is written, and before the day is moved.
# Unsetting is never refused: switching the checkout off must always be possible.
#
# A changed vault reaches the console only on the next deploy (the box's .env is assembled from it by
# scripts/ci/deploy-console-assemble-env.sh). This script prints that next step; it does not deploy.
#
# The vault's coordinates come from the `prod-env` profile in scripts/creds/profiles.json (asm_path,
# region, aws_profile), the same place apps/console/scripts/ops/platform-alert-paging.ts reads them.

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
PROFILES="$ROOT/scripts/creds/profiles.json"

# The aws binary. Replaced only by --self-test, with a stub that keeps the secret in a file.
AWS_BIN="aws"
readonly KEYS_RE='^(STRIPE_CARD_CHECKOUT|STRIPE_TAX_ENABLED|NRA_ESHOP_NUMBER|DIRECT_SALE_OPENS_ON)$'
readonly ESHOP_RE='^[0-9A-Za-z-]{1,10}$'
readonly DAY_RE='^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
# The console's first sale day when DIRECT_SALE_OPENS_ON is unset (direct-card.ts
# DEFAULT_DIRECT_SALE_OPENS_ON). Shown by `status`; never used to decide anything here.
readonly DEFAULT_OPENS_ON="2027-01-02"

# Prints a refusal and exits 3. Never given a secret value.
refuse() {
	echo "✗ paid-golive-vault refused: $*" >&2
	exit 3
}

# Prints the usage and exits 2.
usage() {
	sed -n '9,15p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//' >&2
	exit 2
}

# Reads one field of the prod-env creds profile.
profile_field() {
	jq -r --arg f "$1" '.profiles["prod-env"][$f] // ""' "$PROFILES"
}

# Runs aws against the vault's region, under the profile's AWS profile unless one is already set.
vault_aws() {
	local region profile
	region="$(profile_field region)"
	profile="$(profile_field aws_profile)"
	if [ -z "${AWS_PROFILE:-}" ] && [ -n "$profile" ]; then
		AWS_PROFILE="$profile" "$AWS_BIN" "$@" --region "$region"
	else
		"$AWS_BIN" "$@" --region "$region"
	fi
}

# The whole secret as JSON, into the variable named by $1. Never printed.
read_secret() {
	local text
	text="$(vault_aws secretsmanager get-secret-value --secret-id "$(profile_field asm_path)" --query SecretString --output text)"
	printf '%s' "$text" | jq -e 'type == "object"' >/dev/null || refuse "the vault secret is not a JSON object"
	printf -v "$1" '%s' "$text"
}

# Writes the JSON in $1 back as the secret, through a 0600 file in a private temp dir.
write_secret() {
	local dir
	dir="$(mktemp -d)"
	chmod 700 "$dir"
	(umask 077 && printf '%s' "$1" >"$dir/secret.json")
	if ! vault_aws secretsmanager put-secret-value --secret-id "$(profile_field asm_path)" \
		--secret-string "file://$dir/secret.json" >/dev/null; then
		rm -rf "$dir"
		refuse "aws secretsmanager put-secret-value failed; the vault is unchanged"
	fi
	rm -rf "$dir"
}

# The value of one of the four keys in the JSON $1 ("" when absent).
key_value() {
	printf '%s' "$1" | jq -r --arg k "$2" '.[$k] // "" | tostring'
}

# Whether $1 is a real calendar day written YYYY-MM-DD (2027-02-30 is not). jq does the calendar,
# because `date` parses differently on GNU and BSD; any jq failure reads as "not a day".
is_calendar_day() {
	[[ "$1" =~ $DAY_RE ]] || return 1
	[ "$(jq -nr --arg d "$1" '$d | strptime("%Y-%m-%d") | mktime | strftime("%Y-%m-%d")' 2>/dev/null)" = "$1" ]
}

# Refuses a value of the wrong shape for its key.
check_value() {
	local key="$1" value="$2"
	case "$key" in
	STRIPE_CARD_CHECKOUT) [ "$value" = "1" ] || refuse "STRIPE_CARD_CHECKOUT takes only 1 (unset it to switch off)" ;;
	STRIPE_TAX_ENABLED) [ "$value" = "true" ] || refuse "STRIPE_TAX_ENABLED takes only true (unset it to switch off)" ;;
	NRA_ESHOP_NUMBER) [[ "$value" =~ $ESHOP_RE ]] || refuse "NRA_ESHOP_NUMBER must be 1-10 letters, digits or hyphens" ;;
	DIRECT_SALE_OPENS_ON) is_calendar_day "$value" || refuse "DIRECT_SALE_OPENS_ON must be a real day, YYYY-MM-DD (Sofia)" ;;
	esac
}

# Refuses switching the checkout on before its preconditions hold in the vault. The date is not one of
# them: the console refuses every live sale before the first sale day (see the header).
check_checkout_preconditions() {
	local secret="$1"
	[[ "$(key_value "$secret" NRA_ESHOP_NUMBER)" =~ $ESHOP_RE ]] || refuse "set NRA_ESHOP_NUMBER first (docs/releases/paid-golive-2027.md)"
	[ "$(key_value "$secret" STRIPE_TAX_ENABLED)" = "true" ] || refuse "set STRIPE_TAX_ENABLED=true first (docs/releases/paid-golive-2027.md)"
}

# Prints the four keys as the vault holds them; an unset first sale day names the console's default.
cmd_status() {
	local secret="" key value
	read_secret secret
	for key in NRA_ESHOP_NUMBER STRIPE_TAX_ENABLED STRIPE_CARD_CHECKOUT DIRECT_SALE_OPENS_ON; do
		value="$(key_value "$secret" "$key")"
		if [ -z "$value" ] && [ "$key" = DIRECT_SALE_OPENS_ON ]; then value="(unset: $DEFAULT_OPENS_ON, the default)"; fi
		printf '%-22s %s\n' "$key" "${value:-(unset)}"
	done
}

# Sets or unsets one key, after every check, unless --dry-run.
cmd_change() {
	local op="$1" arg="$2" dry="$3" key value="" secret="" next before
	if [ "$op" = set ]; then
		[[ "$arg" == *=* ]] || usage
		key="${arg%%=*}"
		value="${arg#*=}"
	else
		key="$arg"
	fi
	[[ "$key" =~ $KEYS_RE ]] || refuse "only STRIPE_CARD_CHECKOUT, STRIPE_TAX_ENABLED, NRA_ESHOP_NUMBER and DIRECT_SALE_OPENS_ON may be changed here"
	[ "$op" = set ] && check_value "$key" "$value"
	read_secret secret
	[ "$op" = set ] && [ "$key" = STRIPE_CARD_CHECKOUT ] && check_checkout_preconditions "$secret"
	before="$(key_value "$secret" "$key")"
	if [ "$op" = set ]; then
		next="$(printf '%s' "$secret" | jq -c --arg k "$key" --arg v "$value" '.[$k] = $v')"
	else
		next="$(printf '%s' "$secret" | jq -c --arg k "$key" 'del(.[$k])')"
	fi
	printf '%s: %s → %s\n' "$key" "${before:-(unset)}" "${value:-(unset)}"
	if [ "$dry" = 1 ]; then
		echo "dry run: the vault is unchanged"
		return 0
	fi
	write_secret "$next"
	echo "✓ written to $(profile_field asm_path). It reaches the console on the next deploy:"
	echo "  gh workflow run deploy-console.yml --ref main"
}

# Hermetic self-test: a stub aws keeps the secret in a temp file. Every refusal is asserted by exit code.
self_test() {
	local tmp stub fail=0
	tmp="$(mktemp -d)"
	stub="$tmp/aws"
	cat >"$stub" <<'STUB'
#!/usr/bin/env bash
store="$(dirname "$0")/store.json"
case "$*" in
*get-secret-value*) cat "$store" ;;
*put-secret-value*) all="$*"; src="${all##*file://}"; src="${src%% *}"; cp "$src" "$store" ;;
*) exit 9 ;;
esac
STUB
	chmod +x "$stub"
	AWS_BIN="$stub"
	printf '%s' '{"OTHER_SECRET":"keep-me","STRIPE_TAX_ENABLED":""}' >"$tmp/store.json"

	# Runs the script's own command in a subshell; prints its exit code.
	run() { (cmd_change "$@") >/dev/null 2>"$tmp/err" && echo 0 || echo $?; }
	# Fails the self-test with a message unless $1 = $2.
	expect() {
		if [ "$1" != "$2" ]; then
			echo "  ✗ $3 (got $1, want $2): $(cat "$tmp/err" 2>/dev/null)" >&2
			fail=1
		fi
	}

	expect "$(run set OTHER_SECRET=x 0)" 3 "an unlisted key is refused"
	expect "$(run set STRIPE_CARD_CHECKOUT=true 0)" 3 "the switch takes only 1"
	expect "$(run set STRIPE_TAX_ENABLED=1 0)" 3 "tax takes only true"
	expect "$(run set 'NRA_ESHOP_NUMBER=RF 1*2' 0)" 3 "a malformed number is refused"
	expect "$(run set NRA_ESHOP_NUMBER=12345678901 0)" 3 "an 11-character number is refused"
	expect "$(run set STRIPE_CARD_CHECKOUT=1 0)" 3 "the switch is refused before the number and tax"
	expect "$(run set DIRECT_SALE_OPENS_ON=02.01.2027 0)" 3 "a day in another format is refused"
	expect "$(run set DIRECT_SALE_OPENS_ON=2027-02-30 0)" 3 "a day that does not exist is refused"
	expect "$(run set DIRECT_SALE_OPENS_ON=2027-1-2 0)" 3 "an unpadded day is refused"
	expect "$(run set DIRECT_SALE_OPENS_ON=2027-01-02 0)" 0 "a real day is set"
	expect "$(jq -r '.DIRECT_SALE_OPENS_ON' "$tmp/store.json")" 2027-01-02 "the day is in the vault"
	expect "$(run set NRA_ESHOP_NUMBER=RF0001234 0)" 0 "the number is set"
	expect "$(run set STRIPE_TAX_ENABLED=true 0)" 0 "tax is set"
	expect "$(run set STRIPE_CARD_CHECKOUT=1 1)" 0 "a dry run of the switch passes once number and tax are in"
	expect "$(jq -r '.STRIPE_CARD_CHECKOUT // "absent"' "$tmp/store.json")" absent "a dry run writes nothing"
	expect "$(run set STRIPE_CARD_CHECKOUT=1 0)" 0 "the switch is set ahead of the day (the console holds the date)"
	expect "$(jq -r '.STRIPE_CARD_CHECKOUT' "$tmp/store.json")" 1 "the switch is in the vault"
	expect "$(jq -r '.OTHER_SECRET' "$tmp/store.json")" keep-me "other keys are carried through"
	expect "$(run unset STRIPE_CARD_CHECKOUT 0)" 0 "the rollback unsets the switch"
	expect "$(jq -r '.STRIPE_CARD_CHECKOUT // "absent"' "$tmp/store.json")" absent "the switch is gone"
	expect "$(run unset DIRECT_SALE_OPENS_ON 0)" 0 "the day can be unset (back to the default)"
	expect "$(jq -r '.DIRECT_SALE_OPENS_ON // "absent"' "$tmp/store.json")" absent "the day is gone"
	printf '%s' '{"NRA_ESHOP_NUMBER":"RF0001234"}' >"$tmp/store.json"
	expect "$(run set STRIPE_CARD_CHECKOUT=1 0)" 3 "the switch is refused without Stripe Tax"
	printf '%s' '{"STRIPE_TAX_ENABLED":"true"}' >"$tmp/store.json"
	expect "$(run set STRIPE_CARD_CHECKOUT=1 0)" 3 "the switch is refused without the number"

	rm -rf "$tmp"
	if [ "$fail" = 0 ]; then echo "✓ paid-golive-vault self-test passed"; else exit 1; fi
}

main() {
	[ $# -ge 1 ] || usage
	case "$1" in
	--self-test) self_test ;;
	status) cmd_status ;;
	set | unset)
		[ $# -ge 2 ] || usage
		local dry=0
		[ "${3:-}" = "--dry-run" ] && dry=1
		cmd_change "$1" "$2" "$dry"
		;;
	*) usage ;;
	esac
}

main "$@"
