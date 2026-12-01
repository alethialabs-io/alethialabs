#!/usr/bin/env bash
# shellcheck shell=bash
# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# `pnpm env:set` — put provider TEST keys (Paddle sandbox, Stripe test) into ONE branch env's
# box-side .env, the sanctioned way. Sourced by scripts/env.sh, which owns the box plumbing this
# reuses: slug(), env_owner, ssh_box, ensure_ssh_allowlist, restart_env_console.
#
# WHY. A branch env's .env is minted on the box and carries no provider credential (mint_env in
# env.sh), so billing could not be exercised end to end on a branch env, and a hand-append over
# ssh is refused by policy. This is the narrow door: test keys only, named keys only, the caller's
# own env only, and no value ever on argv, on screen or in a log.
#
# HOW A SECRET TRAVELS
#   1. `--profile <p>` names a `pnpm creds` profile (scripts/creds/profiles.json, or the
#      machine-local overlay). env.sh re-executes itself UNDER scripts/creds.py, which resolves the
#      profile and puts the values in the child's ENVIRONMENT only — never argv — and redacts the
#      child's output. The re-executed child is marked with ALETHIA_ENV_SET_RESOLVED=<profile>.
#   2. The child checks every value against the test-key rules below BEFORE anything remote runs.
#   3. The values are written as `S NAME=VALUE` lines to ssh's STDIN (printf is a bash builtin, so
#      no process ever carries a value on its argv); the remote command line names keys only.
#   4. On the box, env_set_apply rewrites the .env atomically: a temp file in the same directory
#      (umask 077, mode 0600) and `mv`. Other keys are kept byte for byte; a key being set
#      replaces its existing line in place; a key being unset is dropped.
#
# WHAT IT REFUSES (exit 3, and the value is never printed in the refusal)
#   · a key NAME outside ENV_SET_NAME_RE — provider billing keys only
#   · a profile whose name says live or prod (`*live*`, `*prod*`), before it is ever resolved
#   · a live-shaped value anywhere: sk_live_ / rk_live_ / pk_live_ / pdl_live_ / live_…
#   · PADDLE_API_KEY not pdl_sdbx_…, NEXT_PUBLIC_PADDLE_CLIENT_TOKEN not test_…,
#     PADDLE_ENVIRONMENT not sandbox, a Stripe secret/restricted key not sk_test_/rk_test_, a
#     publishable key not pk_test_, BILLING_PROVIDER not stripe|paddle
#   · a secret-shaped NAME (…KEY, …SECRET, …TOKEN) given with --set: its value would be on argv
#   · a value outside a shell-safe character set — the boot SOURCES this file (`. .env`)
#   · an env this instance does not hold (the registry owner is not env_owner) — `dev` included,
#     unless the registry says the caller holds it, which is how every other env:* command reads it
#
# Self-test (hermetic — stub ssh, stub Keychain, no box): bash scripts/lib/env-set-test.sh

# Key names that may be set. Provider billing configuration and nothing else: a widening here is
# a reviewed diff, which is the point of keeping it a single regex. The release gate's market
# waiver flag is deliberately NOT here: scripts/check-billing-test-market-flag.mjs allows it to be
# set in release-gate.yml only (#5443), and a branch env runs on exactly the test key it waives.
# CHECKOUT_UI is presentation only (which checkout SURFACE a rail is drawn with,
# apps/console/lib/billing/checkout-ui.ts) — it never chooses the provider or touches a key.
ENV_SET_NAME_RE='^(PADDLE_[A-Z0-9_]+|NEXT_PUBLIC_PADDLE_[A-Z0-9_]+|STRIPE_[A-Z0-9_]+|NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY|BILLING_PROVIDER|NRA_ESHOP_NUMBER|CHECKOUT_UI)$'

# A value is written unquoted into a file the boot SOURCES, so it is held to characters a shell
# reads literally. Every real test key, webhook secret, price id and flag fits this.
ENV_SET_VALUE_RE='^[A-Za-z0-9_.:/@+=,%-]+$'

ENV_SET_PROFILE=""
ENV_SET_KEYS=""   # space-separated TARGET=SOURCE pairs (from --keys, or the profile's vars)
ENV_SET_SETS=()   # NAME=VALUE from --set (non-secret values only)
ENV_SET_UNSETS="" # space-separated NAMEs
ENV_SET_DRY=0
ENV_SET_RESTART=1

# Refuse on policy (not on argument shape, which is usage_error's exit 2).
env_set_refuse() {
  echo "✗ env:set refused: $*" >&2
  exit 3
}

# Whether NAME may be set or unset at all.
env_set_name_allowed() { [[ "$1" =~ $ENV_SET_NAME_RE ]]; }

# Whether NAME marks a secret, whose value must come from a creds profile rather than argv.
env_set_secret_name() { [[ "$1" =~ (KEY|SECRET|TOKEN)$ ]]; }

# Whether a creds profile name says live or production. Checked before the profile is resolved, so
# a refused profile is never even read out of the Keychain or the vault.
env_set_profile_refused() {
  local p
  p="$(printf '%s' "$1" | tr '[:upper:]' '[:lower:]')"
  case "$p" in *live* | *prod*) return 0 ;; esac
  return 1
}

# Checks one value for one target name. Prints the REASON on failure, never the value.
env_set_value_check() { # <name> <value>
  local n="$1" v="$2"
  [ -n "$v" ] || {
    echo "$n is empty (use --unset to remove a key)"
    return 1
  }
  [[ "$v" =~ $ENV_SET_VALUE_RE ]] || {
    echo "$n has characters outside [A-Za-z0-9_.:/@+=,%-] — the boot sources this file"
    return 1
  }
  # Live shapes anywhere, whatever the name says.
  case "$v" in
  sk_live_* | rk_live_* | pk_live_* | pdl_live_* | live_* | *_live_*)
    echo "$n carries a LIVE-shaped value — test keys only"
    return 1
    ;;
  esac
  case "$n" in
  PADDLE_API_KEY | PADDLE_*_API_KEY)
    [[ "$v" == pdl_sdbx_* ]] || {
      echo "$n is not a Paddle sandbox key (pdl_sdbx_…)"
      return 1
    }
    ;;
  NEXT_PUBLIC_PADDLE_CLIENT_TOKEN)
    [[ "$v" == test_* ]] || {
      echo "$n is not a Paddle sandbox client token (test_…)"
      return 1
    }
    ;;
  PADDLE_ENVIRONMENT)
    [ "$v" = sandbox ] || {
      echo "$n must be sandbox"
      return 1
    }
    ;;
  NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY | STRIPE_PUBLISHABLE_KEY)
    [[ "$v" == pk_test_* ]] || {
      echo "$n is not a Stripe test publishable key (pk_test_…)"
      return 1
    }
    ;;
  STRIPE_SECRET_KEY | STRIPE_API_KEY | STRIPE_RESTRICTED_KEY | STRIPE_*_SECRET_KEY | STRIPE_*_API_KEY)
    [[ "$v" == sk_test_* || "$v" == rk_test_* ]] || {
      echo "$n is not a Stripe test key (sk_test_… or rk_test_…)"
      return 1
    }
    ;;
  BILLING_PROVIDER)
    case "$v" in stripe | paddle) ;; *)
      echo "$n must be stripe or paddle"
      return 1
      ;;
    esac
    ;;
  esac
  # Any Stripe-key-shaped value under any name must be a test one (the live case is caught above;
  # this catches a shape that is neither).
  case "$v" in
  sk_* | rk_* | pk_*)
    case "$v" in sk_test_* | rk_test_* | pk_test_*) ;; *)
      echo "$n looks like a Stripe key but is not a test one"
      return 1
      ;;
    esac
    ;;
  esac
  return 0
}

# The argument parse. Pure: nothing remote, nothing resolved — the dispatcher runs it before any
# IP lookup (#5504). Shape errors exit 2 (usage_error); policy refusals exit 3.
env_set_flags() {
  local a v n seen=" "
  ENV_SET_PROFILE=""
  ENV_SET_KEYS=""
  ENV_SET_SETS=()
  ENV_SET_UNSETS=""
  ENV_SET_DRY=0
  ENV_SET_RESTART=1
  local keys_arg=""
  while [ $# -gt 0 ]; do
    a="$1"
    case "$a" in
    --profile | --keys | --set | --unset)
      [ $# -ge 2 ] || usage_error "env:set $a needs a value"
      v="$2"
      shift 2
      ;;
    --profile=* | --keys=* | --set=* | --unset=*)
      v="${a#*=}"
      a="${a%%=*}"
      shift
      ;;
    --dry-run)
      ENV_SET_DRY=1
      shift
      continue
      ;;
    --no-restart)
      ENV_SET_RESTART=0
      shift
      continue
      ;;
    *) usage_error "env:set: unknown argument '$a' — takes --profile <p> [--keys K[,K=SRC]…] [--set NAME=VALUE]… [--unset NAME]… [--dry-run] [--no-restart]" ;;
    esac
    case "$a" in
    --profile)
      [ -z "$ENV_SET_PROFILE" ] || usage_error "env:set takes one --profile"
      [[ "$v" =~ ^[A-Za-z0-9_.-]+$ ]] || usage_error "env:set: '$v' is not a profile name"
      ENV_SET_PROFILE="$v"
      ;;
    --keys) keys_arg="${keys_arg:+$keys_arg,}$v" ;;
    --set)
      n="${v%%=*}"
      [ "$n" != "$v" ] || usage_error "env:set --set takes NAME=VALUE (got only a name: $n)"
      [[ "$n" =~ ^[A-Z_][A-Z0-9_]*$ ]] || usage_error "env:set: '$n' is not a key name"
      ENV_SET_SETS+=("$v")
      ;;
    --unset)
      [[ "$v" =~ ^[A-Z_][A-Z0-9_]*$ ]] || usage_error "env:set: '$v' is not a key name"
      ENV_SET_UNSETS="$ENV_SET_UNSETS $v"
      ;;
    esac
  done

  if [ -n "$keys_arg" ]; then
    [ -n "$ENV_SET_PROFILE" ] || usage_error "env:set --keys needs --profile (the values come from it)"
    local IFS=,
    for v in $keys_arg; do
      [ -n "$v" ] || continue
      case "$v" in
      *=*) ENV_SET_KEYS="$ENV_SET_KEYS ${v%%=*}=${v#*=}" ;;
      *) ENV_SET_KEYS="$ENV_SET_KEYS $v=$v" ;;
      esac
    done
    unset IFS
  fi
  [ -n "$ENV_SET_PROFILE" ] || [ "${#ENV_SET_SETS[@]}" -gt 0 ] || [ -n "$ENV_SET_UNSETS" ] ||
    usage_error "env:set has nothing to do — give --profile, --set or --unset"

  # Policy, still before anything is resolved.
  if [ -n "$ENV_SET_PROFILE" ] && env_set_profile_refused "$ENV_SET_PROFILE"; then
    env_set_refuse "profile '$ENV_SET_PROFILE' is named live/prod — only test-key profiles may reach a branch env."
  fi
  local pair t s
  for pair in $ENV_SET_KEYS; do
    t="${pair%%=*}"
    s="${pair#*=}"
    [[ "$t" =~ ^[A-Z_][A-Z0-9_]*$ && "$s" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] ||
      usage_error "env:set --keys: '$pair' is not NAME or NAME=PROFILE_VAR"
    env_set_name_allowed "$t" || env_set_refuse "$t is not on the env:set allowlist (provider billing keys only)."
    case "$seen" in *" $t "*) usage_error "env:set: $t is named twice" ;; esac
    seen="$seen$t "
  done
  local reason
  for v in ${ENV_SET_SETS[@]+"${ENV_SET_SETS[@]}"}; do
    n="${v%%=*}"
    env_set_name_allowed "$n" || env_set_refuse "$n is not on the env:set allowlist (provider billing keys only)."
    env_set_secret_name "$n" &&
      env_set_refuse "$n is a secret — its value must come from a creds profile (--profile … --keys $n), never from argv."
    reason="$(env_set_value_check "$n" "${v#*=}")" || env_set_refuse "$reason"
    case "$seen" in *" $n "*) usage_error "env:set: $n is named twice" ;; esac
    seen="$seen$n "
  done
  for n in $ENV_SET_UNSETS; do
    env_set_name_allowed "$n" || env_set_refuse "$n is not on the env:set allowlist (provider billing keys only)."
    case "$seen" in *" $n "*) usage_error "env:set: $n is named twice" ;; esac
    seen="$seen$n "
  done
}

# The vars a profile defines, one per line — names only, read through scripts/creds.py's own loader
# so the repo file and the machine-local overlay resolve exactly as `pnpm creds` resolves them.
# Exit 4: no such profile. Empty output: the profile does not list its vars (say --keys).
env_set_profile_vars() { # <profile>
  python3 -c '
import sys
sys.path.insert(0, sys.argv[1])
import creds
p = creds.load_profiles().get(sys.argv[2])
if p is None:
    sys.exit(4)
for v in p.get("vars", []) if isinstance(p.get("vars"), list) else []:
    print(v)
' "$ROOT/scripts" "$1"
}

# The payload for env_set_apply, on STDOUT — which the caller pipes straight into ssh. One line per
# change: `S NAME=VALUE` or `U NAME`. Called only after every value passed env_set_value_check.
env_set_payload() {
  local pair t s v
  for pair in $ENV_SET_KEYS; do
    t="${pair%%=*}"
    s="${pair#*=}"
    printf 'S %s=%s\n' "$t" "${!s}"
  done
  for v in ${ENV_SET_SETS[@]+"${ENV_SET_SETS[@]}"}; do printf 'S %s\n' "$v"; done
  for t in $ENV_SET_UNSETS; do printf 'U %s\n' "$t"; done
}

# RUNS ON THE BOX, shipped as text (`declare -f`), the way mint_env ships dotenv_reconcile. POSIX sh
# and POSIX awk. stdin: the payload. Arg: the .env path. Stdout: key NAMES only —
# `set:N` (added), `replaced:N`, `unset:N`, `absent:N` (an unset of a key the file did not have).
# Exit 4: the .env does not exist (the env was never minted). Exit 5: the rewrite failed, and the
# original file is untouched.
env_set_apply() {
  _f="$1"
  [ -f "$_f" ] || return 4
  _t="$_f.env-set.$$"
  # The temp file holds the secrets for a moment: owner-only from the instant it exists.
  umask 077
  if ! awk -v out="$_t" -v stamp="$(date -u +%Y-%m-%dT%H:%M:%SZ)" '
    NR == FNR {
      op = substr($0, 1, 2); rest = substr($0, 3)
      if (op == "S ") {
        i = index(rest, "=")
        if (i < 2) next
        n = substr(rest, 1, i - 1)
        line[n] = rest; drop[n] = 1; order[++k] = n
      } else if (op == "U ") {
        drop[rest] = 1; uns[rest] = 1; uorder[++u] = rest
      }
      next
    }
    {
      name = $0
      sub(/^export[ \t]+/, "", name)
      if (match(name, /^[A-Za-z_][A-Za-z0-9_]*=/)) {
        name = substr(name, 1, RLENGTH - 1)
        if (name in drop) {
          if ((name in line) && !(name in done)) { print line[name] > out; done[name] = 1; rep[name] = 1 }
          if (name in uns) gone[name] = 1
          next
        }
      }
      print $0 > out
    }
    END {
      hdr = 0
      for (j = 1; j <= k; j++) {
        n = order[j]
        if (n in done) continue
        if (!hdr) { printf "# Set by scripts/env.sh env:set %s (provider test keys).\n", stamp > out; hdr = 1 }
        print line[n] > out
        print "set:" n
      }
      for (j = 1; j <= k; j++) if (order[j] in rep) print "replaced:" order[j]
      for (j = 1; j <= u; j++) {
        verb = (uorder[j] in gone) ? "unset:" : "absent:"
        print verb uorder[j]
      }
      close(out)
    }
  ' - "$_f"; then
    rm -f "$_t"
    return 5
  fi
  if ! { chmod 600 "$_t" && mv -f "$_t" "$_f"; }; then
    rm -f "$_t"
    return 5
  fi
}

# `pnpm env:set` itself. Runs twice when a profile is given: once to resolve it (re-exec under
# scripts/creds.py), then again inside that child to check and send.
cmd_set() { # <the original env:set arguments, for the re-exec>
  local slug_ pair t s reason
  slug_="$(slug)"

  # Stage 1 — resolve the profile by re-executing under the broker.
  if [ -n "$ENV_SET_PROFILE" ] && [ "${ALETHIA_ENV_SET_RESOLVED:-}" != "$ENV_SET_PROFILE" ]; then
    command -v python3 >/dev/null 2>&1 || die "python3 is required (scripts/creds.py)."
    local vars rc=0
    vars="$(env_set_profile_vars "$ENV_SET_PROFILE")" || rc=$?
    [ "$rc" = 0 ] || die "no creds profile '$ENV_SET_PROFILE' — pnpm creds --list"
    if [ -z "$ENV_SET_KEYS" ]; then
      [ -n "$vars" ] || usage_error "profile '$ENV_SET_PROFILE' does not list its vars — name them with --keys"
      local v
      for v in $vars; do
        env_set_name_allowed "$v" ||
          env_set_refuse "profile '$ENV_SET_PROFILE' holds $v, which is not on the allowlist — pick keys with --keys"
      done
    fi
    # --no-refresh was taken off the list by the dispatcher; it reaches the child through the
    # exported ALETHIA_SANDBOX_NO_IP_REFRESH instead.
    exec python3 "$ROOT/scripts/creds.py" "$ENV_SET_PROFILE" -- \
      env ALETHIA_ENV_SET_RESOLVED="$ENV_SET_PROFILE" bash "$ROOT/scripts/env.sh" set "$@"
  fi

  # Stage 2 — inside the broker (or no profile at all). The profile's values are in this
  # process's environment; nothing has been sent anywhere yet.
  if [ -n "$ENV_SET_PROFILE" ] && [ -z "$ENV_SET_KEYS" ]; then
    local v
    for v in $(env_set_profile_vars "$ENV_SET_PROFILE"); do
      env_set_name_allowed "$v" ||
        env_set_refuse "profile '$ENV_SET_PROFILE' holds $v, which is not on the allowlist — pick keys with --keys"
      ENV_SET_KEYS="$ENV_SET_KEYS $v=$v"
    done
  fi
  for pair in $ENV_SET_KEYS; do
    t="${pair%%=*}"
    s="${pair#*=}"
    [ -n "${!s:-}" ] || env_set_refuse "profile '$ENV_SET_PROFILE' gave no value for $s."
    reason="$(env_set_value_check "$t" "${!s}")" || env_set_refuse "$reason"
  done

  local set_names="" unset_names
  for pair in $ENV_SET_KEYS; do set_names="$set_names ${pair%%=*}"; done
  for pair in ${ENV_SET_SETS[@]+"${ENV_SET_SETS[@]}"}; do set_names="$set_names ${pair%%=*}"; done
  unset_names="$ENV_SET_UNSETS"

  if [ "$ENV_SET_DRY" = 1 ]; then
    echo "env:set --dry-run for '$slug_' — every value passed the test-key checks; nothing was sent."
    [ -z "$set_names" ] || echo "  would set:  $set_names"
    [ -z "$unset_names" ] || echo "  would unset:$unset_names"
    return 0
  fi

  ensure_ssh_allowlist

  # Ownership is checked ON THE BOX, in the same ssh as the write, so nothing can change hands
  # between the check and the rewrite. The registry read gets /dev/null as stdin: the payload on
  # stdin belongs to env_set_apply alone.
  local me out rc=0
  me="$(env_owner)"
  # shellcheck disable=SC2029  # remote expansion is intended; the command names keys only
  out="$(env_set_payload | ssh_box "$(declare -f env_set_apply)
_o=\"\$($REMOTE/bin/env-registry.sh list </dev/null | jq -r --arg s '$slug_' '.[\$s].owner // \"\"')\" || exit 7
[ -n \"\$_o\" ] || { echo 'no-env'; exit 6; }
[ \"\$_o\" = '$me' ] || { echo \"owner:\$_o\"; exit 6; }
env_set_apply '$REMOTE/envs/$slug_/.env'")" || rc=$?

  case "$rc" in
  0) ;;
  6)
    case "$out" in
    no-env) env_set_refuse "this branch has no env ('$slug_') — pnpm env:up first." ;;
    *) env_set_refuse "env '$slug_' is held by ${out#owner:}, not by this instance ($me). env:set writes only your own env." ;;
    esac
    ;;
  4) die "env '$slug_' has no .env on the box — pnpm env:up mints one." ;;
  5) die "could not rewrite the .env for '$slug_' on the box; it is unchanged." ;;
  *) die "env:set failed on the box (status $rc)." ;;
  esac

  local line
  while IFS= read -r line; do
    case "$line" in
    set:* | replaced:* | unset:* | absent:*) echo "  ${line%%:*}: ${line#*:}" ;;
    esac
  done <<<"$out"
  echo "✓ env:set updated '$slug_' (names above; values never printed)"

  if [ "$ENV_SET_RESTART" = 1 ]; then
    echo "→ restarting the console so it reads the new .env"
    restart_env_console "$slug_"
  else
    echo "  The console reads .env only when it starts: pnpm env:up (or re-run env:set without --no-restart)."
  fi
}
