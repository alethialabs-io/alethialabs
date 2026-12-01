#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# `pnpm env:*` — run this branch's environment on the sandbox box instead of on your
# Mac. The Mac keeps the editor, git and the cheap checks; everything that RUNS the
# product lives on the box (see .claude/skills/dev/SKILL.md and CLAUDE.md).
#
#   env:up      ensure this branch has an environment, and that it is running
#               a NEW env comes up seeded with demo data   [--empty | --seed | --fresh]
#               pinned ALETHIA_EDITION=enterprise, as prod is; [--community] pins a NEW or
#               UNPINNED env to the community build instead (a present pin is never rewritten)
#   env:push    rsync the working tree (the fast inner loop)   [--watch]
#   env:down    release this branch's environment
#   env:status  the box, every environment, capacity, cost
#   env:logs    tail this env's console  (sign-in codes are printed here)
#   env:open    open this env in a browser
#   env:ssh     shell on the box
#   env:check   tsc + lint + vitest ON THE BOX (worktrees are de-hydrated)
#   env:test    Playwright browser tests ON THE BOX; report + traces rsync'd back
#   env:runner  a provisioning runner pointed at this env
#   env:reap    snapshot + DELETE the box (stops the meter)
#               [--now] [--include-mine] [--dry-run = decide and print, destroy nothing]
#   env:timer   reap the box automatically once idle   [off|status]
#   env:box     create or restore the box   [--fresh = ignore snapshots]
#   env:allow-ip  put this machine's public IP on the box's SSH allowlist (firewall only)
#   env:set     put provider TEST keys into THIS branch's env (your own env only; test keys only)
#               --profile <creds profile> [--keys NAME[=PROFILE_VAR],…]  secrets, via stdin
#               [--set NAME=VALUE]… (non-secret)  [--unset NAME]…  [--dry-run]  [--no-restart]
#               see scripts/lib/env-set.sh for what it refuses
#
# Every command also takes:
#   -h, --help    print this and exit 0. Nothing remote runs: no IP lookup, no tofu, no ssh.
#   --no-refresh  never refresh the SSH allowlist (no tfvars rewrite, no firewall apply). On an
#                 IP the box does not admit, env:box refuses before any plan or apply, and every
#                 other command fails at SSH; `pnpm env:allow-ip` is the refresh on its own.
#
# What runs, in order: the arguments are parsed (a bad one stops here, with nothing remote run);
# then — for a command that SSHes to the box (up push down status verify logs open ssh check test
# runner, and set once its values have passed their checks; never set --dry-run) and only if the
# box is up — this machine's public IP is looked up and, if the box's
# firewall does not admit it, a plan targeted at hcloud_firewall.sandbox is applied — after
# rewriting the /32 in infra/sandbox/terraform.tfvars (backup kept) only if tfvars does not already
# admit the IP. It says which, first.
set -euo pipefail

# ── $ROOT was doing three jobs at once, and only the first was right ──────────────
#
#   1. "this branch's working tree"      — correct: cd, slug(), push_tree's source
#   2. "where the box's IaC state lives" — WRONG: state is gitignored, so it exists ONLY
#                                          in the main checkout
#   3. "the box-global control scripts"  — WRONG: they belong to the shared box, not to
#                                          whichever branch last ran env:up
#
# Conflating 1 and 2 made every worktree report `box: down (reaped or never created)`
# while the box was up — `tofu output` does not error without state, it prints a warning
# and nothing, which box_ip's shape-check correctly swallows. That silence gated env:up,
# push, down, logs, ssh, check and runner: a session could not even RELEASE its own env.
#
# So they get separate names. MAIN_CHECKOUT is the same git-common-dir resolution
# .claude/hooks/session-runtime.sh uses.
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

MAIN_CHECKOUT="$ROOT"
_git_common="$(git -C "$ROOT" rev-parse --git-common-dir 2>/dev/null || true)"
case "$_git_common" in
*/.git)
  # In a linked worktree the common dir is the MAIN checkout's .git; its parent is the
  # main checkout, which is the only tree holding terraform.tfstate / terraform.tfvars.
  MAIN_CHECKOUT="$(cd "$(dirname "$_git_common")" 2>/dev/null && pwd || echo "$ROOT")"
  ;;
esac

# The env registry's identity and the reap decision. Sourced from THIS tree (not the main
# checkout): it is a tracked file that ships with the script that uses it.
# shellcheck source=scripts/lib/env-owner.sh
. "$(dirname "${BASH_SOURCE[0]}")/lib/env-owner.sh"

# The trap that stops a remote suite when this shell stops (#4343). Same reasoning for living in
# its own file: it is the part with the moving pieces — three traps, an exit-code contract and a
# remote matcher — and welding it into a command that needs a box would put it out of reach of a
# test. scripts/lib/env-suite-reap-test.sh drives these functions with a stubbed ssh_box.
# shellcheck source=scripts/lib/env-suite-reap.sh
. "$(dirname "${BASH_SOURCE[0]}")/lib/env-suite-reap.sh"

# `env:set` — provider test keys into one env's box-side .env, values over ssh stdin only. Its own
# file so scripts/lib/env-set-test.sh can hold its refusals and its transport to account.
# shellcheck source=scripts/lib/env-set.sh
. "$(dirname "${BASH_SOURCE[0]}")/lib/env-set.sh"

TF_DIR="$MAIN_CHECKOUT/infra/sandbox"
SERVER_NAME="alethia-sandbox"
# The hcloud CLI's "active context" is ONE global value in ~/.config/hcloud/cli.toml,
# shared by every instance on this machine — and other sessions change it. It drifted to
# `tovr-sandbox` and then to `alethia-infra-tests` during a single task here, which made
# `hc server describe` fail and the live box read as DOWN.
#
# A wrong status is the mild failure. The severe one is env:reap: `server create-image`
# followed by `tofu destroy`, aimed at whatever project someone else last selected. So
# every call is pinned, and the active context is never consulted or mutated.
HCLOUD_CONTEXT_NAME="${ALETHIA_HCLOUD_CONTEXT:-alethia-sandbox}"
hc() { hcloud --context "$HCLOUD_CONTEXT_NAME" "$@"; }
SNAPSHOT_LABEL="role=sandbox"
REMOTE=/opt/alethia
# Idle minutes before env:reap will snapshot-and-delete. The restore path costs 1-2
# minutes and a box reaped out from under a long test run is far more expensive than a
# few idle euros, so this stays well clear of any real run (the longest measured browser
# run is 36 SECONDS).
#
# Was 180, sized for several people whose runs must not vanish mid-flight. With one user
# that is three idle hours after every session, and idle hours are the entire cost
# problem: Hetzner bills a server for as long as it EXISTS, so the difference between a
# box reaped promptly and one left up is the difference between EUR 0.72/mo and EUR 69.49.
REAP_AFTER_MIN="${ALETHIA_REAP_AFTER_MIN:-90}"

# The launchd timer that makes the reap automatic. env:reap was complete and proven for
# days while nothing ever CALLED it, and a cost control you have to remember is not a
# cost control — the box ran 24/7 on that gap.
LAUNCH_LABEL="io.alethialabs.sandbox-reap"
LAUNCH_PLIST="$HOME/Library/LaunchAgents/$LAUNCH_LABEL.plist"
REAP_TIMER_LOG="${ALETHIA_REAP_LOG:-/tmp/alethia-reap.log}"
REAP_EVERY_SEC="${ALETHIA_REAP_EVERY_SEC:-1800}"

die() {
  echo "✗ $*" >&2
  exit 1
}

need() { command -v "$1" >/dev/null 2>&1 || die "$1 is required but not installed."; }

# usage prints the header block at the top of this file: from line 5 to the line before
# `set -euo pipefail`. Bounded by that line rather than by a second line number, which went stale
# every time the header grew (it once printed `set -euo pipefail` as if it were usage).
usage() { sed -n '5,/^set -euo pipefail$/p' "${BASH_SOURCE[0]}" | sed -e '$d' -e 's/^# \{0,1\}//'; }

# usage_error refuses a bad argument with exit 2. Every caller runs during the argument parse,
# which happens before anything remote (#5504), so a typo never costs an IP lookup or an apply.
usage_error() {
  echo "✗ $*" >&2
  echo "  pnpm env:<command> --help   for usage" >&2
  exit 2
}

# ── Identity ──────────────────────────────────────────────────────────────────────
# The slug is the branch name with the feat/ prefix stripped and anything that is not
# a DNS label flattened — it becomes a hostname, a database name and a tmux session.
#
# ALETHIA_ENV_SLUG overrides the branch, for ONE reason: Cloudflare Universal SSL covers
# `alethialabs.io` and `*.alethialabs.io` — one label deep. A branch env is
# `<slug>.dev.alethialabs.io`, which is TWO labels and therefore has no publicly valid
# certificate. Anything that needs a cloud to fetch this console over VERIFIED TLS only
# works on the primary `dev.alethialabs.io`: the workload-identity issuer above all (AWS
# builds its IAM OIDC provider from the discovery doc, GCP STS and Entra re-fetch the
# JWKS on every exchange), plus OAuth redirects and the Stripe webhook, none of which can
# be wildcarded. Slug "dev" claims that hostname — and without this override only a
# checkout literally on branch `dev` could take it, i.e. the main checkout, the one
# CLAUDE.md §1 forbids working in. Set ALETHIA_ENV_SLUG=dev to claim it from a worktree.
slug() {
  local b
  b="${ALETHIA_ENV_SLUG:-$(git rev-parse --abbrev-ref HEAD 2>/dev/null || echo dev)}"
  b="${b#feat/}"
  b="${b#fix/}"
  b="$(printf '%s' "$b" | tr '[:upper:]/_' '[:lower:]--' | tr -cd 'a-z0-9-' | cut -c1-40)"
  b="${b%-}"
  printf '%s' "${b:-dev}"
}

# WHO holds an environment — `env_owner`, from scripts/lib/env-owner.sh, sourced above.
#
# It used to be `printf '%s@%s' "$(id -un)" "$(hostname -s)"` right here, and that string is
# IDENTICAL for every agent, worktree and shell on one machine. The reap guard below tests
# `.value.owner != $me`, so it could never fire between two local instances — which is how a
# finished lane deleted the box out from under another lane's live environment (#3841). The
# identity is now the worktree lease's, so the two isolation primitives on this box agree
# about what "who" means.

# The env's public hostname. ONE label deep, always.
#
# Branch envs used to be <slug>.dev.<domain>, which resolved fine and then failed TLS on
# every request: Cloudflare's Universal SSL covers the apex and ONE level of subdomain, so
# a two-level name is outside the certificate and the handshake is refused. Only `dev`
# itself worked. An Advanced Certificate would fix it for about the price of the box.
#
# So a hostname belongs to the SLOT, not the branch: the registry hands out a fixed console
# port per slot, and slot N is envN-<sub>.<domain>. `dev` keeps the bare name because OAuth
# redirect URIs and the Stripe webhook are registered against exactly that.
env_fqdn() { # <slug> <consolePort>
  local slug_="$1" port="$2" domain slot
  domain="$(env_domain)"
  [ "$slug_" = "dev" ] && {
    printf '%s' "$domain"
    return 0
  }
  # 3100 -> 1, 3200 -> 2, ... — the same pool env-registry.sh allocates from.
  slot=$(((port - 3000) / 100))
  printf 'env%s-%s' "$slot" "$domain"
}

# base64 of a RAW 64-byte ed25519 private key (seed||public). Go's ed25519.PrivateKey —
# and therefore verify.SigningKeyFromEnv — wants those 64 bytes, not a PEM, and openssl
# cannot emit them directly. For ed25519 both DER encodings are fixed-length, so the seed
# is the last 32 bytes of the PKCS8 DER and the public key the last 32 of the SPKI DER.
ed25519_raw_b64() {
  local der
  der="$(mktemp)"
  openssl genpkey -algorithm ED25519 -outform DER -out "$der" 2>/dev/null
  { tail -c 32 "$der"; openssl pkey -inform DER -in "$der" -pubout -outform DER 2>/dev/null | tail -c 32; } \
    | openssl base64 -A
  rm -f "$der"
}

# ── The box ───────────────────────────────────────────────────────────────────────
box_ip() {
  # Filter to a real IPv4 rather than trusting non-emptiness: with no state, `tofu
  # output -raw` prints "Warning: No outputs found" to STDOUT, which would sail past
  # a `[ -n "$ip" ]` test and make require_box believe the box is up — then every
  # rsync/ssh fails with a confusing hostname error instead of "run pnpm env:box".
  tofu -chdir="$TF_DIR" output -raw server_ipv4 2>/dev/null |
    grep -Eo '^[0-9]{1,3}(\.[0-9]{1,3}){3}$' || true
}

box_exists() {
  [ -n "$(box_ip)" ] && hc server describe "$SERVER_NAME" >/dev/null 2>&1
}

require_box() {
  local ip

  # "I cannot read the state" and "the box is gone" used to produce the SAME message, and
  # the remedy it named (`pnpm env:box`) is catastrophic for the first case: applying
  # against empty state creates a SECOND server plus duplicate tunnel and DNS records,
  # breaking dev.alethialabs.io. Distinguish them, loudly.
  if [ ! -s "$TF_DIR/terraform.tfstate" ]; then
    cat >&2 <<MSG
✗ Cannot read the sandbox box's OpenTofu state.

  Looked in: $TF_DIR

  The state and terraform.tfvars are gitignored, so they exist ONLY in the main checkout
  — never in a worktree. This is NOT "the box is down", and running \`pnpm env:box\` here
  would apply against empty state and build a SECOND box, breaking dev.alethialabs.io.

  If you are in a worktree and see this, the resolution of MAIN_CHECKOUT above is wrong;
  that is a bug in this script, not something to work around.
MSG
    exit 1
  fi

  ip="$(box_ip)"
  if [ -z "$ip" ] || ! hc server describe "$SERVER_NAME" >/dev/null 2>&1; then
    cat >&2 <<MSG
✗ The sandbox box is not up.

  It was either never created, or env:reap snapshotted and deleted it (which is the
  normal idle state — a stopped Hetzner server still bills, a deleted one does not).
MSG
    # Agents and humans get the same answer: restoring THIS box is agent-runnable by the
    # maintainer's ruling on #4483 (2026-09-18), and so is reaping it again afterwards.
    cat >&2 <<'MSG'

  Bring it back with:   pnpm env:box        (from the main checkout — it writes the state)
  Reap it when done:    pnpm env:reap --now (or pnpm env:timer — the box bills while it exists)
MSG
    exit 1
  fi
  printf '%s' "$ip"
}

# Hetzner RECYCLES IP addresses. The first real apply landed on 178.104.237.182 — the
# address a previously-deleted box had held — so known_hosts still carried the old key and
# every ssh/rsync failed with "Host key verification failed". `accept-new` does NOT cover
# this: it accepts keys for UNKNOWN hosts, never a CHANGED one.
#
# That is fatal for a box designed to be reaped and recreated: each restore can land on a
# recycled address, and the whole env:* surface is SSH. So drop the stale entry when the
# box's key changes. This is not weakening host verification in any meaningful sense — the
# box is ours, we just created it, and its identity is the Hetzner API's answer, not a key
# we have ever pinned.
forget_stale_host_key() { # <ip>
  local ip="$1"
  ssh-keygen -R "$ip" >/dev/null 2>&1 || true
}

ssh_box() {
  local ip rc
  # `|| return $?` rather than leaning on `set -e`, because errexit is not always on when this
  # runs. require_box's own `exit 1` — with the "the box is not up" message that names the remedy
  # — only ends the `$( )` subshell, so a caller that handles failure (`ssh_box … || rc=$?`, an
  # `if`, a `&&` chain) suppressed errexit for the assignment too and carried on with an EMPTY ip:
  # `ssh root@` fails 255, gets treated as a stale host key and retried, and the operator is told
  # about a host key instead of a down box.
  #
  # NOT introduced by #4343 — `|| restore_rc=$?`, `|| mode_rc=$?`, `|| up_rc=$?` and two `|| true`s
  # were already doing it. #4343's suite call is simply the first on a path long enough for the box
  # to go away underneath it. Fixed here, for every caller, rather than at the new one.
  #
  # RETURN, NOT EXIT, and the difference is a regression this shipped once. `exit` inside a
  # function ends the SHELL, so `|| true` cannot catch it — it never returns to be caught. Inside a
  # command substitution the exit is confined to the subshell, which sounds safe and is the wrong
  # half of the story: the ASSIGNMENT then carries status 1, and under `set -e` that aborts the
  # caller. read_registry is `ssh_box … 2>/dev/null || true` and documents itself as failing CLOSED
  # — "an empty answer means assume someone is there" — and `reg="$(read_registry)"` in
  # cmd_reap_dry_run turned that into a mute abort with require_box's message swallowed by the
  # 2>/dev/null. env_scopes did the same to `env:status`, one line after it printed "box: up".
  # `return` gives the property without ending anyone's shell.
  ip="$(require_box)" || return $?
  # shellcheck disable=SC2029  # remote expansion is intended
  ssh -o StrictHostKeyChecking=accept-new -o ConnectTimeout=10 "root@$ip" "$@" && return 0
  rc=$?
  # NOT `if ! ssh …; then rc=$?`: inside that branch $? is the status of the NEGATION,
  # which is always 0, so the retry below would never fire. Verified in a shell before
  # relying on it.
  #
  # 255 is ssh's own transport failure — what a changed host key produces.
  [ "$rc" = 255 ] || return "$rc"
  forget_stale_host_key "$ip"
  ssh -o StrictHostKeyChecking=accept-new -o ConnectTimeout=10 "root@$ip" "$@"
}

# ── The SSH allowlist follows the caller (#5025) ──────────────────────────────────
#
# The box admits SSH from `ssh_allowed_cidrs` in the gitignored terraform.tfvars and from nowhere
# else (infra/sandbox/network.tf), and every env:* command that touches the box is SSH — including
# env:reap, whose registry read is the ownership evidence it refuses to reap without. The Mac's
# public IP is dynamic. On 2026-09-23 it moved, and a restored box billed for ~10h because
# env:up, env:reap and the idle timer all failed on the same closed port.
#
# So before a command's first SSH, ensure_ssh_allowlist asks what this machine's public IPv4 is and
# whether the firewall admits it. If not, it rewrites the ONE /32 in tfvars (backup kept beside
# it) and applies a plan TARGETED at hcloud_firewall.sandbox — and only after reading that plan
# back and confirming every change in it is an in-place update of that firewall which ends up
# admitting this IP (firewall_plan_verdict). The saved plan file is what gets applied, so the
# plan that was checked is the plan that runs.
#
# --no-refresh (any command) or ALETHIA_SANDBOX_NO_IP_REFRESH=1 turns the rewrite off for a caller on
# a fixed IP, or for anyone who wants a command other than env:box / env:reap (which ARE applies) to
# run no IaC at all (#5504). env:box still checks the IP in that mode, and refuses to build a box the
# caller could not reach.
TFVARS="$TF_DIR/terraform.tfvars"
FIREWALL_ADDR="hcloud_firewall.sandbox"
FIREWALL_NAME="alethia-sandbox"
# HTTPS, IPv4-only (-4): the box is reached on its IPv4 address, so the IPv4 egress address is the
# one the firewall sees. Two services so one being down is not an outage of every env:* command.
IP_ECHO_URLS="https://api.ipify.org https://ipv4.icanhazip.com"
ALLOWLIST_BACKUP=""
ALLOWLIST_LOCK=""

ipv4_valid() { # <ip> — dotted quad, each octet 0-255
  local a b c d o
  [[ "$1" =~ ^[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}$ ]] || return 1
  IFS=. read -r a b c d <<<"$1"
  for o in "$a" "$b" "$c" "$d"; do [ $((10#$o)) -le 255 ] || return 1; done
}

ipv4_int() { # <ip> → the address as one integer
  local a b c d
  IFS=. read -r a b c d <<<"$1"
  printf '%s' $(((10#$a << 24) + (10#$b << 16) + (10#$c << 8) + 10#$d))
}

# IPv4 only. An IPv6 entry (`::/0`) never covers: the caller's address is detected over -4, and
# the box is reached on its IPv4 address.
cidr_covers() { # <cidr> <ip>
  local net="${1%/*}" bits=32 mask
  case "$1" in */*) bits="${1#*/}" ;; esac
  ipv4_valid "$net" || return 1
  [[ "$bits" =~ ^[0-9]{1,2}$ ]] && [ $((10#$bits)) -le 32 ] || return 1
  bits=$((10#$bits))
  [ "$bits" -eq 0 ] && return 0
  mask=$(((0xFFFFFFFF << (32 - bits)) & 0xFFFFFFFF))
  [ $(($(ipv4_int "$net") & mask)) -eq $(($(ipv4_int "$2") & mask)) ]
}

cidrs_cover() { # <ip> — reads one CIDR per line on stdin; 0 if any covers
  local c
  while IFS= read -r c; do
    [ -n "$c" ] && cidr_covers "$c" "$1" && return 0
  done
  return 1
}

# This machine's public IPv4, or failure. Never a guess: a wrong answer would be written into the
# firewall.
caller_ip() {
  local u out
  for u in $IP_ECHO_URLS; do
    out="$(curl -4 -fsS --max-time 5 "$u" 2>/dev/null | tr -d '[:space:]')" || continue
    ipv4_valid "$out" && {
      printf '%s' "$out"
      return 0
    }
  done
  return 1
}

# The CIDRs terraform.tfvars assigns, one per line.
#   0  parsed        2  no assignment (the variable's default, 0.0.0.0/0, applies)
#   1  present but not the one-line `ssh_allowed_cidrs = ["…", …]` shape — refuse, never guess
tfvars_cidrs() {
  local lines re='^[[:space:]]*ssh_allowed_cidrs[[:space:]]*=[[:space:]]*\[([^]]*)\][[:space:]]*(#.*)?$'
  lines="$(grep -E '^[[:space:]]*ssh_allowed_cidrs[[:space:]]*=' "$TFVARS" 2>/dev/null || true)"
  [ -n "$lines" ] || return 2
  [ "$(printf '%s\n' "$lines" | grep -c .)" = 1 ] || return 1
  [[ "$lines" =~ $re ]] || return 1
  printf '%s' "${BASH_REMATCH[1]}" | grep -Eo '"[^"]*"' | tr -d '"' || true
}

# The LIVE SSH rule's sources (inbound, port 22) — what the firewall actually admits, which is the
# thing SSH meets. Another inbound rule (say, 443 from anywhere) must not read as "SSH admitted".
# tfvars alone can say "allowed" about a firewall nobody applied (a rewrite whose apply failed).
live_firewall_cidrs() {
  local js
  js="$(hc firewall describe "$FIREWALL_NAME" -o json 2>/dev/null)" || return 1
  # -r, not -e: a rule set with no inbound sources is a valid answer ("admits nobody"), and -e
  # would turn its empty output into a failure, i.e. into "cannot read the live rule".
  printf '%s' "$js" | jq -r '[.rules[]? | select(.direction == "in" and .port == "22") | .source_ips[]?] | .[]' 2>/dev/null
}

# ok        tfvars and the live firewall both admit <ip>
# tfvars    tfvars does not admit it — the rewrite is needed
# live      tfvars does, the live firewall does not — only the apply is needed
# unparsed  tfvars cannot be read safely
#
# When the live rule cannot be read (hcloud down, no context), the tfvars answer stands: this only
# decides whether to REFRESH, and the SSH that follows is the real test of reachability.
allowlist_state() { # <ip>
  local ip="$1" cidrs live rc=0
  cidrs="$(tfvars_cidrs)" || rc=$?
  case "$rc" in
  0) printf '%s\n' "$cidrs" | cidrs_cover "$ip" || {
    echo tfvars
    return 0
  } ;;
  2) ;;
  *)
    echo unparsed
    return 0
    ;;
  esac
  live="$(live_firewall_cidrs)" || {
    echo ok
    return 0
  }
  printf '%s\n' "$live" | cidrs_cover "$ip" || {
    echo live
    return 0
  }
  echo ok
}

# THE CHECK THAT MAKES THE APPLY SAFE. Reads `tofu show -json` of the saved, targeted plan and
# prints ONE verdict:
#   apply            every change is an in-place update of hcloud_firewall.sandbox, and after it
#                    the firewall's SSH rule (inbound, port 22) admits <ip>
#   noop             nothing changes and the firewall already admits <ip>
#   refuse:<reason>  anything else — including JSON that does not parse
#
# "Every change" means every resource_changes entry whose actions are not exactly ["no-op"], plus
# any no-op that imports or moves (`.change.importing`, `.previous_address`) — those write state
# too. A replacement (["delete","create"]), a create against empty state, a deposed object, a data
# read and any other address are all refusals. The firewall must appear exactly once, so a plan that
# does not mention it cannot pass on an empty change set. And the update itself may change ONLY the
# rules' source_ips: everything else in before and after — the name, the labels, each rule's
# direction, protocol and port — must be identical, so "firewall-only" cannot become "opens a port".
firewall_plan_verdict() { # <plan-json> <ip>
  local v after
  v="$(printf '%s' "$1" | jq -r --arg fw "$FIREWALL_ADDR" '
    def rules_sans_sources: [ .rule[]? | del(.source_ips) ] | sort;
    [ .resource_changes[]?
      | select((.change.actions // []) != ["no-op"]
          or .change.importing != null
          or ((.previous_address // .address) != .address)) ] as $ch
    | [ .resource_changes[]? | select(.address == $fw) ] as $fws
    | $fws[0].change as $c
    | if ($fws | length) != 1 then
        "refuse:the plan does not contain \($fw) exactly once"
      elif ([ $ch[] | select(.address != $fw) ] | length) > 0 then
        "refuse:the plan would also change " + ([ $ch[] | select(.address != $fw) | .address ] | unique | join(", "))
      elif ([ $ch[] | select(.change.actions != ["update"]
                             or .change.importing != null
                             or ((.previous_address // .address) != .address)) ] | length) > 0 then
        "refuse:\($fw) would be " + ($c.actions | join("+")) + " (or moved/imported), not updated in place"
      elif ($ch | length) > 0
           and ((($c.before // {}) | del(.rule)) != (($c.after // {}) | del(.rule))
                or (($c.before // {}) | rules_sans_sources) != (($c.after // {}) | rules_sans_sources)) then
        "refuse:the plan changes more of \($fw) than the source_ips of its rules"
      elif ($ch | length) == 0 then "noop"
      else "apply" end' 2>/dev/null || true)"
  case "$v" in
  apply | noop) ;;
  refuse:*)
    printf '%s' "$v"
    return 0
    ;;
  *)
    printf 'refuse:the plan JSON did not parse'
    return 0
    ;;
  esac
  # Coverage, not string equality: a tfvars entry wider than a /32 legitimately admits the IP. Only
  # the SSH rule (inbound, port 22) counts.
  after="$(printf '%s' "$1" | jq -r --arg fw "$FIREWALL_ADDR" \
    '.resource_changes[]? | select(.address == $fw) | .change.after.rule[]? | select(.direction == "in" and .port == "22") | .source_ips[]?' 2>/dev/null || true)"
  if ! printf '%s\n' "$after" | cidrs_cover "$2"; then
    printf 'refuse:after the plan %s would still not admit %s' "$FIREWALL_ADDR" "$2"
    return 0
  fi
  printf '%s' "$v"
}

# Serialises refreshes between instances on this machine (a worktree's env:up and the timer's reap
# can race). It is a mkdir lock with dead-holder stealing, and the steal is not atomic: two waiters
# that both see a dead holder can both proceed. The backstop is OpenTofu itself — its state lock,
# and a saved plan that refuses to apply once the state it was planned against has moved.
allowlist_lock() {
  local d="$TF_DIR/.terraform/alethia-ip-refresh.lock" i=0 holder
  mkdir -p "$TF_DIR/.terraform"
  until mkdir "$d" 2>/dev/null; do
    holder="$(cat "$d/pid" 2>/dev/null || true)"
    if [ -n "$holder" ] && ! kill -0 "$holder" 2>/dev/null; then
      rm -rf "$d"
      continue
    fi
    i=$((i + 1))
    [ "$i" -le 120 ] || die "another env.sh has held $d for 2 minutes — not refreshing the SSH allowlist."
    sleep 1
  done
  echo $$ >"$d/pid"
  ALLOWLIST_LOCK="$d"
}

allowlist_unlock() {
  [ -n "$ALLOWLIST_LOCK" ] && rm -rf "$ALLOWLIST_LOCK"
  ALLOWLIST_LOCK=""
}

# Undo the rewrite, release the lock, fail. A rewritten tfvars left behind a failed apply would
# make the NEXT run read "tfvars admits me" and skip the rewrite (the live check still catches it,
# but the file should say what the firewall says).
allowlist_fail() {
  if [ -n "$ALLOWLIST_BACKUP" ] && [ -f "$ALLOWLIST_BACKUP" ]; then
    cat "$ALLOWLIST_BACKUP" >"$TFVARS"
    echo "  restored $TFVARS from $ALLOWLIST_BACKUP" >&2
  fi
  ALLOWLIST_BACKUP=""
  allowlist_unlock
  die "$@"
}

# Replace the ONE IPv4 /32 in ssh_allowed_cidrs with <ip>/32, keeping every other entry. Zero or
# several /32s is refused: which one is "this machine's" is not something to guess.
rewrite_tfvars_cidr() { # <ip>
  local ip="$1" cidrs rc=0 old n tmp
  cidrs="$(tfvars_cidrs)" || rc=$?
  [ "$rc" = 0 ] || allowlist_fail "cannot rewrite ssh_allowed_cidrs in $TFVARS (expected one line: ssh_allowed_cidrs = [\"a.b.c.d/32\"]). Edit it by hand to include \"$ip/32\"."
  n="$(printf '%s\n' "$cidrs" | grep -cE '^[0-9]{1,3}(\.[0-9]{1,3}){3}/32$' || true)"
  [ "$n" = 1 ] || allowlist_fail "ssh_allowed_cidrs in $TFVARS holds $n IPv4 /32 entries — cannot tell which is this machine's. Edit it by hand to include \"$ip/32\"."
  old="$(printf '%s\n' "$cidrs" | grep -E '^[0-9]{1,3}(\.[0-9]{1,3}){3}/32$')"

  # *.tfvars is gitignored in infra/sandbox; a `terraform.tfvars.<ts>` name would NOT be, and the
  # file holds the Hetzner and Cloudflare tokens. Not *.auto.tfvars either, which tofu would load.
  ALLOWLIST_BACKUP="$TF_DIR/terraform.$(date -u +%Y%m%dT%H%M%SZ).backup.tfvars"
  cp -p "$TFVARS" "$ALLOWLIST_BACKUP"
  tmp="$(mktemp)"
  sed -E "/^[[:space:]]*ssh_allowed_cidrs[[:space:]]*=/ s#\"${old//./\\.}\"#\"$ip/32\"#" "$TFVARS" >"$tmp"
  cat "$tmp" >"$TFVARS" # not mv: keep the file's mode (it holds tokens)
  rm -f "$tmp"
  tfvars_cidrs | cidrs_cover "$ip" ||
    allowlist_fail "rewrote $TFVARS but it still does not admit $ip — refusing to continue."
  echo "  tfvars: ssh_allowed_cidrs $old → $ip/32   (backup: $ALLOWLIST_BACKUP)" >&2
}

# The mutating half. Runs under a lock, re-reads the state under it (another instance may have just
# done this), and applies only a plan firewall_plan_verdict accepted.
refresh_ssh_allowlist() { # <ip>
  local ip="$1" state plan js verdict log
  [ -s "$TF_DIR/terraform.tfstate" ] ||
    die "cannot refresh the SSH allowlist: no OpenTofu state in $TF_DIR."
  need tofu
  need jq
  allowlist_lock
  ALLOWLIST_BACKUP=""
  state="$(allowlist_state "$ip")"
  case "$state" in
  ok)
    allowlist_unlock
    return 0
    ;;
  unparsed) allowlist_fail "cannot read ssh_allowed_cidrs in $TFVARS safely. Edit it by hand to include \"$ip/32\"." ;;
  tfvars) rewrite_tfvars_cidr "$ip" ;;
  live) echo "  tfvars already admits $ip; the live firewall does not — applying it." >&2 ;;
  esac

  plan="$(mktemp)"
  log="$(mktemp)"
  if ! tofu -chdir="$TF_DIR" plan -input=false -lock-timeout=60s -target="$FIREWALL_ADDR" -out="$plan" >"$log" 2>&1; then
    tail -20 "$log" >&2
    rm -f "$plan" "$log"
    allowlist_fail "the targeted plan for $FIREWALL_ADDR failed — nothing applied."
  fi
  js="$(tofu -chdir="$TF_DIR" show -json "$plan" 2>/dev/null || true)"
  verdict="$(firewall_plan_verdict "$js" "$ip")"
  case "$verdict" in
  apply)
    if ! tofu -chdir="$TF_DIR" apply -input=false -lock-timeout=60s "$plan" >"$log" 2>&1; then
      tail -20 "$log" >&2
      rm -f "$plan" "$log"
      allowlist_fail "applying the firewall-only plan failed."
    fi
    echo "✓ SSH allowlist: $FIREWALL_ADDR now admits $ip/32 (targeted apply, firewall only)." >&2
    ;;
  # OpenTofu refreshed the firewall and found nothing to change, so it already admits the IP — which
  # contradicts the hcloud read that sent us here. Say so rather than claim a fix.
  noop) echo "⚠ SSH allowlist: the targeted plan finds $FIREWALL_ADDR already admitting $ip, but hcloud's read of it did not — nothing applied." >&2 ;;
  *)
    rm -f "$plan" "$log"
    allowlist_fail "Refusing to apply the SSH-allowlist refresh: ${verdict#refuse:}.
  Only an in-place update of $FIREWALL_ADDR is ever applied by this path. Run
  \`tofu -chdir=$TF_DIR plan -target=$FIREWALL_ADDR\` to see what else it wanted."
    ;;
  esac
  rm -f "$plan" "$log"
  ALLOWLIST_BACKUP=""
  allowlist_unlock
}

# Before a command's FIRST ssh. Once per process: every later ssh_box of the command runs after it.
ensure_ssh_allowlist() {
  local ip state
  # No state: nothing to refresh, and require_box explains the real problem.
  [ -s "$TF_DIR/terraform.tfstate" ] || return 0
  [ "${ALETHIA_SANDBOX_NO_IP_REFRESH:-}" = 1 ] && return 0
  # A box that is not up is not about to be used, so there is nothing to refresh FOR (#5504): the
  # command's own require_box reports it down. Before this, a check against a reaped box applied
  # the firewall first and only then said "the box is not up". Read-only: tofu output + hcloud.
  box_exists || return 0
  need curl
  need jq
  ip="$(caller_ip)" || die "cannot determine this machine's public IPv4 (tried: $IP_ECHO_URLS).
  The box's firewall admits SSH only from ssh_allowed_cidrs, so this refuses rather than guess.
  On a fixed IP that is already allowlisted:  pnpm env:<cmd> --no-refresh"
  state="$(allowlist_state "$ip")"
  [ "$state" = ok ] && return 0
  echo "→ this machine's public IP ($ip) is not on the box's SSH allowlist — refreshing it:" >&2
  # Say exactly what will be written: tfvars is rewritten only when IT is what fails to admit the IP
  # (state "tfvars"); when tfvars already admits it and only the live firewall lags ("live"), the
  # refresh applies the firewall and leaves tfvars alone (refresh_ssh_allowlist, case 10).
  case "$state" in
  tfvars) echo "  ssh_allowed_cidrs in $TFVARS does not admit it: rewriting that /32 (backup kept), then applying a plan targeted at $FIREWALL_ADDR." >&2 ;;
  live) echo "  $TFVARS already admits it; only the live firewall is updated: a plan targeted at $FIREWALL_ADDR, tfvars untouched." >&2 ;;
  esac
  echo "  (--no-refresh skips this; the command then fails at SSH instead.)" >&2
  refresh_ssh_allowlist "$ip"
}

# What to say when SSH to the box failed. Best-effort and read-only: it names the IP mismatch and
# the command that fixes it, or rules the allowlist out.
ssh_unreachable_hint() {
  local ip state
  ip="$(caller_ip 2>/dev/null)" || {
    echo "  (could not determine this machine's public IP, so cannot say whether the SSH allowlist is the cause)" >&2
    return 0
  }
  state="$(allowlist_state "$ip")"
  if [ "$state" = ok ]; then
    echo "  This machine's IP ($ip) IS on the box's SSH allowlist, so the firewall is not the cause —" >&2
    echo "  the box may still be booting, or sshd is down." >&2
    return 0
  fi
  {
    echo "  ✗ SSH is refused because this machine's public IP ($ip) is not on the box's SSH allowlist"
    case "$state" in
    tfvars) echo "    (ssh_allowed_cidrs in $TFVARS does not include it)." ;;
    live) echo "    ($TFVARS includes it, but the live $FIREWALL_NAME firewall was never updated)." ;;
    *) echo "    (ssh_allowed_cidrs in $TFVARS could not be read safely)." ;;
    esac
    [ "${ALETHIA_SANDBOX_NO_IP_REFRESH:-}" = 1 ] &&
      echo "    --no-refresh (or ALETHIA_SANDBOX_NO_IP_REFRESH=1) is set, so env.sh did not refresh it."
    echo "    Fix:  pnpm env:allow-ip      then re-run this command."
  } >&2
}

# `pnpm env:allow-ip` — the refresh on its own, and the one command the reap error names. An
# explicit request, so ALETHIA_SANDBOX_NO_IP_REFRESH does not apply to it.
cmd_allow_ip() {
  local ip state
  need curl
  need jq
  [ -s "$TF_DIR/terraform.tfstate" ] || die "no OpenTofu state in $TF_DIR — nothing to refresh."
  ip="$(caller_ip)" || die "cannot determine this machine's public IPv4 (tried: $IP_ECHO_URLS)."
  state="$(allowlist_state "$ip")"
  if [ "$state" = ok ]; then
    echo "✓ $ip is already on the box's SSH allowlist."
    return 0
  fi
  refresh_ssh_allowlist "$ip"
}

# env:box, BEFORE it creates anything: never build a box this machine cannot reach. With the
# refresh on, the /32 is rewritten here and the full apply below carries it into the firewall.
# With it off, a caller whose IP tfvars does not admit is refused.
ensure_box_allowlist() {
  local ip rc=0 cidrs
  need curl
  ip="$(caller_ip)" || die "cannot determine this machine's public IPv4 (tried: $IP_ECHO_URLS) —
  refusing to build a box whose SSH allowlist may not admit this machine."
  cidrs="$(tfvars_cidrs)" || rc=$?
  case "$rc" in
  2) return 0 ;; # no assignment: the variable's default admits everything
  0) printf '%s\n' "$cidrs" | cidrs_cover "$ip" && return 0 ;;
  *) die "cannot read ssh_allowed_cidrs in $TFVARS safely — refusing to build a box. Edit it to include \"$ip/32\"." ;;
  esac
  if [ "${ALETHIA_SANDBOX_NO_IP_REFRESH:-}" = 1 ]; then
    die "refusing to build a box this machine cannot reach: its public IP ($ip) is not in
  ssh_allowed_cidrs ($(printf '%s' "$cidrs" | tr '\n' ' ')) in $TFVARS, and
  --no-refresh (ALETHIA_SANDBOX_NO_IP_REFRESH=1) is set. Drop it (env:box then rewrites the /32), or add \"$ip/32\" by hand."
  fi
  ALLOWLIST_BACKUP=""
  rewrite_tfvars_cidr "$ip"
  # Kept even if the apply below fails: the new /32 is the right value, and the next env:* command
  # sees a live firewall that disagrees with tfvars and applies just the firewall.
  ALLOWLIST_BACKUP=""
}

# The domain comes from state, or not at all. Both call sites used to fall back to the
# literal "dev.alethialabs.io", which turned a state-read failure into a confident wrong
# answer — and is why `env:open` appeared to work from a worktree while every other
# command was failing.
env_domain() {
  local d
  d="$(tofu -chdir="$TF_DIR" output -raw env_domain 2>/dev/null |
    grep -Eo '^[A-Za-z0-9.-]+\.[A-Za-z]{2,}$' || true)"
  [ -n "$d" ] || die "cannot read env_domain from $TF_DIR — is the box's state readable?"
  printf '%s' "$d"
}

# ── Capacity preflight ────────────────────────────────────────────────────────────
# Hetzner answers an unavailable type with a bare `resource_unavailable`, which reads
# like a bug in this repo. ARM (cax*) has been out EU-wide for a while — see the long
# comment in infra/sandbox/variables.tf — so name the problem and the alternatives.
preflight_capacity() {
  local want loc avail
  want="$(grep -E '^\s*server_type' "$TF_DIR/terraform.tfvars" 2>/dev/null | sed -E 's/.*"([^"]+)".*/\1/' || true)"
  want="${want:-cpx42}"
  loc="$(grep -E '^\s*location' "$TF_DIR/terraform.tfvars" 2>/dev/null | sed -E 's/.*"([^"]+)".*/\1/' || true)"
  loc="${loc:-nbg1}"

  command -v hcloud >/dev/null 2>&1 || return 0
  local types
  types="$(hc server-type list -o json 2>/dev/null || true)"
  [ -n "$types" ] || return 0
  avail="$(printf '%s' "$types" |
    jq -r --arg w "$want" '.[] | select(.name == $w) | .name' 2>/dev/null || true)"
  [ -n "$avail" ] || return 0

  # Each server type's `locations[].available` is the authoritative per-location availability.
  # It replaced `hcloud datacenter describe`: Hetzner removed GET /v1/datacenters on 2026-10-01
  # (HTTP 410 Gone). An answer that does not list the location at all — an hcloud CLI too old to
  # print `locations`, say — is UNKNOWN and stays quiet, never a false "out of stock".
  local ok
  ok="$(printf '%s' "$types" |
    jq -r --arg w "$want" --arg l "$loc" \
      '[.[] | select(.name == $w) | .locations[]? | select(.name == $l) | .available] | if length == 0 then "unknown" elif any then "yes" else "no" end' \
      2>/dev/null || echo unknown)"

  if [ "$ok" = "no" ]; then
    echo "⚠ $want is OUT OF STOCK in $loc right now." >&2
    echo "  Available there with >=16 GB:" >&2
    printf '%s' "$types" |
      jq -r --arg l "$loc" \
        '.[] | select(any(.locations[]?; .name == $l and .available)) | select(.memory >= 16) | "    \(.name)  \(.cores)c \(.memory)GB \(.disk)GB \(.architecture)"' 2>/dev/null >&2 || true
    echo "  Set server_type in $TF_DIR/terraform.tfvars and retry." >&2
    echo >&2
  fi
}

# The two commands that MUTATE infrastructure: `env:box` (tofu apply) and `env:reap` (tofu
# destroy). Both are agent-runnable by the maintainer's ruling on #4483 (2026-09-18): the
# cost model needs the box restored and reaped without waiting for a human. (Since
# 2026-11-22 raw tofu is no longer refused either — instructed applies are the agent's —
# but these two stay the ONLY way to touch the sandbox, because they carry the checks below.)
#
# What still guards them is WHERE they run, enforced below: a worktree has no state (it is
# gitignored and lives only in the main checkout), so an apply from one would build a SECOND
# server plus duplicate tunnel and DNS records. require_main_checkout refuses that, and
# require_box refuses to read "no state" as "no box".
require_main_checkout() { # <command>
  if [ "$ROOT" != "$MAIN_CHECKOUT" ]; then
    die "\`$1\` must run in the main checkout ($MAIN_CHECKOUT) — it writes OpenTofu state."
  fi
}

# An env touched inside this window counts as IN USE. It must stay BELOW REAP_AFTER_MIN or the
# unattended timer could never reap anything — cmd_timer asserts that, rather than trusting it.
REAP_LIVE_WINDOW_MIN=60

reap_cutoff() {
  date -u -v-${REAP_LIVE_WINDOW_MIN}M +%Y-%m-%dT%H:%M:%SZ 2>/dev/null ||
    date -u -d "$REAP_LIVE_WINDOW_MIN minutes ago" +%Y-%m-%dT%H:%M:%SZ
}

# The registry, or nothing. Fails CLOSED at every call site: an empty answer means "assume
# someone is there", never "nobody is here".
read_registry() {
  ssh_box "$REMOTE/bin/env-registry.sh list" 2>/dev/null || true
}

# THE COMPENSATING CONTROL for letting agents reap.
#
# A hook cannot judge this — it does not know who holds which environment. This does: the
# registry records `owner` and `lastSeen` per env. Reaping deletes the box for EVERYONE, so
# an instance tidying up after itself must not end someone else's run, and `--now` must not
# be a way around that.
#
# The DECISION lives in scripts/lib/env-owner.sh (`env_reap_verdict`) and is self-tested there
# against fixture registries. This function is only the box round-trip and the message: the whole
# reason the defect survived is that the deciding was welded to an ssh call and could not be run.
#
# Fails CLOSED: if the registry cannot be read, assume someone is there.
reap_guard() { # <registry-json> <include-mine 0|1>
  local reg="$1" include_mine="${2:-0}" me cut rows verdict rc=0
  if [ -z "$reg" ]; then
    # Still fail CLOSED — the registry is the only evidence of who is using the box — but say
    # whether the SSH allowlist is why it could not be read (#5025). Not against a fixture: that
    # path is offline by contract, and the hint makes a network call.
    [ -n "${ALETHIA_ENV_REGISTRY_FILE:-}" ] || ssh_unreachable_hint
    die "cannot read the env registry — refusing to reap a box that might be in use."
  fi
  me="$(env_owner)"
  cut="$(reap_cutoff)"

  # WHAT IS ABOUT TO BE DESTROYED, before it is destroyed. Every row, not just the blocking
  # ones: reaping takes the box, so an idle env dies with it. The reaping lane in #3841 reported
  # "confirmed box: down" and was, from its own point of view, entirely correct and careful.
  rows="$(env_reap_rows "$reg" "$me" "$cut" 2>/dev/null || true)"
  if [ -n "$rows" ]; then
    echo "→ reaping deletes the box, and with it every environment on it:"
    printf '%s\n' "$rows" | env_reap_render
  else
    echo "→ no environments are registered on the box."
  fi

  verdict="$(env_reap_verdict "$reg" "$me" "$cut" "$include_mine")" || rc=$?
  case "$verdict" in
  allow) return 0 ;;
  refuse-unreadable)
    die "the env registry did not parse — refusing to reap a box that might be in use."
    ;;
  refuse-others)
    {
      echo ""
      echo "✗ Not reaping — someone else is working on this box."
      echo ""
      printf '%s\n' "$rows" | awk -F'\t' '$5 == "live" && $1 != "mine"' | env_reap_render
      echo ""
      echo "  Reaping deletes the box for everyone, so this is refused even with --now."
      echo "  Ask them to run  pnpm env:down,  or wait for their env to go idle."
      # `… && { … }` here would make the whole group's status non-zero when there is no legacy
      # row, and `set -e` would kill the script BEFORE the `exit "$rc"` below — turning a
      # refusal that means "someone else is live" (3) into a bare 1.
      if printf '%s\n' "$rows" | grep -q '^legacy'; then
        echo ""
        echo "  A 'legacy user@host' owner predates #3841 and cannot be attributed to an"
        echo "  instance. It is counted as someone else's on purpose — that is the safe"
        echo "  reading. If it is yours, pnpm env:up rewrites it, or pnpm env:down releases it."
      fi
    } >&2
    exit "$rc"
    ;;
  refuse-mine)
    {
      echo ""
      echo "✗ Not reaping — your own environment is still live."
      echo ""
      printf '%s\n' "$rows" | awk -F'\t' '$5 == "live" && $1 == "mine"' | env_reap_render
      echo ""
      echo "  Reaping deletes the box, so this env goes too: the slot, its database, its"
      echo "  OpenFGA store and its tunnel. env:box restores the BOX, not the env."
      echo ""
      echo "  Finished with it?   pnpm env:down   (then reap)"
      echo "  Meant both?         pnpm env:reap --now --include-mine"
    } >&2
    exit "$rc"
    ;;
  *)
    die "unrecognised reap verdict '$verdict' — refusing to reap."
    ;;
  esac
}

# ── Commands ──────────────────────────────────────────────────────────────────────

# A Primary IP can only be attached to a STOPPED server, and the provider does not report
# `public_net` when it reads an existing one — so a server that did not get its IP at
# creation shows a permanent `+ public_net {...}` diff that no apply can settle while it
# runs. Applying it anyway is not a no-op: it DETACHES the address and then refuses to
# reattach ("server_not_stopped"), leaving the box running with no public IPv4.
#
# That is not theory. On 2026-07-29 it took the live box down — ssh dead, site 502 —
# because the plan said "update in-place, nothing destroyed" and that read as safe. It is
# not: in-place on a server's NETWORK CONFIG is a different thing from in-place on a label.
#
# The repair is to recreate the server, which gets public_net at creation and clears the
# drift for good. So the check names that, rather than leaving someone to discover it.
refuse_public_net_change_on_running_box() {
  local plan js pending status
  plan="$(mktemp)"
  # NO `trap ... RETURN` here. A RETURN trap set inside a function stays armed for LATER
  # function returns, where $plan is out of scope — and with `set -u` that is fatal. It
  # made env:box exit 1 AFTER a completely successful restore ("plan: unbound variable"),
  # which any caller checking the exit code would read as a failed restore.
  # Clean up explicitly instead; the paths are few and all of them are here.
  tofu -chdir="$TF_DIR" plan -input=false -out="$plan" >/dev/null 2>&1 || {
    rm -f "$plan"
    return 0
  }

  js="$(tofu -chdir="$TF_DIR" show -json "$plan" 2>/dev/null || true)"
  rm -f "$plan"
  [ -n "$js" ] || return 0
  pending="$(printf '%s' "$js" | jq -r '
    [ .resource_changes[]?
      | select(.address == "hcloud_server.sandbox")
      | select(.change.actions | index("update"))
      | select((.change.before.public_net // []) != (.change.after.public_net // []))
    ] | length' 2>/dev/null || echo 0)"
  [ "${pending:-0}" -gt 0 ] || return 0

  status="$(hc server describe "$SERVER_NAME" -o json 2>/dev/null | jq -r '.status // empty' || true)"
  [ "$status" = "running" ] || return 0

  cat >&2 <<'MSG'
✗ Refusing to apply: this would change the server's public_net while it is RUNNING.

  Hetzner can only attach a Primary IP to a STOPPED server. Applying anyway DETACHES the
  address and then fails to reattach it, leaving the box up with no public IPv4 — ssh dead,
  the site 502. That happened on 2026-07-29; the plan said "update in-place, nothing
  destroyed", which is not the same as safe for a network change.

  The drift is permanent for a server that did not receive its IP at creation, because the
  provider does not report public_net when it reads one.

  → Fix it by RECREATING the box, which attaches the address at creation:
        pnpm env:reap --now     # the Primary IP is protected and survives
        pnpm env:box            # comes back on the same address, drift gone

  → Or, if you must do it in place, stop the server first and accept the downtime.
MSG
  exit 4
}

# NON-INTERACTIVE ON PURPOSE. tofu apply/destroy prompt for approval, and anything that
# is not a terminal — an agent, a scheduled reap, CI — reads EOF and dies:
#   Enter a value: Error: error asking for approval: EOF
# env:reap hit exactly that after taking its snapshot. The prompt is not what makes these
# safe: require_main_checkout and reap_guard both run before here. A prompt that only fires for humans
# adds nothing and breaks every other caller — including the nightly reap the cost model
# depends on.
cmd_box() {
  require_main_checkout "env:box"
  need tofu
  need jq
  [ -f "$TF_DIR/terraform.tfvars" ] ||
    die "no $TF_DIR/terraform.tfvars — copy terraform.tfvars.example and fill it in."
  # Before ANY plan or apply: a box this machine cannot SSH to cannot be provisioned, used or
  # reaped, and bills until someone notices (#5025).
  ensure_box_allowlist
  refuse_public_net_change_on_running_box

  preflight_capacity

  # Restore from the newest snapshot if one exists, so a reaped box comes back with
  # its seeded databases and warm node_modules rather than empty.
  #
  # --fresh builds from the base image instead. Without it there was NO WAY to ignore a
  # snapshot, which made the documented cpx32 downsize impossible: Hetzner refuses to
  # restore a 320 GB (cpx42) snapshot onto a 160 GB (cpx32) disk, and cmd_box always
  # reached for the newest snapshot.
  local snap="" fresh=""
  [ "${1:-}" = "--fresh" ] && fresh=1
  if [ -z "$fresh" ] && command -v hcloud >/dev/null 2>&1; then
    snap="$(hc image list -t snapshot -l "$SNAPSHOT_LABEL" -o json 2>/dev/null |
      jq -r 'sort_by(.created) | last | (.id | tostring) + " " + (.disk_size | tostring)' || true)"
  fi

  local snap_id="${snap%% *}" snap_disk="${snap##* }"
  if [ -n "$snap_id" ] && [ "$snap_id" != "null" ]; then
    # Catch the disk mismatch HERE, with a message that names disks — Hetzner's own
    # failure arrives mid-apply and does not mention them at all.
    local want_disk
    want_disk="$(hc server-type describe "$(grep -E '^\s*server_type' "$TF_DIR/terraform.tfvars" 2>/dev/null |
      sed -E 's/.*"([^"]+)".*/\1/' || echo cpx32)" -o json 2>/dev/null | jq -r '.disk // empty' || true)"
    if [ -n "$want_disk" ] && [ -n "$snap_disk" ] && [ "$snap_disk" != "null" ] &&
      [ "${snap_disk%.*}" -gt "$want_disk" ] 2>/dev/null; then
      die "snapshot $snap_id is ${snap_disk}GB but the target server type has only ${want_disk}GB.
  Hetzner cannot restore onto a smaller disk. Either keep the larger type, or build fresh
  and accept losing the box's state:   pnpm env:box --fresh"
    fi
    echo "→ RESTORING from snapshot $snap_id (databases and warm node_modules preserved)"
    tofu -chdir="$TF_DIR" apply -input=false -auto-approve -var "image=$snap_id"
  else
    if [ -n "$fresh" ]; then
      echo "→ BUILDING FRESH (--fresh): no snapshot restored, so envs start empty"
    else
      echo "→ BUILDING FRESH: no snapshot found, so envs start empty"
    fi
    tofu -chdir="$TF_DIR" apply -input=false -auto-approve
  fi

  provision_box
  restore_live_envs
  echo "✓ box up at $(box_ip)"
}

# A power cycle or a restore kills every environment's `next dev`: the containers come back
# on their own (restart: unless-stopped) but tmux does not survive a reboot. After the
# 2026-07-29 power cycle the shared tier was healthy and every console was gone, which
# reads as "the box is broken" rather than "the sessions need restarting".
#
# The registry already knows which environments exist, so bring back exactly those.
restore_live_envs() {
  local reg slugs
  reg="$(ssh_box "$REMOTE/bin/env-registry.sh list" 2>/dev/null || true)"
  [ -n "$reg" ] || return 0
  slugs="$(printf '%s' "$reg" | jq -r 'keys[]' 2>/dev/null || true)"
  [ -n "$slugs" ] || return 0

  echo "→ restarting environments the box was running: $(printf '%s' "$slugs" | tr '\n' ' ')"
  # The slugs arrive on fd 3 and the loop body's stdin is /dev/null. Every ssh_box below would
  # otherwise read the loop's stdin — ssh forwards it to the remote command — so the first
  # `tmux has-session` swallowed the rest of the list and only the FIRST env was ever restored.
  # Redirecting the whole body, not each call, is what keeps a future call in it from doing so.
  while read -r sl <&3; do
    [ -n "$sl" ] || continue
    # Already up? tmux session present means the console survived; leave it alone.
    if ssh_box "tmux has-session -t 'alethia-$sl' 2>/dev/null"; then
      echo "    $sl — already running"
      continue
    fi
    echo "    $sl — restarting (run 'pnpm env:up' from its worktree if it needs a fresh push)"
    local row cport sport db
    row="$(printf '%s' "$reg" | jq -c --arg s "$sl" '.[$s]')"
    cport="$(printf '%s' "$row" | jq -r .consolePort)"
    sport="$(printf '%s' "$row" | jq -r .storagePort)"
    db="$(printf '%s' "$row" | jq -r .database)"
    # `keep` (the 6th argument), NOT the empty default. This loop restarts environments
    # THIS SESSION DOES NOT OWN — the shared `dev` integration env and whatever branch env
    # another instance holds — and env-mode.sh's empty default means "resolve against the
    # recorded mode", which for any env predating the marker resolves to a full seed:demo.
    # That would inject the demo org into other people's environments, and where their
    # demo owner's org already holds non-demo projects the seeder throws by design, the
    # boot exits 1, and the restore degrades into "✗ did not come back" for an env that
    # was fine. A restore restarts; it never writes data.
    # Exit 3 is env-mode.sh's "it is UP, and it is in the wrong scope" (boot_rc there).
    # It is not a failure to come back, and calling it one would name the wrong fault on an
    # env this restore does not own; it is also not a success, and folding it into the `||`
    # success path would leave the diagnostic that just printed above with nothing saying it
    # was a verdict.
    local restore_rc=0
    ssh_box "test -d $REMOTE/envs/$sl && $REMOTE/bin/env-mode.sh '$sl' '$cport' '$sport' '$db' '' 'keep'" || restore_rc=$?
    case "$restore_rc" in
    0) ;;
    3)
      # Exit 3 says only "up, and in the wrong scope" — not WHICH defect (#6166). Asked again
      # rather than parsed out of the boot's prose, which went straight to the terminal anyway.
      local scope_
      scope_="$(measure_scope "$sl" "$cport" 2 10)"
      echo "      ⚠ $sl is back, but it $(scope_headline "$scope_") (see above) — its owner must run: $(scope_remedy "$scope_")"
      ;;
    *) echo "      ✗ $sl did not come back — pnpm env:up from its worktree" ;;
    esac
  done 3< <(printf '%s\n' "$slugs") </dev/null
}

# Push the box-side scripts, the pinned shared compose file and the tunnel
# credentials. Runs on every env:up so changing a box script never means rebuilding.
#
# FROM THE MAIN CHECKOUT, not from this branch. These files are the shared box's
# control plane — env-registry.sh arbitrates every env's ports and the cap — and this
# runs on EVERY env:up. Sourcing them from the branch meant whichever branch ran
# env:up last silently redefined the allocator for everyone else's env, including a
# branch that happened to be mid-edit on those very files.
provision_box() {
  local ip
  ip="$(require_box)"

  # A freshly created or restored box may hold a RECYCLED address whose old key is still
  # in known_hosts; clear it before the first connection rather than failing 60 times.
  forget_stale_host_key "$ip"

  # Wait for cloud-init on a freshly created box.
  for _ in $(seq 1 60); do
    ssh -o StrictHostKeyChecking=accept-new -o ConnectTimeout=5 -o BatchMode=yes \
      "root@$ip" 'test -f /opt/alethia/READY' 2>/dev/null && break
    sleep 5
  done

  # …with ONE opt-in exception, for the branch that is CHANGING those files. Shipping the
  # main checkout's copy on every env:up means a scripts/box/** edit is otherwise
  # UNTESTABLE: env:up overwrites it with dev's copy before running it, so the change can
  # only ever be reviewed by reading it — and this repo has repeatedly shipped shell
  # changes that were green locally and inert in reality. Opt in explicitly and say so
  # loudly; the reason for the default is real, and this is not it being relaxed.
  local box_src="$MAIN_CHECKOUT"
  if [ "${ALETHIA_BOX_SCRIPTS_FROM_TREE:-}" = "1" ]; then
    box_src="$ROOT"
    echo "⚠ ALETHIA_BOX_SCRIPTS_FROM_TREE=1 — shipping THIS tree's scripts/box/ to the box."
    echo "  $box_src/scripts/box/"
    echo "  EVERY env on the box runs them, not just yours, until the next env:up from a"
    echo "  checkout without this set. Use it to test a scripts/box/** change, nothing else."
  fi
  rsync -az -e "ssh -o StrictHostKeyChecking=accept-new" \
    "$box_src/scripts/box/" "root@$ip:$REMOTE/bin/"

  # /opt/alethia/box.env carries the env cap and the domain. cloud-init wrote it once at
  # creation, but user_data is now ignored on the server (changing it FORCES REPLACEMENT
  # — bumping the cap once planned "1 to add, 1 to destroy" against the live box). So the
  # cap is delivered here instead, and takes effect on the next env:up.
  local cap dom
  cap="$(grep -oE 'env_cap[^0-9]+[0-9]+' "$TF_DIR/terraform.tfvars" 2>/dev/null | grep -oE '[0-9]+' | head -1)"
  dom="$(env_domain)"
  ssh_box "printf 'ALETHIA_ENV_DOMAIN=%s\nALETHIA_ENV_CAP=%s\n' '$dom' '${cap:-4}' > $REMOTE/box.env"
  ssh_box "mkdir -p $REMOTE/shared && mv $REMOTE/bin/shared-compose.yml $REMOTE/shared/docker-compose.yml && chmod +x $REMOTE/bin/*.sh"

  # Tunnel credentials, minted from tofu state — no `cloudflared tunnel login`, no
  # hand-scp'd file. Written only if absent: rewriting them is harmless but noisy.
  local creds id
  creds="$(tofu -chdir="$TF_DIR" output -raw tunnel_credentials 2>/dev/null || true)"
  id="$(tofu -chdir="$TF_DIR" output -raw tunnel_id 2>/dev/null || true)"
  if [ -n "$creds" ] && [ -n "$id" ]; then
    printf '%s' "$creds" | ssh_box "mkdir -p $REMOTE/cloudflared && cat > $REMOTE/cloudflared/credentials.json"
    printf '%s' "$id" | ssh_box "cat > $REMOTE/cloudflared/tunnel-id"
  fi
}

# rsync the WORKING TREE, uncommitted work included — the box exists to run what you
# have in front of you, not what you have pushed. node_modules/.next/.git are excluded:
# they are platform-specific or huge, and the box builds its own.
push_tree() {
  local ip slug_ rsync_rc=0
  ip="$(require_box)"
  slug_="$(slug)"
  # --delete keeps the box honest about renames and deletions, which makes these two
  # excludes MANDATORY rather than tidy:
  #   .env                      is minted ON the box and exists nowhere else, so
  #                             --delete would remove it on every push; the next env:up
  #                             would then re-mint it with fresh secrets and invalidate
  #                             every live session on that env.
  #   apps/console/.env.local   holds the env's OpenFGA store id, likewise box-side.
  # Excluding .env also enforces the other half of the rule: even if a laptop worktree
  # does have one, its live keys can never be pushed to a snapshotted box.
  #   ee/dist                   is BUILT ON THE BOX and gitignored, so it is never in the
  #                             source tree and --delete removed it on every push (#3732).
  #                             The console then resolved COMMUNITY entitlements: a
  #                             team/active subscription row still got 403 upgrade_required,
  #                             because the paid `organizations` entitlement was not there to
  #                             grant. Nothing printed — a `next dev` server re-evaluates
  #                             lib/enterprise.ts on its next recompile, so the flip happened
  #                             with no restart and no message, and every enterprise-scoped
  #                             check against that env was silently vacuous.
  #                             Excluding it is not the whole fix and is not a licence for a
  #                             stale dist: build_ee below REBUILDS it after every push, on
  #                             the box, from the ee/src that was just pushed. The exclusion
  #                             closes the window in between, during which a recompile would
  #                             otherwise catch the console with no dist at all. It also means
  #                             a laptop that happens to have built one can never SEND it.
  #
  # LOCAL JUNK THAT IS NOT SOURCE (#6110). The main checkout carried an untracked `.pnpm-store/`
  # (1.7 GB) and `.codex-run-base/` (198 MB); neither is excluded above, so the first `env:up` of
  # 2026-10-19 spent ~25 minutes shipping a package store and a tool's scratch copy to a box that
  # installs its own. Two layers, because each covers what the other cannot:
  #
  #   1. A STATIC list of the known offenders. Unconditional, so it holds even where git cannot be
  #      asked (no repo, no git on PATH), and it is what scripts/lib/env-suite-reap-test.sh pins.
  #   2. A RULE: every TOP-LEVEL DOT-DIRECTORY that git reports as WHOLLY UNTRACKED (ignored or
  #      not). The next tool to drop a cache at the root will name it `.something/`, and nothing
  #      should have to remember to add it here.
  #
  # Why not "everything git ignores or does not track": this push ships the WORKING TREE on
  # purpose — a new source file you have not `git add`ed yet must reach the box, or the env runs
  # code you are not looking at. So untracked is not junk in general. And "everything ignored" is
  # not safe either: rsync's gitignore reading (`:- .gitignore`) is not git's (no `!` negation,
  # no global excludes), and an ignored path the box needs would vanish with no error. The rule is
  # bounded where the cost of a wrong guess is smallest: a hidden directory at the ROOT, every file
  # in it untracked. Source never lives there today — `.github`/`.claude`/`.githooks` are tracked,
  # and a directory holding even one tracked file is not "wholly untracked", so it still ships
  # (its own untracked files with it). The one thing this can withhold is a brand-new top-level
  # hidden directory you have not added yet, and it says so below rather than skipping it silently.
  #
  # Excluding is also safe against `--delete`: without `--delete-excluded`, rsync never removes an
  # excluded path on the receiver, so a box-side `.something/` survives either way.
  local -a excludes=(
    --exclude=node_modules --exclude=.next --exclude=.git --exclude=.turbo
    --exclude=test-results --exclude=playwright-report --exclude='*.tfstate*'
    --exclude=.terraform --exclude=/ee/dist
    --exclude=/.env --exclude='.env.local' --exclude='.env.*.local'
    --exclude='apps/*/.env.local'
    --exclude=/.pnpm-store --exclude=/.codex-run-base
  )
  local entry withheld=""
  # `--others --directory` (no --exclude-standard) lists untracked AND ignored paths, collapsing a
  # wholly-untracked directory to one `name/` line instead of walking it. `|| true`: no repo or no
  # git degrades to the static list, never to a failed push.
  while IFS= read -r entry; do
    case "$entry" in
      .*/) entry="${entry%/}" ;;
      *) continue ;;
    esac
    case "$entry" in
      */* | . | .. | .git | .pnpm-store | .codex-run-base) continue ;;
    esac
    excludes+=("--exclude=/$entry")
    withheld="$withheld $entry/"
  done < <(git -C "$ROOT" ls-files --others --directory --no-empty-directory 2>/dev/null || true)
  [ -z "$withheld" ] ||
    echo "  push: not shipping untracked top-level dot-dirs:$withheld (git add a file in one to ship it)" >&2

  rsync -az --delete \
    "${excludes[@]}" \
    -e "ssh -o StrictHostKeyChecking=accept-new" \
    "$ROOT/" "root@$ip:$REMOTE/envs/$slug_/" || rsync_rc=$?

  # PUSHING A TREE IS SOMEONE USING THIS ENV, and until #4343 only `env:up` ever said so. Every
  # other path — `env:push --watch` for a whole session, a browser run, a console suite — left
  # `lastSeen` frozen at whenever the env came up, while `env:timer` reaps a box whose most recent
  # lastSeen is REAP_AFTER_MIN (90m) old. Here rather than in each command because this is the one
  # place all three already pass through, and the cost is one ssh against an rsync and a build_ee
  # that the same loop already pays.
  #
  # PRECISELY WHAT THIS CLOSES, since an apparent-but-absent fix is worse than none:
  #   env:test, and env:check/env:push on a slug that HAS an env — covered. idle-minutes is
  #     `max` over lastSeen, i.e. minutes since the MOST RECENT, so one fresh row holds the whole
  #     box (another env's stale row cannot pull the answer back).
  #   env:check on a slug with NO env row — NOT covered, and that is the common case for a check:
  #     it wants a tree on the box, not an environment. env-registry.sh's touch is
  #     `if has($s) then … else . end`, so it is a no-op, and nothing in the registry can express
  #     "a suite is running for a slug that owns no env".
  #   A run longer than REAP_AFTER_MIN — NOT covered. Nothing re-touches mid-run.
  # Both residuals are recorded on #4343 rather than left for the next reader to rediscover.
  #
  # WARNS, and must never be the status push_tree returns. A touch is advisory — the rsync is the
  # thing that was asked for. Letting this line decide the function's exit code would make a
  # registry hiccup fail `env:push` after a good push, and in `--watch` (`push_tree && build_ee`)
  # silently skip the ee build for the rest of the session while every push still printed as if it
  # had worked.
  #
  # BUT "not the touch's status" IS NOT "no status", and the first attempt at this shipped the
  # second. `ssh_box … || echo …` as the LAST command of the function always returns 0, which took
  # the rsync's status out with the touch's — and as the left operand of `&&`, push_tree runs with
  # errexit suspended for its whole body, so a failing rsync no longer aborted it either. Net:
  # `--watch` fed build_ee a stale tree and printed "pushed" for the rest of the session. The
  # non-watch path kept working, which is exactly why it was easy to miss.
  #
  # So the rsync's status is captured above and returned below, and it is the ONLY thing that
  # decides. Driven in scripts/lib/env-suite-reap-test.sh with rsync stubbed to fail.
  if [ "$rsync_rc" = 0 ]; then
    ssh_box "$REMOTE/bin/env-registry.sh touch '$slug_'" ||
      echo "⚠ could not record activity for '$slug_' — the idle reaper cannot see this session." >&2
  fi
  return "$rsync_rc"
}

# Rebuild @alethia/ee ON THE BOX, from the ee/src that was just pushed (#3732).
#
# Why this exists at all: ee/dist is gitignored, so it is only ever a build artefact of the
# machine the console runs on — and it is the difference between an env that resolves
# ENTERPRISE entitlements and one that resolves community. Without it loadEnterprise()'s
# require throws, getAuthPlugins() returns [], /api/auth/organization/* 404s, and
# lib/auth/scope.ts falls back to `{ orgId: userId }` with COMMUNITY_ENTITLEMENTS.
#
# Why after every push and not once: ee/src changes like any other source, and a dist built
# from an older one is the same silent lie in a different disguise. esbuild bundles a single
# entry point in about a second.
#
# Why on the BOX rather than rsyncing a local build: every other build already happens there,
# the box's own node_modules are what it links against, and a dist built on a laptop and
# shipped is exactly the stale artefact this is meant to stop existing.
#
# NOT best-effort. A failure here leaves the env resolving community entitlements, which is
# indistinguishable from a healthy env until something asks for a paid entitlement and reads
# the refusal carefully — the whole reason #3732 survived as long as it did.
build_ee() {
  local slug_
  slug_="$(slug)"
  # The install guard is for the callers that push into a slot without bringing it up —
  # env:check and env:test both push before they install, and `pnpm -F` needs the workspace
  # linked and esbuild present before it can build anything. A warm env skips it.
  ssh_box "set -e
    cd $REMOTE/envs/$slug_
    [ -f ee/package.json ] || exit 0
    [ -d node_modules ] || pnpm install --frozen-lockfile >/dev/null
    pnpm -F @alethia/ee build >/dev/null
    test -f ee/dist/index.js" || die "could not build @alethia/ee on the box.
  Until it exists, '$slug_' resolves COMMUNITY entitlements: a team/active subscription row
  is read correctly and the API still refuses invite-member with 403, because the paid
  'organizations' entitlement is not there to grant. Every enterprise-scoped check against
  that env would be vacuous, so this is refused rather than warned about.
  Look at:  pnpm env:ssh   then   cd $REMOTE/envs/$slug_ && pnpm -F @alethia/ee build"
}

cmd_push() {
  local slug_
  slug_="$(slug)"
  if [ "${1:-}" = "--watch" ]; then
    need fswatch
    echo "→ watching $ROOT — pushing to $slug_ on change (ctrl-c to stop)"
    push_tree
    build_ee
    # Debounced: --latency batches a burst of saves into one rsync, so a formatter
    # rewriting twenty files does not trigger twenty pushes.
    #
    # build_ee runs on every iteration, not just the first: a --watch session is exactly
    # where an ee/src edit is most likely, and a dist left behind by the first push would
    # then be stale for the rest of the session.
    fswatch -o -l 1 -e '\.git' -e 'node_modules' -e '\.next' -e '\.turbo' "$ROOT" |
      while read -r _; do
        push_tree && build_ee && echo "  pushed $(date +%H:%M:%S)"
      done
  else
    push_tree
    build_ee
    echo "✓ pushed to $slug_"
  fi
}

# A NEW env comes up SEEDED with demo data (apps/console/scripts/seed-demo.ts). It came
# up empty until 2026-09-01, so every list page rendered its empty state — a UI audit
# measured an empty product and nobody manually checking a branch env had ever seen a
# populated page.
#
#   --empty   bring it up with NO demo data, and REMEMBER that. On an env this already
#             seeded it TEARS THE DEMO ORG DOWN — skipping the seeder would leave every
#             demo row in place while the boot banner announced an empty env.
#   --seed    (re-)seed an env that is already up, refreshing the demo org
#   --fresh   drop the database first — which implies a re-seed, unless --empty
#
# --empty is not optional polish: the empty state is itself something the console has to
# render correctly, and it can only be checked against an org that has nothing in it. An
# env that can only be seeded proves half the contract. scripts/box/env-mode.sh resolves
# the flag against the mode it recorded last time; seed_decision() there is the matrix,
# and `bash scripts/box/env-mode.sh --self-test` exercises it.
#
# up_flags is the parse alone, so the dispatcher can run it BEFORE anything remote (#5504) and
# cmd_up can run it again for its values. Sets UP_FRESH and UP_SEED; dies on a bad flag.
UP_FRESH=""
UP_SEED=""
up_flags() {
  local fresh="" seed="" edition="enterprise" a
  for a in "$@"; do
    case "$a" in
    --fresh) fresh="fresh" ;;
    --community) edition="community" ;;
    # Refused rather than last-one-wins: "--empty --seed" has no defensible reading, and
    # quietly picking one of them decides the audit's answer for it.
    --empty | --seed)
      [ -z "$seed" ] || [ "$seed" = "${a#--}" ] ||
        usage_error "--empty and --seed contradict each other."
      seed="${a#--}"
      ;;
    # An unrecognised flag is REFUSED rather than ignored. A silently dropped --empty
    # would hand back a seeded env that the caller believes is empty, and every
    # conclusion drawn from it would be wrong in a way nothing prints.
    *) usage_error "unknown flag '$a' — env:up takes [--fresh] [--community] and one of [--empty|--seed]" ;;
    esac
  done
  UP_FRESH="$fresh"
  UP_SEED="$seed"
  UP_EDITION="$edition"
}

cmd_up() {
  need jq
  need rsync
  local slug_ row cport sport db fresh="" seed="" edition=""
  up_flags "$@"
  fresh="$UP_FRESH"
  seed="$UP_SEED"
  edition="$UP_EDITION"
  slug_="$(slug)"

  provision_box

  echo "→ shared tier"
  ssh_box "$REMOTE/bin/env-shared.sh"

  echo "→ allocating environment '$slug_'"
  row="$(ssh_box "$REMOTE/bin/env-registry.sh alloc '$slug_' '$(env_owner)'")" || exit $?
  cport="$(printf '%s' "$row" | jq -r .consolePort)"
  sport="$(printf '%s' "$row" | jq -r .storagePort)"
  db="$(printf '%s' "$row" | jq -r .database)"

  echo "→ pushing working tree"
  push_tree
  mint_env "$slug_" "$cport" "$sport" "$db" "$fresh" "$edition"

  # The flag refusal above stops at the LAPTOP, and a POSITIONAL argument has no handshake.
  # scripts/box/ ships from $MAIN_CHECKOUT (see provision_box), which CLAUDE.md §7 pins to
  # `dev` but does NOT auto-pull, so it drifts: an older env-mode.sh reads $1..$5, ignores
  # the 6th, seeds nothing and prints no seed: line — `env:up --seed` then hands back an
  # empty env with nothing anywhere saying the flag was dropped. Ask the SHIPPED script
  # whether it understands the argument before promising it.
  local mode_rc=0
  # `= 1` below means "grep found nothing", and ssh_box now has a SECOND way to return 1: an
  # unreachable box (require_box). That cannot be confused here only because the `alloc` above
  # exits first on exactly that condition — checked, not assumed. Anything moved ahead of this
  # probe must keep that property, or a down box starts reporting a stale box script.
  ssh_box "grep -q SEED_REQUEST $REMOTE/bin/env-mode.sh" >/dev/null 2>&1 || mode_rc=$?
  # ONLY rc 1 — grep's own "not found" — means the shipped script is stale. Anything else
  # (2 = no such file, 255 = ssh transport) is a broken box, and reading a failure as an
  # ABSENCE is how a guard names the wrong cause: it would send you to pull a checkout
  # that is already current. Those cases fall through, and the env-mode.sh call below
  # reports the real fault.
  if [ "$mode_rc" = 1 ]; then
    local stale="the box is running an env-mode.sh that predates demo seeding.
  It ships from $MAIN_CHECKOUT/scripts/box/, which drifts — refresh it and re-run:
      git -C $MAIN_CHECKOUT pull --ff-only"
    # A mode you asked for explicitly and silently did not get is a WRONG answer, so
    # refuse. With no flag the env still comes up, only unseeded: warn and continue.
    [ -z "$seed" ] || die "--$seed cannot be honoured — $stale"
    echo "⚠ this env will come up EMPTY — $stale" >&2
  fi

  # The touch happens WHATEVER the boot decided, and the boot's exit code is carried past it.
  # env-mode.sh's scope refusal fires AFTER tmux, the tunnel and the registry allocation — the
  # slot is claimed and a console is running by then — so letting `set -e` skip the touch would
  # leave the env holding a slot with a stale lastSeen, i.e. first in line for `env:reap` while
  # its owner is still working on it. lastSeen means "someone is using this", not "this is
  # healthy".
  local up_rc=0
  ssh_box "$REMOTE/bin/env-mode.sh '$slug_' '$cport' '$sport' '$db' '$fresh' '$seed'" || up_rc=$?
  ssh_box "$REMOTE/bin/env-registry.sh touch '$slug_'"
  [ "$up_rc" = 0 ] || exit "$up_rc"
}

# Write the env's .env — MINTED ON THE BOX, never copied from yours.
#
# Your .env carries live Stripe / SES / OAuth / Anthropic keys. Copying it onto a box
# that gets snapshotted, deleted and recreated would quietly turn a dev sandbox into
# an exfiltration surface. This writes the minimal set that boots the console far
# enough to authenticate, with freshly generated secrets, so nothing on the box can
# reach a real environment.
#
# Note what is DELIBERATELY ABSENT: ALETHIA_SES_REGION. With no SES region,
# getEmailConfig() returns ses:null and sendEmail LOGS the message instead of sending
# it (packages/email/src/{config,send}.ts) — so the sign-in code appears in
# `pnpm env:logs`. That is how a branch env signs in with zero copied credentials.
#
# Note what is DELIBERATELY PRESENT, and why each is GENERATED here rather than copied:
#
#   ALETHIA_OIDC_SIGNING_KEY  — the workload-identity issuer key. oidcIssuerConfigured()
#     (lib/oidc/issuer.ts) is a bare presence check on this one variable, and it gates
#     the ENTIRE managed-cloud connector surface: without it computePlatformConfigured()
#     reports aws/gcp/azure/alibaba as "not enabled on this instance", /api/oidc/jwks and
#     the discovery doc 404, and every /api/runners/<cloud>-token route returns 501. A
#     sandbox that cannot connect a cloud cannot exercise the product. Generated, never
#     copied: the hosted issuer's key must not exist on a box that gets snapshotted, and
#     each env being its own issuer is correct — a cloud trust is pinned to an issuer URL.
#   ALETHIA_RECEIPT_SIGNING_KEY — without it packages/core/verify emits receipts with
#     algorithm:"none" (verify/signing.go), so a deploy "succeeds" while producing
#     evidence that proves nothing. Unsigned evidence is the failure mode this key exists
#     to prevent, so a dev env should not be quietly exempt from it.
#   ALETHIA_SNAPSHOT_HMAC_KEY — config_snapshot integrity (lib/runners/snapshot-sig.ts).
#   ALETHIA_RUNNER_BOOTSTRAP_TOKEN — minting it here removes a two-pass dance: without
#     it the first `pnpm env:runner` generates one, appends it to this file, tells you to
#     restart the console and exits WITHOUT starting a runner (scripts/dev-runner.sh).
#
# Written once per env: re-minting BETTER_AUTH_SECRET would invalidate every live
# session on that env, including one you are in the middle of using. The same
# write-once rule is what makes the OIDC key safe across `env:up` — re-minting it would
# break every cloud trust already pinned to this issuer, and Entra caches the JWKS for
# ~24h so the breakage would outlive the fix. A reap-and-recreate DOES re-mint: reconnect
# the connectors, or stash this file before `pnpm env:reap`.
#
# Written once is not the same as never touched again, and treating it so cost a sign-in (#6111):
# an env minted before a key existed never received it. So an existing .env is RECONCILED —
# missing keys appended, present ones left byte-for-byte alone — by dotenv_reconcile below, and
# `env:status` names any env still lacking one.
#
# ALETHIA_EDITION is one of those keys, and it is PINNED rather than left to `auto` (#6158). Prod
# (apps/console/Dockerfile) and the community image both set it, and `auto` is the one mode in
# which a failure to resolve @alethia/ee used to degrade silently to community — after #6153 it is
# refused as EditionMisconfiguredError instead. A sandbox that runs a mode prod never runs is not
# rehearsing prod. `enterprise` by default; `env:up --community` pins the community build into
# any env whose .env has no ALETHIA_EDITION line yet — a NEW env, or an existing UNPINNED one.
# A present line is an ordinary present key, so reconcile never rewrites it: an env pinned
# community stays community across every later env:up, and asking an env already carrying a
# different value (`enterprise`, or a literal `auto`) for --community is refused rather than
# silently ignored.
mint_env() {
  local slug_="$1" cport="$2" sport="$3" db="$4" fresh="${5:-}" edition="${6:-enterprise}" fqdn url
  fqdn="$(env_fqdn "$slug_" "$cport")"
  url="https://$fqdn"

  local secret1 secret2 secret3 secret4 oidc_key receipt_key snapshot_key bootstrap_token
  secret1="$(openssl rand -hex 32)"
  secret2="$(openssl rand -hex 32)"
  # BASE64, not hex, and the difference is not cosmetic: this becomes
  # ALETHIA_CRED_ENCRYPTION_KEY, and apps/console/lib/crypto/secrets.ts does
  # `Buffer.from(raw, "base64")` and refuses anything that does not decode to exactly 32 bytes.
  #
  # `openssl rand -hex 32` is 64 characters; base64-decoding 64 characters yields 48 bytes, so
  # every env built before this line was fixed rejected its own key:
  #
  #   ALETHIA_CRED_ENCRYPTION_KEY must decode to 32 bytes (got 48) (status 400)
  #
  # i.e. NO connector could be created in ANY branch env. It went unnoticed because branch envs
  # cannot sign in (#2953), so nothing reached the connector flow — the sign-in gap was masking
  # whether the env worked. `-base64 32` is 44 characters and decodes to exactly 32 (#3372).
  secret3="$(openssl rand -base64 32)"
  secret4="$(openssl rand -hex 16)"
  # base64(PKCS8 RSA-2048 PEM) on ONE line — mirrors rsa_b64() in scripts/bootstrap-secrets.sh.
  oidc_key="$(openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 2>/dev/null | openssl base64 -A)"
  # base64 of the RAW 64-byte ed25519 private key (seed||public) — the shape Go's
  # ed25519.PrivateKey and verify.SigningKeyFromEnv expect, NOT a PEM. openssl has no
  # raw-ed25519 export, but the trailing 32 bytes of the PKCS8 DER are the seed and the
  # trailing 32 of the SPKI DER are the public key, both fixed-length for ed25519.
  # Mirrors ed25519_raw_b64() in scripts/bootstrap-secrets.sh.
  receipt_key="$(ed25519_raw_b64)"
  snapshot_key="$(openssl rand -base64 32)"
  bootstrap_token="$(openssl rand -hex 32)"

  local out rc=0 secrets
  secrets="$(dotenv_secret_keys | tr '\n' ' ')"
  # The function travels as TEXT (`declare -f`), so the box needs nothing from scripts/box/ — which
  # ships from the main checkout and drifts (see the SEED_REQUEST handshake in cmd_up). Stdout
  # carries key NAMES only; the minted values go in on stdin and never come back out.
  # shellcheck disable=SC2029
  out="$(dotenv_template "$slug_" "$cport" "$sport" "$db" "$url" "$secret1" "$secret2" "$secret3" \
    "$secret4" "$oidc_key" "$receipt_key" "$snapshot_key" "$bootstrap_token" "$edition" |
    ssh_box "$(declare -f dotenv_reconcile); dotenv_reconcile '$REMOTE/envs/$slug_/.env' '$fresh' $secrets")" ||
    rc=$?
  local added missing
  added="$(printf '%s\n' "$out" | sed -n 's/^added://p')"
  missing="$(printf '%s\n' "$out" | sed -n 's/^secret-missing://p')"
  [ -z "$added" ] || echo "  .env: added keys this env predates:$added"
  [ "$rc" != 3 ] || die "env '$slug_' was minted before these secrets existed:$missing
  A secret is never minted into a LIVE env: its database may already hold state written without
  it, and env:up cannot tell which. The non-secret keys it lacked have been added. To mint the
  missing secrets too — this DROPS the env's database, then appends them — run:
      pnpm env:up --fresh"
  [ "$rc" = 0 ] || die "could not write or reconcile the .env for '$slug_' on the box (status $rc)."

  # The pin the env ACTUALLY carries after reconcile — which, for an env that already had one, is
  # not necessarily the one asked for. Read back through the same normaliser env:status uses.
  local pinned
  # shellcheck disable=SC2029
  pinned="$(ssh_box "$(declare -f dotenv_edition); dotenv_edition '$REMOTE/envs/$slug_/.env'")" ||
    die "could not read ALETHIA_EDITION back from the .env for '$slug_' on the box."
  edition_pin_note "$slug_" "$edition" "$pinned"
}

# What env:up says about the edition pin it ended up with. <slug> <requested> <pinned>
# A --community that could not be honoured is REFUSED: the caller would otherwise read an
# enterprise console as the community build. A default env:up on an env deliberately pinned
# community keeps the pin and says so; a pin that is neither is named, because env:status will
# flag it on every run until someone fixes it.
edition_pin_note() {
  local slug_="$1" requested="$2" pinned="$3"
  [ "$requested" = "$pinned" ] && return 0
  if [ "$requested" = community ]; then
    die "'$slug_' is already pinned ALETHIA_EDITION=$pinned, and env:up never rewrites a key the .env
  already has. To run it as the community build, release it and mint it again:
      pnpm env:down && pnpm env:up --community"
  fi
  case "$pinned" in
  community) echo "  .env: '$slug_' stays pinned ALETHIA_EDITION=community (set when it was minted)." ;;
  # A PRESENT `auto`/empty line is a key env:up will never rewrite, so re-running it is no remedy.
  auto) echo "⚠ .env: '$slug_' sets ALETHIA_EDITION to auto/empty, which env:up never rewrites — set it in
  that env's .env, or: pnpm env:down && pnpm env:up" >&2 ;;
  *) echo "⚠ .env: '$slug_' has ALETHIA_EDITION=$pinned, not a pinned edition — prod pins enterprise." >&2 ;;
  esac
}

# The env's .env, rendered from values mint_env generated. Formatting only — no openssl, no ssh —
# so dotenv_secret_keys can render it with sentinels and the self-test can render it at all.
dotenv_template() { # <slug> <cport> <sport> <db> <url> <s1> <s2> <s3> <s4> <oidc> <receipt> <snapshot> <bootstrap> [edition]
  local slug_="$1" cport="$2" sport="$3" db="$4" url="$5" secret1="$6" secret2="$7" secret3="$8"
  local secret4="$9" oidc_key="${10}" receipt_key="${11}" snapshot_key="${12}" bootstrap_token="${13}"
  local edition="${14:-enterprise}"
  cat <<ENV
# Minted by scripts/env.sh for the '$slug_' environment. Not copied from any laptop.
ALETHIA_DATABASE_URL=postgres://alethia:alethia-dev-secret@localhost:5433/$db
ALETHIA_APP_DATABASE_URL=postgres://alethia_app:$secret4@localhost:5433/$db
ALETHIA_APP_DB_PASSWORD=$secret4
ALETHIA_DB_USER=alethia
ALETHIA_DB_NAME=$db
ALETHIA_DB_PORT=5433

ALETHIA_STORAGE_ENDPOINT=http://localhost:$sport
ALETHIA_STORAGE_REGION=us-east-1
ALETHIA_STORAGE_ACCESS_KEY_ID=alethia
ALETHIA_STORAGE_SECRET_ACCESS_KEY=alethia-dev-secret
ALETHIA_STORAGE_AUTO_CREATE_BUCKETS=true

NEXT_PUBLIC_APP_URL=$url
BETTER_AUTH_URL=$url
ALETHIA_WEB_ORIGIN=$url
BETTER_AUTH_SECRET=$secret1
CLI_JWT_SECRET=$secret2
ALETHIA_CRED_ENCRYPTION_KEY=$secret3

ALETHIA_OIDC_SIGNING_KEY=$oidc_key
ALETHIA_RECEIPT_SIGNING_KEY=$receipt_key
ALETHIA_SNAPSHOT_HMAC_KEY=$snapshot_key
ALETHIA_RUNNER_BOOTSTRAP_TOKEN=$bootstrap_token

OPENFGA_API_URL=http://localhost:8082
ALETHIA_DEPLOYMENT_MODE=hosted
# This box is a sandbox, and saying so is what makes the line above survivable. 'hosted' is
# deliberate — it is how the sandbox rehearses Stripe-driven billing — but no mail credential
# is ever copied here, and packages/email correctly refuses to degrade a HOSTED deployment to
# the development log fallback. Without this flag those two truths cancelled out and sign-in
# was impossible on every branch env: the send returned 200, the throw was swallowed as a
# background task, and no code appeared anywhere (#2953). The carve-out needs this AND a
# non-production build, so a real deployment cannot open it.
ALETHIA_SANDBOX=1
ALETHIA_LICENSE_ACTIVE=false
# Pinned, as prod pins it: unset means auto, a mode no real deployment runs (#6158).
ALETHIA_EDITION=$edition
ALETHIA_RUNNER_OPERATOR=self
PORT=$cport
ENV
}

# Which keys of the template carry a MINTED value — derived by rendering it with a sentinel in
# every generated slot, not kept as a second list beside it. A hand-written list would go stale
# the first time a secret is added to the template, and the cost of that staleness is exactly the
# wrong one: a new secret classified as static gets appended to every LIVE env by the next env:up.
dotenv_secret_keys() {
  local m=@ALETHIA-MINTED@
  dotenv_template s 3100 8400 db https://x "$m" "$m" "$m" "$m" "$m" "$m" "$m" "$m" |
    sed -n "s/^\([A-Za-z_][A-Za-z0-9_]*\)=.*$m.*/\1/p"
}

# Every key the template writes — what env:status holds each env's .env against.
dotenv_required_keys() {
  dotenv_template s 3100 8400 db https://x a b c d e f g h |
    sed -n 's/^\([A-Za-z_][A-Za-z0-9_]*\)=.*/\1/p'
}

# RUNS ON THE BOX, shipped as text by mint_env. POSIX sh on purpose: it must not care which shell
# root's login shell is. stdin: the freshly rendered .env. Args: <file> <''|fresh> <secret key>...
#
# A missing file gets the whole render — the original write-once behaviour, unchanged. An EXISTING
# file is never rewritten: a key it lacks is APPENDED, and nothing it has is touched, so a value
# someone edited by hand, and every secret it was minted with, survive (#6111). The `dev` env
# predated ALETHIA_SANDBOX=1 (#2958), so its sign-in codes went nowhere and nothing was red.
#
# A missing SECRET is the exception, and is refused (status 3) rather than minted — unless the
# caller passed `fresh`, i.e. this env's database is about to be dropped, so no state on it can
# have been written under a different value. Stdout is key names only (`added: …`,
# `secret-missing: …`); a value is never printed.
dotenv_reconcile() {
  _f="$1"
  _fresh="$2"
  shift 2
  if [ ! -f "$_f" ]; then
    cat >"$_f"
    return
  fi
  _new="$(cat)"
  _add=""
  _secret=""
  for _k in $(printf '%s\n' "$_new" | sed -n 's/^\([A-Za-z_][A-Za-z0-9_]*\)=.*/\1/p'); do
    grep -Eq "^(export[[:space:]]+)?$_k=" "$_f" && continue
    _is_secret=""
    for _s in "$@"; do
      [ "$_s" = "$_k" ] && _is_secret=1
    done
    if [ -n "$_is_secret" ] && [ "$_fresh" != fresh ]; then
      _secret="$_secret $_k"
    else
      _add="$_add $_k"
    fi
  done
  if [ -n "$_add" ]; then
    # A file that does not end in a newline would glue the first appended key onto its last line.
    [ -z "$(tail -c1 "$_f")" ] || echo >>"$_f"
    echo "# Added by scripts/env.sh env:up $(date -u +%Y-%m-%dT%H:%M:%SZ): keys introduced after this env was minted." >>"$_f"
    for _k in $_add; do
      printf '%s\n' "$_new" | grep -m1 "^$_k=" >>"$_f"
    done
    echo "added:$_add"
  fi
  if [ -n "$_secret" ]; then
    echo "secret-missing:$_secret"
    return 3
  fi
  return 0
}

# RUNS ON THE BOX, shipped as text. POSIX sh. Which edition a .env pins, as ONE word:
# enterprise | community | auto | unset | other | no-file. A value outside the three the console
# accepts is `other`, so an arbitrary string never crosses the wire.
#
# It reads the pin EXACTLY as scripts/box/env-mode.sh's scope_probe + scope_verdict do — the last
# `^ALETHIA_EDITION=` line, CRs dropped, outer whitespace trimmed, ONE pair of matching quotes
# removed — and the self-test holds the two readers to the same answer on every fixture. Two
# readers that normalise differently would print a `scope` and an `edition` row that disagree
# about the same line, and the MISMATCH this feeds would be a disagreement between two parsers
# rather than between the .env and the console. Where scope_probe is narrower than the console
# (an `export ` prefix), this is narrower with it, and the fix belongs in both at once.
dotenv_edition() {
  [ -f "$1" ] || {
    echo no-file
    return 0
  }
  grep -Eq '^ALETHIA_EDITION=' "$1" || {
    echo unset
    return 0
  }
  _e="$(grep -E '^ALETHIA_EDITION=' "$1" | tail -n 1 | cut -d= -f2- | tr -d '\r' |
    sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')"
  case "$_e" in
  \"*\" | \'*\')
    _e="${_e#?}"
    _e="${_e%?}"
    ;;
  esac
  case "$_e" in
  "") echo auto ;;
  enterprise | community | auto) echo "$_e" ;;
  *) echo other ;;
  esac
}

cmd_down() {
  local slug_
  slug_="$(slug)"
  ssh_box "tmux kill-session -t 'alethia-$slug_' 2>/dev/null || true
           docker rm -f 'alethia-seaweed-$slug_' >/dev/null 2>&1 || true
           $REMOTE/bin/env-registry.sh release '$slug_'
           $REMOTE/bin/env-tunnel.sh >/dev/null 2>&1 || true"
  echo "✓ released '$slug_' (its database is kept — env:up --fresh drops it)"
}

# The same hash scripts/box/env-mode.sh computes, for YOUR working tree (#2812).
#
# BSD stat here, GNU find -printf there, and both must agree exactly: paths relative to the repo
# root, size, and mtime in WHOLE SECONDS. rsync -a preserves size and mtime, so an unchanged file
# hashes identically on both machines. Sub-second precision or an absolute path would differ for
# reasons unrelated to the code, and the check would cry wolf on every run.
tree_stamp() {
  (cd "$ROOT" && find apps packages -type f \
    \( -name '*.ts' -o -name '*.tsx' -o -name '*.css' -o -name '*.json' -o -name '*.mjs' \) \
    -not -path '*/node_modules/*' -not -path '*/.next/*' -print0 2>/dev/null |
    xargs -0 stat -f '%N %z %m' 2>/dev/null |
    LC_ALL=C sort | shasum -a 256 | cut -d' ' -f1)
}

# ── Is the page in my browser the code on my disk? ──
#
# The box is the only place anything visual can be checked, and the compile cache there can serve
# the PREVIOUS module while env:push and env:up both report success (#2812). env-mode.sh drops
# that cache whenever the pushed tree changed, so this should always agree — this is how you
# CONFIRM it rather than assume it, before trusting a visual pass.
cmd_verify() {
  need jq
  local slug_ url served local_
  slug_="$(slug)"
  local cport
  cport="$(ssh_box "$REMOTE/bin/env-registry.sh list" | jq -r --arg s "$slug_" '.[$s].consolePort // empty')"
  [ -n "$cport" ] || die "no environment for '$slug_' — run: pnpm env:up"
  url="https://$(env_fqdn "$slug_" "$cport")"
  local_="$(tree_stamp)"
  served="$(curl -fsS --max-time 20 "$url/api/health?shallow=1" 2>/dev/null | jq -r '.build // empty')"
  if [ -z "$served" ]; then
    echo "$slug_ did not report a build — it may still be starting, or predate this check." >&2
    echo "    Bring it up again (pnpm env:up) and retry." >&2
    exit 1
  fi
  if [ "$served" = "$local_" ]; then
    echo "OK  $url is serving YOUR tree"
    echo "    tree: $local_"
    return 0
  fi
  echo "MISMATCH  $url is serving a different tree than the one on your disk." >&2
  echo "    yours:  $local_" >&2
  echo "    served: $served" >&2
  echo "" >&2
  echo "    Do not trust a visual check against that page — it is not your code." >&2
  echo "    Most often you simply edited after the last push. Fix it with:" >&2
  echo "        pnpm env:push && pnpm env:up" >&2
  exit 1
}

# ── WHAT A DEFECT SCOPE MEANS (#6166) ────────────────────────────────────────────
#
# env-mode.sh's scope_verdict gives ONE verdict word, DEFECT, to three different faults, so that
# every caller below refuses or flags both without learning a new word. They are not the same
# fault, and naming the second in the first one's words sent the operator after the wrong cause:
#   404 — the organization plugin is absent: the console is SERVING community entitlements.
#   5xx — only under a pinned ALETHIA_EDITION=enterprise (#6161): @alethia/ee did not load, and
#         lib/enterprise.ts refuses every call rather than fall back, sign-in included. It is
#         serving nothing that touches auth — calling it "COMMUNITY" was simply false.
#   5xx — under a pin the console REJECTS (#6171): ALETHIA_EDITION is not exactly community,
#         enterprise or auto, so parseAlethiaEdition throws on every call. No edition is loaded or
#         even attempted, and the cause is one line of the .env — not ee/dist, not the log.
# The probe already prints "<verdict> <status> <why>", and these key on the STATUS — the same
# thing scope_verdict and the boot's diagnostic key on — plus, for the two 5xx faults, the one
# phrase of the why that scope_verdict writes for an invalid pin and nowhere else: "is not a valid
# edition". The rest of the why is prose. They change WORDS only: which cases are refused is still
# decided by the verdict.

# The label env:status prints for a DEFECT. Shipped to the box as text (env_scopes), so it stays
# plain sh.
scope_defect_label() { # <probe line "<verdict> <status> <why>"> → COMMUNITY | EE-NOT-LOADED | INVALID-PIN
  _l="${1#* }"
  case "${_l%% *}:$_l" in
  5[0-9][0-9]:*"is not a valid edition"*) echo INVALID-PIN ;;
  5[0-9][0-9]:*) echo EE-NOT-LOADED ;;
  *) echo COMMUNITY ;;
  esac
}

# What the env IS, as a predicate: "'<slug>' <this>" and "…, but it <this>" both read. Takes the
# whole probe line so a caller can hand it whatever the probe said: a line that is not a DEFECT
# (a re-probe that no longer sees one) gets a headline that claims no cause.
scope_headline() { # <probe line "<verdict> <status> <why>"> → predicate
  local verdict="${1%% *}" rest status
  rest="${1#* }"
  status="${rest%% *}"
  if [ "$verdict" != DEFECT ]; then
    echo "came up in the wrong scope (a re-probe now reads: ${1:-no answer})"
    return
  fi
  case "$(scope_defect_label "$1")" in
  EE-NOT-LOADED) echo "cannot load the enterprise edition its .env pins — every auth call answers $status, sign-in included" ;;
  INVALID-PIN) echo "has an ALETHIA_EDITION pin the console rejects, so it runs no edition at all — every auth call answers $status, sign-in included" ;;
  *) echo "is serving COMMUNITY entitlements" ;;
  esac
}

# The remedy for that headline. The invalid pin's is the .env line itself: env:up appends a MISSING
# key and never rewrites a present one, so re-running it before the line is fixed changes nothing.
# The ee-load 5xx one leads with the LOG: env-mode.sh builds @alethia/ee
# before it boots and refuses to start without ee/dist, so at boot the likelier cause is a dist
# that is present and threw on load, and only the console log says what it threw. Then env:up,
# NOT env:push: loadEnterprise memoises a failed load for the life of the process, and env:push
# rebuilds ee/dist without restarting it. env:up restarts the console.
scope_remedy() { # <probe line> → the command(s) its owner runs
  case "${1%% *}:$(scope_defect_label "$1")" in
  DEFECT:INVALID-PIN) echo "fix the pin in that env's .env (community, enterprise or auto — exactly), then pnpm env:up" ;;
  DEFECT:EE-NOT-LOADED) echo "pnpm env:logs (the load error is there), then pnpm env:up to rebuild ee/dist and restart the console" ;;
  *) echo "pnpm env:up" ;;
  esac
}

# The probe, asked once, the way env:test asks it. Exits 0 with whatever came back (empty when the
# box did not answer) — the callers decide what an answer means. </dev/null because one caller,
# restore_live_envs, sits inside a `while read` loop, and ssh would swallow the rest of its input.
measure_scope() { # <slug> <console port> <attempts> <seconds per attempt>
  ssh_box "$REMOTE/bin/env-mode.sh --scope '$2' '$REMOTE/envs/$1/.env' $3 $4" </dev/null 2>/dev/null || true
}

# ── WHICH EDITION IS EACH ENV SERVING? ───────────────────────────────────────────
#
# `env:status` printed a URL, ports, an owner and a timestamp — everything about whether the
# process is up, and nothing about whether the product it is serving is the one you think.
# An env resolving COMMUNITY entitlements boots, serves and looks identical to a good one:
# a `team`/`active` subscription row is read correctly and the API still refuses
# invite-member with 403, because the paid `organizations` entitlement is not there to
# grant. That difference is invisible until something asks for a paid entitlement and reads
# the refusal carefully, which is how it survived until a Playwright spec did (#3732).
#
# So it is printed, for every env, on the command people already run. Measured against the
# RUNNING console on loopback — not inferred from ee/dist being on disk, because those two
# came apart: dist was present and correct while the console served community anyway
# (ALETHIA_EDITION had leaked in from another env through the tmux server's environment).
#
# THE SAME PROBE, not a second copy of it: `env-mode.sh --scope` is the one discriminator,
# and it is the one env:up boots against and env:test gates on. A reimplementation here is
# how a fix lands in one of three places — which is exactly what happened to the
# `|| echo 000` capture bug this call site used to carry.
#
# WHAT IT COSTS, because this is the cheap "who holds what" command and it now POSTs into
# every running console: the route writes nothing (better-auth refuses the empty body before
# any row exists), and the only expensive part — `next dev` compiling /api/auth/* on its
# first request — is paid ONCE PER CONSOLE, by the boot probe in env-mode.sh, before
# env:status ever asks. So the budget here is deliberately smaller than the boot's: the route
# is warm, and a console that is DOWN answers instantly with connection-refused rather than
# spending the timeout. Two tries at 10s only ever elapse against a console that is alive
# and busy.
#
# ONE ssh for all envs, and every branch prints something: a `?` from an env that did not
# answer must not read the same as an env that answered "enterprise" — a probe whose failure
# branch is indistinguishable from its success branch is not a check.
env_scopes() { # → lines of "<slug> <verdict>"
  local pairs script s p
  pairs="$(ssh_box "$REMOTE/bin/env-registry.sh list" 2>/dev/null |
    jq -r 'to_entries[] | "\(.key) \(.value.consolePort)"' 2>/dev/null)" || return 0
  [ -n "$pairs" ] || return 0

  # The probe body is built here and the slug/port pairs are appended as CALLS, rather than
  # piped to it: `bash -s` already owns ssh's stdin, so a loop reading pairs from stdin on the
  # far side would read the script itself.
  #
  # `?-stale-script` is its own answer and not folded into `?-no-answer`: scripts/box/ ships from
  # the main checkout and drifts (see the SEED_REQUEST handshake in cmd_up), so a box running
  # an env-mode.sh that predates --scope must say THAT rather than accuse a healthy console of
  # not answering.
  #
  # It is ASKED, not inferred from the failure. A catch-all `*) ?-stale-script` labelled every
  # unparsable answer a drifted checkout — an absent or non-executable bin/env-mode.sh, a
  # permission error, a future bug in scope_probe itself — and sent the operator to
  # `git pull --ff-only` on a checkout that is already current, which is the mistake cmd_up's
  # own handshake is written against ("reading a failure as an ABSENCE is how a guard names the
  # wrong cause"). So the shipped script is asked ONCE, in the same round trip, whether it
  # carries the probe, and the three causes get three labels: `?-stale-script` only when the
  # file was read and the probe is not in it, `?-no-probe` when it could not be read at all,
  # and `?-probe-failed-rcN` when the probe IS there and still did not produce a verdict —
  # the one case that is a defect in this code rather than in the box.
  script="$(declare -f scope_defect_label)"'
mode="'"$REMOTE"'/bin/env-mode.sh"
sup=0
grep -q scope_probe "$mode" >/dev/null 2>&1 || sup=$?
probe() {
  s="$1"; p="$2"
  case "$sup" in
    0) ;;
    1) echo "$s ?-stale-script"; return ;;
    *) echo "$s ?-no-probe"; return ;;
  esac
  rc=0
  v=$("$mode" --scope "$p" "'"$REMOTE"'/envs/$s/.env" 2 10 2>/dev/null) || rc=$?
  set -- $v
  case "${1:-}" in
    enterprise) echo "$s enterprise" ;;
    community)  echo "$s community-pinned" ;;
    DEFECT)     echo "$s $(scope_defect_label "$v")" ;;
    unknown)
      case "${2:-000}" in
        000|"")
          # A console that is DOWN and a registration that was never STARTED answer a probe
          # identically — connection-refused, 000 — and they want completely different words.
          # `?-no-answer` reads as "possibly slow, try again"; the second case is "this env is
          # not running at all, and it is holding one of the cap slots for nothing".
          #
          # ASKED, not inferred, for the same reason `?-stale-script` is asked rather than
          # deduced from an unparsable answer: the session question has its own answer and a
          # catch-all would send someone to restart a console that is merely busy.
          if tmux has-session -t "alethia-$s" >/dev/null 2>&1; then
            echo "$s ?-no-answer"
          else
            echo "$s ?-not-running"
          fi ;;
        *)      echo "$s ?-http-${2}" ;;
      esac ;;
    *)          echo "$s ?-probe-failed-rc$rc" ;;
  esac
}'
  while read -r s p; do
    [ -n "$s" ] || continue
    script="$script
probe '$s' '$p'"
  done <<<"$pairs"
  ssh_box "$script" 2>/dev/null || true
}

# → lines of "<slug> <gap> <edition>", one round trip for every env (#6111). <gap> is ok |
# missing:K1,K2 | no-file. Held against dotenv_required_keys — the template itself — so a key
# added to the template is checked here from the same commit, with no list to update. Key NAMES
# only cross the wire; the check is grep -q, so no value is read back. The one exception is
# <edition> (#6158), and it is not a value either: dotenv_edition reduces it to one of six words.
env_dotenv_gaps() {
  local slugs keys script s
  slugs="$(ssh_box "$REMOTE/bin/env-registry.sh list" 2>/dev/null | jq -r 'keys[]' 2>/dev/null)" || return 0
  [ -n "$slugs" ] || return 0
  keys="$(dotenv_required_keys | tr '\n' ' ')"
  script="$(declare -f dotenv_edition)"'
gap() {
  f="'"$REMOTE"'/envs/$1/.env"
  [ -f "$f" ] || { echo "$1 no-file no-file"; return; }
  m=""
  for k in '"$keys"'; do
    grep -Eq "^(export[[:space:]]+)?$k=" "$f" || m="$m${m:+,}$k"
  done
  if [ -n "$m" ]; then echo "$1 missing:$m $(dotenv_edition "$f")"; else echo "$1 ok $(dotenv_edition "$f")"; fi
}'
  while read -r s; do
    [ -n "$s" ] || continue
    script="$script
gap '$s'"
  done <<<"$slugs"
  # shellcheck disable=SC2029
  ssh_box "$script" 2>/dev/null || true
}

# The `edition` row of env:status (#6158): the edition the .env PINS, held against the scope the
# running console was MEASURED serving (env_scopes). <pin from dotenv_edition> <scope verdict>.
# Two answers that each look fine alone — "pinned community" and "serving enterprise" — are a
# defect together: whatever the console runs, it is not what its .env asked for (the #3732 tmux
# leak was exactly that shape). An unpinned env is flagged too: `auto` is a mode prod never runs.
edition_row() {
  local pin="$1" scope="$2" served
  case "$pin" in
  "") echo "?-not-checked"; return ;;
  no-file) echo "?-no-.env"; return ;;
  # Two remedies, because only one of these is a MISSING key: env:up appends an absent line and
  # never rewrites a present one, so for a literal `auto` (or empty) re-running it changes nothing.
  unset) echo "⚠ UNPINNED (unset) — prod pins enterprise; run pnpm env:up on that branch"; return ;;
  auto) echo "⚠ UNPINNED (auto) — env:up never rewrites a present line: set it in that env's .env, or pnpm env:down && pnpm env:up"; return ;;
  other) echo "⚠ ALETHIA_EDITION is not community, enterprise or auto — fix that env's .env"; return ;;
  esac
  case "$scope" in
  enterprise) served=enterprise ;;
  community-pinned | COMMUNITY) served=community ;;
  # MEASURED, so not "not compared" — but it is not an edition being served either: the console
  # is pinned to enterprise and cannot load it (#6166), which the scope row already names.
  EE-NOT-LOADED) echo "⚠ pinned $pin, but the console cannot load the enterprise edition — see the scope row"; return ;;
  *) echo "$pin (pinned) — not compared: the scope was not measured"; return ;;
  esac
  if [ "$pin" = "$served" ]; then
    echo "$pin (pinned, matches scope)"
  else
    echo "⚠ MISMATCH pinned $pin, console serving $served — run pnpm env:up on that branch"
  fi
}

# One "<slug>\t<edition row>" line per env, from the env_scopes and env_dotenv_gaps outputs.
edition_rows() { # <scopes> <gaps>
  local scopes="$1" gaps="$2" s pin scope
  while read -r s _ pin; do
    [ -n "$s" ] || continue
    scope="$(printf '%s\n' "$scopes" | awk -v s="$s" '$1 == s { print $2; exit }')"
    printf '%s\t%s\n' "$s" "$(edition_row "$pin" "$scope")"
  done <<<"$gaps"
}

cmd_status() {
  need jq
  local ip domain
  ip="$(box_ip)"
  if [ -z "$ip" ] || ! hc server describe "$SERVER_NAME" >/dev/null 2>&1; then
    echo "box:  down (reaped or never created) — pnpm env:box"
    return 0
  fi
  domain="$(env_domain)"

  local type created
  type="$(hc server describe "$SERVER_NAME" -o json 2>/dev/null | jq -r '.server_type.name // "?"')"
  created="$(hc server describe "$SERVER_NAME" -o json 2>/dev/null | jq -r '.created // empty')"
  echo "box:  up   $ip   $type   since ${created:-?}"
  echo "envs: (cap from infra/sandbox env_cap)"
  # The scope is asked of every env in one round trip, before the listing renders, and joined
  # in by slug. An env missing from `scopes` prints `?` rather than nothing: a blank line
  # there would read as "fine", which is the exact failure this is here to stop.
  local scopes gaps editions
  scopes="$(env_scopes)"
  gaps="$(env_dotenv_gaps)"
  editions="$(edition_rows "$scopes" "$gaps")"
  # `owner` is now an INSTANCE, not a machine — so this can finally say which one is you.
  # It is the same string env:reap compares, printed verbatim: a status line that renders a
  # prettier form of the value the guard tests is a second source of truth waiting to drift.
  ssh_box "$REMOTE/bin/env-registry.sh list" |
    jq -r --arg d "$domain" --arg scopes "$scopes" --arg gaps "$gaps" --arg eds "$editions" --arg me "$(env_owner)" '
      ($scopes | split("\n") | map(select(length > 0) | split(" ") | {key: .[0], value: .[1]}) | from_entries) as $sc |
      ($gaps | split("\n") | map(select(length > 0) | split(" ") | {key: .[0], value: .[1]}) | from_entries) as $gp |
      ($eds | split("\n") | map(select(length > 0) | split("\t") | {key: .[0], value: .[1]}) | from_entries) as $ed |
      to_entries[] |
      "  \(.key)\n    url     https://\(if .key == "dev" then $d else "env" + (((.value.consolePort - 3000) / 100) | tostring) + "-" + $d end)\n    ports   console :\(.value.consolePort)  storage :\(.value.storagePort)\n    scope   \($sc[.key] // "?-not-probed")\n    edition \($ed[.key] // "?-not-checked")\n    .env    \(($gp[.key] // "?-not-checked") | if startswith("missing:") then "⚠ MISSING " + (.[8:] | gsub(","; " ")) + " — run pnpm env:up on that branch" elif . == "no-file" then "⚠ NO .env — run pnpm env:up on that branch" else . end)\n    owner   \(.value.owner)\(if .value.owner == $me then "   ← you" else "" end)   last seen \(.value.lastSeen)"'
  cat <<'NOTE'

  Scope: which EDITION that env's console is serving, measured against the running process
  — not inferred from ee/dist being on disk, because those two have come apart. `enterprise`
  is what production and CI run and what any org-scoped check must be read against.
  `COMMUNITY` (capitalised because it is almost never what you wanted) means the console
  resolved the community entitlement baseline: a team/active subscription row on that env is
  still refused with 403 upgrade_required, so EVERY enterprise-scoped verification on it is
  vacuous. Fix it with `pnpm env:up`; `community-pinned` means that env's .env asked for it.
  `EE-NOT-LOADED` is a different fault: the .env pins enterprise, @alethia/ee did not load,
  and the console answers 5xx to every auth call, sign-in included — it is serving no edition
  at all. Read `pnpm env:logs` for the load error, then `pnpm env:up` (which restarts it).
  `INVALID-PIN` is the same outage with a simpler cause: the .env's ALETHIA_EDITION is not
  exactly community, enterprise or auto, so the console rejects it on every call. Fix the pin
  in that env's .env, then `pnpm env:up` (which never rewrites a line that is already there).
  A leading `?` is the absence of an answer, never a verdict, and each one names the cause it
  actually measured: `?-no-answer` (the console did not respond, but its tmux session is there
  — it is up and busy, or wedged), `?-not-running` (there is NO session behind this
  registration: it is not slow, it is absent, and it is holding one of the cap slots for
  nothing — see RECLAIMING below), `?-http-NNN` (it answered,
  but not usefully), `?-stale-script` (the box's env-mode.sh was read and predates the probe —
  `git -C <main checkout> pull --ff-only`, then any `pnpm env:up` re-ships it), `?-no-probe`
  (that script could not be read at all — the box is broken, not the checkout stale) and
  `?-probe-failed-rcN` (the probe is on the box and exited N without producing a verdict; N is
  the lead — 126/127 mean the file is not runnable and any `pnpm env:up` re-ships it, anything
  else is a defect in the probe rather than in the box).

  .env: whether that env's box-side .env carries every key scripts/env.sh mints today. An env
  minted before a key existed never got it, and nothing went red (#6111 — `dev` lacked
  ALETHIA_SANDBOX=1, so its sign-in codes went nowhere). `pnpm env:up` on that branch appends
  the missing non-secret keys; a missing SECRET makes it refuse and name `--fresh`.

  Edition: the ALETHIA_EDITION that env's .env PINS, held against the scope above (#6158).
  Prod pins `enterprise`; so does every env:up, and `env:up --community` pins the community
  build into a new env or an existing unpinned one. `UNPINNED` means the .env leaves it to
  `auto`, a mode no real deployment runs: `(unset)` has no line, and `pnpm env:up` on that
  branch adds one; `(auto)` HAS a line, which env:up never rewrites — edit that env's .env, or
  `pnpm env:down && pnpm env:up`. `MISMATCH` means the console is serving a
  different edition than its .env asked for, so something other than the .env decided it (an
  ALETHIA_EDITION leaked through the tmux server's environment did, in #3732); restart it with
  `pnpm env:up`. When the scope carries a `?` the two are not compared, and the row says so.

  Reclaiming a `?-not-running` env: there is no non-destructive path today. `pnpm env:down`
  is the only way to free the slot and it DESTROYS that env's database and storage, so this
  command names the state and stops there rather than reclaiming anything for you. A stale
  `lastSeen` is weak evidence that nobody wants an env — check `pnpm wt:who` for a live holder
  of that branch first, and ask in the channel if there is one. What the label buys you is
  that you no longer have to infer any of this from a timestamp.

  Sign-in: OAuth redirect URIs cannot be wildcarded, so social sign-in and the Stripe
  test webhook only work on the PRIMARY env. Branch envs are email-OTP only — the code
  is printed in `pnpm env:logs`, because no SES credential is copied to the box.
NOTE
}

cmd_logs() { ssh_box "tail -n 200 -f /var/log/alethia-$(slug).log"; }

cmd_open() {
  local domain slug_ url
  slug_="$(slug)"
  cport="$(ssh_box "$REMOTE/bin/env-registry.sh list" | jq -r --arg s "$slug_" '.[$s].consolePort // empty')"
  [ -n "$cport" ] || die "no environment for '$slug_' — run: pnpm env:up"
  url="https://$(env_fqdn "$slug_" "$cport")"
  echo "$url"
  command -v open >/dev/null 2>&1 && open "$url"
}

cmd_ssh() {
  local ip
  ip="$(require_box)"
  echo "→ $SERVER_NAME  ($ip).  Attach to an env:  tmux attach -t alethia-<slug>"
  ssh -o StrictHostKeyChecking=accept-new -t "root@$ip" "cd $REMOTE/envs/$(slug) 2>/dev/null; exec bash -l"
}

# vitest_workers derives a worker cap for the console suite FROM AVAILABLE MEMORY, on the box, at
# the moment the suite is about to run.
#
# WHY THIS IS NOT A CONSTANT, AND NOT DERIVED FROM vCPU. Vitest defaults to one worker per vCPU —
# eight on this cpx42 — and each console worker measured ~2.7 GB resident. That is ~21 GB of demand
# on a 15 GB box which is ALSO holding an environment (next-server, seaweed, the shared postgres and
# openfga) and sometimes a kind cluster. On 2026-08-29 that combination took the box to load 380
# with 0 MB available for the better part of two hours: ssh timed out during banner exchange, docker
# and kind stopped answering entirely, and `env1-dev` — the integration environment every other
# session resolves against — served HTTP 000 for 30 s at a time.
#
# `next-server` NEVER DIED. Same pid throughout, answering 127.0.0.1:3100 in 12.4 s instead of 0.2 s.
# So nothing restarted it and no health check fired: the failure mode of an over-committed box is a
# environment that TIMES OUT, not one that exits, which is why sizing this correctly matters more
# than any recovery would.
#
# AVAILABLE, not total. Sizing against 15 GB total is exactly what makes eight workers look
# survivable — right up until an env is resident. `free -m`'s `available` column already accounts
# for reclaimable page cache, so it is the number that answers "how much can this run actually
# have". 2 GB is left aside for everything the suite itself is not.
#
# Clamped to at least 1 (a run that cannot fit still has to happen — slowly beats not at all) and at
# most nproc (more workers than cores buys nothing).
vitest_workers() {
  ssh_box 'avail=$(free -m | awk "/^Mem:/ {print \$7}"); cpus=$(nproc 2>/dev/null || echo 2); \
           w=$(( (avail - 2048) / 2700 )); \
           [ "$w" -lt 1 ] && w=1; [ "$w" -gt "$cpus" ] && w=$cpus; \
           echo "$w avail=${avail}MiB cpus=$cpus"'
}

# The suite-reap trap that keeps a stopped `env:check` from stranding its remote workers on the
# shared box (#4343) lives in scripts/lib/env-suite-reap.sh, sourced at the top of this file. The
# short version, because the call sites below depend on it: suite_arm sets $_suite_tag and traps
# INT/TERM/EXIT; the caller exports that tag into the remote command AFTER any step whose state is
# box-global (apt, a package install); a run that ENDS — green or red — must reach suite_disarm.
# Worktrees are de-hydrated (no node_modules), so the checks that used to run locally
# run here. The box already has the install warm from env:up.
cmd_check() {
  local slug_ sizing workers rc=0
  slug_="$(slug)"
  push_tree
  # push_tree's --delete does not remove ee/dist any more, but it is still only ever a build
  # artefact of this box, and the console suite MEASURES the scope it resolves: without it
  # lib/auth/scope.ts falls back to `{ orgId: userId }` and org-scoped assertions go vacuous
  # rather than red. ci.yml builds it before its suites for exactly this reason (#3732).
  #
  # NO LIVE SCOPE PROBE HERE, unlike cmd_test, and the asymmetry is the point rather than an
  # omission: this suite does not drive the running console. vitest resolves @alethia/ee in
  # its own process, over ssh, out of the tree that was just pushed — so ee/dist on disk IS
  # the question, and the running console's answer would be about a process no assertion in
  # this run touches. The tmux server's environment cannot reach it either: ssh_box runs the
  # suite directly, not through a tmux session.
  build_ee
  # Measured on the box, not assumed here: another session's env may have landed since this one
  # started, and the right cap then is a different number.
  sizing="$(vitest_workers)"
  workers="${sizing%% *}"
  echo "→ console suite with --maxWorkers=$workers  (${sizing#* })  — the box is SHARED; vitest's"
  echo "  default of one worker per vCPU is ~2.7GiB each and has OOM'd this box before."
  # BOTH BOUNDS, and this is not belt-and-braces. Passing --maxWorkers alone dies with
  #   RangeError: options.minThreads and options.maxThreads must not conflict
  # because the pool's minimum comes from the default (vCPU-derived) while the maximum comes from
  # the flag, and a max below that minimum is rejected. Measured, not reasoned: `--maxWorkers=1`
  # alone fails on this repo's console config; with `--minWorkers=1` the same run passes.
  suite_arm "$slug_"
  # THE TAG STARTS AFTER `pnpm install`, and the ordering is the safety property rather than a
  # detail: everything after the export inherits it and is in the blast radius of the reap. An
  # install killed halfway leaves a partial node_modules and a store this box shares with every
  # other env; the workers this exists to stop are all downstream of it anyway.
  ssh_box "cd $REMOTE/envs/$slug_ && pnpm install --frozen-lockfile >/dev/null && \
           export ALETHIA_SUITE_TAG='$_suite_tag' && \
           pnpm -C apps/console run check-types && pnpm -C apps/console run lint && \
           pnpm -C apps/console run test -- --maxWorkers=$workers --minWorkers=$workers" || rc=$?
  # The rc is taken by hand rather than left to `set -e`: a red suite has already ENDED on the
  # box, so it must reach suite_disarm and not the reap. Only a run that never got here — a
  # Ctrl-C, a TERM, a supersede — is one with something left to stop.
  suite_disarm
  return "$rc"
}

# Browser tests, on the box. This is what the box is FOR — the Mac cannot run them.
#
# WHY ON THE BOX AND NOT FROM HERE, pointed at the tunnel: sign-in scrapes the one-time
# code out of the console's stdout (apps/console/e2e/helpers/otp.ts reads DEV_CONSOLE_LOG
# as a LOCAL file). That log only exists on the box, at /var/log/alethia-<slug>.log. No
# amount of pointing E2E_BASE_URL at the public URL fixes that — the Playwright process
# has to be able to read the file, so it has to be the same machine.
#
# The recipe mirrors the one CI already proves (.github/workflows/ci.yml, e2e-browser):
# install -> migrate -> browsers -> non-vacuity guard -> run -> collect artifacts. The box
# already has the first two warm from env:up.
cmd_test() {
  need jq
  local slug_ cport domain fqdn proj=""
  slug_="$(slug)"

  cport="$(ssh_box "$REMOTE/bin/env-registry.sh list" | jq -r --arg s "$slug_" '.[$s].consolePort // empty')"
  [ -n "$cport" ] || die "no environment for '$slug_' — run: pnpm env:up"
  fqdn="$(env_fqdn "$slug_" "$cport")"

  # Default to the project CI gates on. Anything else is opt-in and named.
  proj="${1:---project=hero}"

  push_tree
  # THE ONE THIS WAS FOUND ON (#3732). A browser suite is driven against the RUNNING console,
  # and this push used to delete ee/dist out from under it moments before the run started —
  # so the audit that asked for a paid entitlement got 403 upgrade_required from an env whose
  # billing row was correct, and read as a product defect. Build it back before anything is
  # driven, exactly as ci.yml's e2e jobs do.
  build_ee

  # …AND THEN ASK THE CONSOLE, because those are two different questions and this is the
  # command #3632 hit the difference on. `build_ee` proves ee/dist/index.js is on the box;
  # it does not prove the RUNNING console loaded it, and the whole finding behind this change
  # is that dist was present and correct while the console served community anyway. env:up
  # and env:status both measure the process; until now env:test still inferred from the file.
  #
  # AFTER build_ee, deliberately: push_tree runs before it and the push is what triggers the
  # recompile, so the window in which a recompile can land before the new dist is written
  # closes here — the probe is what observes which side of it this console ended up on.
  #
  # REFUSED, not warned. A browser suite against a community console does not fail, it goes
  # VACUOUS: every paid-entitlement assertion gets a correct 403 upgrade_required and the
  # report reads as a product defect. `unknown` stays a warning for the same reason the boot
  # does not refuse on it — an unanswered probe is not a verdict either way.
  local scope_ verdict_
  scope_="$(measure_scope "$slug_" "$cport" 3 30)"
  verdict_="${scope_%% *}"
  case "$verdict_" in
  enterprise) ;;
  community)
    echo "⚠ '$slug_' is PINNED to the community build (ALETHIA_EDITION=community): every" >&2
    echo "  enterprise-scoped spec in this run will be vacuous, not passing." >&2
    ;;
  DEFECT)
    # The headline and the remedy name the actual fault (#6166): a 404 is a console serving
    # community entitlements, a 5xx under the enterprise pin is one that cannot sign anyone in.
    # Both are refused — the verdict decides that, not the words.
    case "$(scope_defect_label "$scope_")" in
    INVALID-PIN)
      die "'$slug_' $(scope_headline "$scope_") — ${scope_#* * }
  Every spec that signs in would fail on authentication rather than on what it tests. Fix the
  env first:  $(scope_remedy "$scope_")"
      ;;
    EE-NOT-LOADED)
      die "'$slug_' $(scope_headline "$scope_") — ${scope_#* * }
  Every spec that signs in would fail on authentication rather than on what it tests. Fix the
  env first:  $(scope_remedy "$scope_")"
      ;;
    *)
      die "'$slug_' $(scope_headline "$scope_") — ${scope_#* * }
  A team/active subscription row on it is still refused with 403 upgrade_required, so every
  enterprise-scoped spec would pass vacuously or fail for the wrong reason. Fix the env
  first:  $(scope_remedy "$scope_")"
      ;;
    esac
    ;;
  *)
    echo "⚠ could not measure which edition '$slug_' is serving: ${scope_:-no answer from the box}" >&2
    echo "  The run continues — read an entitlement failure with that in mind." >&2
    ;;
  esac

  # `playwright install --with-deps` needs root apt for ~16 shared libs (libnss3, libgbm1,
  # libasound2t64 ...) that cloud-init does not carry. We ssh as root, so this just works;
  # browsers cache in ~/.cache/ms-playwright, which the snapshot preserves, so it is a
  # first-run cost only.
  #
  # CI is deliberately UNSET: playwright.config.ts sets `reuseExistingServer: !isCI`, so
  # CI=1 would make Playwright boot its OWN server and fight the running env for the port.
  #
  # E2E_BASE_URL is the HTTPS tunnel URL, not localhost: the minted .env sets
  # BETTER_AUTH_URL to that hostname and Better Auth trusts only that origin, so a plain
  # http://localhost origin is rejected before any test can sign in.
  #
  # The --list guard is CI's: a testMatch drift that matches zero tests otherwise "passes".
  echo "→ browser tests for '$slug_' on the box  ($proj → https://$fqdn)"
  # Same shape, same defect, same fix as cmd_check: a Playwright run abandoned mid-flight
  # leaves browsers and workers behind on a box nothing reaps. suite_disarm comes FIRST in
  # the failure branch — that branch ends in `exit 1`, so the EXIT trap would otherwise fire
  # a reap on a run that has already finished, in the middle of pulling its artefacts back.
  #
  # THE TAG STARTS AFTER BOTH INSTALLS, and here that is not a preference. The line above runs
  # `playwright install --with-deps`, which is apt/dpkg as root — see the comment above about the
  # ~16 shared libs it pulls. Tagging it would put a Ctrl-C during a first-run browser install one
  # TERM-then-KILL away from a dpkg database left mid-transaction, needing `dpkg --configure -a`
  # before ANY other env or engineer on this shared box could install anything. That is this
  # issue's own failure mode — my process, box-global state — through a different door.
  suite_arm "$slug_"
  ssh_box "set -e
    cd $REMOTE/envs/$slug_
    pnpm install --frozen-lockfile >/dev/null
    pnpm -F console exec playwright install --with-deps chromium >/dev/null
    export ALETHIA_SUITE_TAG='$_suite_tag'
    export DEV_CONSOLE_LOG=/var/log/alethia-$slug_.log
    export E2E_BASE_URL=https://$fqdn
    unset CI
    list=\$(pnpm -F console exec playwright test $proj --list 2>&1) || { echo \"\$list\"; exit 1; }
    echo \"\$list\" | grep -qE 'Total: [1-9][0-9]* test' || {
      echo '✗ that project matched 0 tests — testMatch drift, not a pass.' >&2; exit 1; }
    pnpm -F console exec playwright test $proj" || {
    suite_disarm
    echo "" >&2
    echo "✗ tests failed — pulling the report and traces back anyway." >&2
    fetch_artifacts "$slug_"
    restart_env_console "$slug_"
    exit 1
  }
  suite_disarm

  fetch_artifacts "$slug_"
  restart_env_console "$slug_"
}

# A dev-mode Next server that has served a Playwright run does not give the memory back.
# Measured on the box: an env sat at ~3 GB RSS before its first browser run and ~9 GB
# afterwards, and stayed there — while NODE_OPTIONS=--max-old-space-size=3072 was applied
# the whole time. The heap cap bounds V8's old space, not Turbopack's native memory or its
# workers, so it does not bound RSS at all.
#
# On a shared box that difference is three usable slots versus one, and it is the reason a
# smaller box could not host the very tests it exists to run. Restarting the console after
# a run costs one Next cold start and returns ~6 GB.
# RSS of everything running out of this env's tree. Resolved via /proc/<pid>/cwd, NOT by
# matching process args: a Next server's argv is literally "next-server (v16.2.12)" with no
# path in it, so an args grep silently matches nothing and reports 0.
env_rss_mb() { # <slug>
  ssh_box "tot=0
    for p in \$(pgrep -f next-server 2>/dev/null); do
      cwd=\$(readlink /proc/\$p/cwd 2>/dev/null)
      case \"\$cwd\" in */envs/$1/*|*/envs/$1) ;; *) continue ;; esac
      r=\$(awk '/VmRSS/{print \$2}' /proc/\$p/status 2>/dev/null)
      tot=\$((tot + \${r:-0}))
    done
    echo \$((tot / 1024))" 2>/dev/null || echo ""
}

restart_env_console() { # <slug>
  local slug_="$1" before after row cport sport db
  before="$(env_rss_mb "$slug_")"
  row="$(ssh_box "$REMOTE/bin/env-registry.sh list" 2>/dev/null | jq -c --arg s "$slug_" '.[$s] // empty')"
  [ -n "$row" ] || return 0
  cport="$(printf '%s' "$row" | jq -r .consolePort)"
  sport="$(printf '%s' "$row" | jq -r .storagePort)"
  db="$(printf '%s' "$row" | jq -r .database)"

  # `keep` (the 6th argument) for the same reason as restore_live_envs: this bounces a
  # console, it does not bring an env up. The empty default would resolve to a full
  # seed:demo on any env with no recorded mode — and here the boot's output is only surfaced
  # when it fails, so the only visible symptom would be a long pause.
  # CAPTURED, not discarded. The boot prints a diagnostic that names the fault — a missing
  # ee/dist, an ALETHIA_EDITION leaked into the tmux server, a seeder that threw — and
  # `>/dev/null 2>&1` threw all of it away and told the operator only that the console "did
  # not come back". The bounce itself is still non-fatal (the run it follows has already
  # happened), but the reason it failed has to survive.
  #
  # THE EXIT CODE IS READ, not just tested against 0. env-mode.sh exits 3 for "the console is
  # up, and it is in the wrong scope" (boot_rc there); making that case non-fatal
  # is what stops a restart from claiming a running console "did not come back", and reading
  # the 3 here is what stops the same case from printing a clean `console restarted` line and
  # discarding the diagnostic the boot just wrote. Those two halves were added together and
  # cancelled each other out until this branch.
  local out rc=0
  out="$(ssh_box "tmux kill-session -t 'alethia-$slug_' 2>/dev/null || true
           $REMOTE/bin/env-mode.sh '$slug_' '$cport' '$sport' '$db' '' 'keep'" 2>&1)" || rc=$?
  # 20, and it must stay LARGER than the scope diagnostic env-mode.sh prints: that block is
  # 16 lines and is followed by the `logs:` line, so a tail shorter than it decapitates the
  # `✗ … came up in COMMUNITY scope` headline and leaves the operator the supporting detail
  # with nothing saying what it supports.
  if [ "$rc" != 0 ]; then
    printf '%s\n' "$out" | tail -n 20 | sed 's/^/  │ /' >&2
  fi
  case "$rc" in
  0) ;;
  3)
    # Exit 3 is "up, in the wrong scope" for BOTH DEFECTs; the status says which (#6166). Asked
    # of the console again, the way env:test asks, rather than grepped out of the boot's prose.
    local scope_
    scope_="$(measure_scope "$slug_" "$cport" 2 10)"
    echo "  ⚠ the console is back, but it $(scope_headline "$scope_")." >&2
    echo "    No enterprise-scoped check against '$slug_' can be trusted until its OWNER runs" >&2
    echo "    $(scope_remedy "$scope_") from that branch's worktree." >&2
    ;;
  *)
    echo "  ⚠ console did not come back — pnpm env:up to restore it" >&2
    return 0
    ;;
  esac
  after="$(env_rss_mb "$slug_")"
  if [ -n "$before" ] && [ -n "$after" ]; then
    echo "  console restarted — ${before}MB → ${after}MB"
  else
    echo "  console restarted"
  fi
}

# Bring the report, screenshots and traces back. env.sh had no reverse path at all, so the
# only way to see a failure was to ssh in and read files by hand — which is exactly when
# you least want to. push_tree excludes both directories, so --delete never wipes them.
fetch_artifacts() { # <slug>
  local ip slug_="$1"
  ip="$(require_box)"
  mkdir -p "$ROOT/apps/console"
  rsync -az -e "ssh -o StrictHostKeyChecking=accept-new" \
    "root@$ip:$REMOTE/envs/$slug_/apps/console/playwright-report/" \
    "$ROOT/apps/console/playwright-report/" 2>/dev/null || true
  rsync -az -e "ssh -o StrictHostKeyChecking=accept-new" \
    "root@$ip:$REMOTE/envs/$slug_/apps/console/test-results/" \
    "$ROOT/apps/console/test-results/" 2>/dev/null || true
  echo "  report:  apps/console/playwright-report/index.html"
  echo "  traces:  apps/console/test-results/"

  # Snapshot storage is billed per GB and the box is snapshotted on every reap, so old
  # traces and 4K stills would quietly inflate the bill. Nothing else prunes them.
  ssh_box "find $REMOTE/envs/$slug_/apps/console/test-results -maxdepth 1 -mtime +3 -exec rm -rf {} + 2>/dev/null || true"
}

cmd_runner() {
  local slug_ cport
  slug_="$(slug)"
  cport="$(ssh_box "$REMOTE/bin/env-registry.sh list" | jq -r --arg s "$slug_" '.[$s].consolePort // empty')"
  [ -n "$cport" ] || die "no environment for '$slug_' — run: pnpm env:up"
  # MODE defaults to native. The box builds for its own architecture, and a runner IMAGE
  # BUILT here must never be mistaken for a fleet image — an arch mismatch is what churned
  # ~100 VMs in 8 hours once already. That argument is about building, not about running,
  # so MODE/CRED/RUNNERS/SLOTS/PROVIDERS are forwarded rather than pinned: MODE=docker with
  # a PULLED, already-published image is a legitimate way to run the shipped artifact
  # against this console. Never `REBUILD=1` here.
  #
  # CRED is load-bearing beyond credentials: dev-runner.sh derives the runner's OPERATOR
  # from it (bootstrap → managed, self → self), and the keyless AWS and GCP federation
  # branches only run when operator=managed. Leave it at bootstrap to exercise keyless.
  # go lives at /usr/local/go/bin, exposed by /etc/profile.d/go.sh — which only a LOGIN
  # shell sources. ssh_box runs a non-login, non-interactive shell, so native MODE's
  # `go build` died with "go: command not found" every time and no runner could ever be
  # built on the box. The path is the constant cloud-init installs to, not a guess:
  # infra/sandbox/templates/cloud-init.yaml.tftpl untars the toolchain into /usr/local.
  ssh_box "cd $REMOTE/envs/$slug_ && \
    PATH=\"/usr/local/go/bin:\$PATH\" \
    MODE='${MODE:-native}' CRED='${CRED:-bootstrap}' RUNNERS='${RUNNERS:-1}' \
    ${SLOTS:+SLOTS='$SLOTS'} ${PROVIDERS:+PROVIDERS='$PROVIDERS'} ${RUNNER_IMAGE:+RUNNER_IMAGE='$RUNNER_IMAGE'} \
    ALETHIA_WEB_ORIGIN=http://localhost:$cport bash scripts/dev-runner.sh"
}

# `env:reap --dry-run` — the decision, and nothing else. Writes nothing, needs no state file, and
# is the seam this guard was missing: before #3841 the only way to find out what the refusal would
# do was to reap something. ALETHIA_ENV_REGISTRY_FILE substitutes a fixture registry for the box's,
# and is honoured ONLY here — it can never influence a real reap (scripts/lib/env-reap-test.sh).
cmd_reap_dry_run() { # <include-mine 0|1>
  local reg rc=0
  if [ -n "${ALETHIA_ENV_REGISTRY_FILE:-}" ]; then
    echo "→ dry run against fixture registry ${ALETHIA_ENV_REGISTRY_FILE}"
    reg="$(cat "$ALETHIA_ENV_REGISTRY_FILE")"
  else
    box_exists || {
      echo "box already down — env:reap would do nothing."
      return 0
    }
    # NO ensure_ssh_allowlist here: the dry run mutates nothing, and a refresh is an apply. If SSH
    # is refused, reap_guard's empty-registry refusal names the IP mismatch and `pnpm env:allow-ip`.
    reg="$(read_registry)"
  fi
  echo "→ I am $(env_owner)"
  # reap_guard EXITS on a refusal, so the verdict reaches the caller as this script's exit
  # code (3 = someone else, 4 = my own env, 1 = unreadable). The rc dance is kept anyway: if
  # it is ever changed to return instead, the success line below must not print regardless.
  reap_guard "$reg" "$1" || rc=$?
  [ "$rc" = 0 ] || return "$rc"
  echo ""
  echo "✓ dry run: nobody is blocking. A real reap would snapshot and DELETE the box."
  echo "  (This answers the OWNERSHIP gate only — without --now a real reap also waits for"
  echo "   the box to be idle ${REAP_AFTER_MIN}m.)"
}

# Fold an idle report this tree can no longer produce into the one it can.
#
# #3922 fixed the PRODUCER: cmd_idle_minutes reports 0 for a registry with no rows instead of
# 999999, so an empty box is no longer maximally idle by construction. But `scripts/box/` ships
# to the box at PROVISION time, so a box created before that fix keeps running the old
# env-registry.sh and keeps answering 999999 until something re-ships it. The boxes the fix
# misses are therefore exactly the ones it was written for: a long-lived host nobody has run
# `env:up` against — which is the same thing as "a box that looks idle" (#4009).
#
# Normalising on ARRIVAL is what makes it retroactive, because the caller is always current
# even when the box is not.
#
# The answer stays a NUMBER, deliberately, and that is #3922's decision rather than a new one:
# the comparison below is `-lt`, and a word where a number is expected does not fail the
# comparison — it makes `[` exit 2, which reads as FALSE and falls through to the DESTROY path.
# Which is also why the catch-all is here: an ssh that returned nothing, or a truncated answer,
# used to reach `-lt` as a non-integer and reap the box. Absence is not idleness, so both fold
# to 0 — the same fail-safe answer, for the same reason, as the two branches in cmd_idle_minutes.
idle_normalise() { # <idle-report> → a non-negative integer; 0 means "cannot tell"
  case "$1" in
  999999) printf '0' ;;
  '' | *[!0-9]*) printf '0' ;;
  *) printf '%s' "$1" ;;
  esac
}

# What the reaper actually measured, in words. "Idle" is derived SOLELY from env lastSeen
# times, so on a box with no env rows there is nothing for it to have been idle FOR: the
# registry reports 0 minutes (fail-safe, scripts/box/env-registry.sh) and printing "most
# recent activity was 0m ago" about it is a claim nothing took a measurement for. That
# ambiguity is what turned #3922 into a traceback instead of a glance.
#
# <env-count> is best-effort and may be empty; an empty count falls back to the plain
# phrasing. Nothing may branch on it except a message.
idle_phrase() { # <idle-minutes> <env-count-or-empty>
  if [ "${2:-}" = "0" ]; then
    echo "no env activity is recorded — the registry holds no environments at all"
  else
    echo "most recent env activity was ${1}m ago"
  fi
}

# reap_flags: the parse alone, for the same reason as up_flags (#5504). Sets REAP_NOW,
# REAP_INCLUDE_MINE and REAP_DRY; dies on a bad flag.
REAP_NOW=""
REAP_INCLUDE_MINE=0
REAP_DRY=""
reap_flags() {
  local now="" include_mine=0 dry="" a
  for a in "$@"; do
    case "$a" in
    --now) now=1 ;;
    # "My own other env is running" is also a reason to stop and ask: reaping deletes the box
    # for everyone, this lane included. A lane that legitimately owns both says so here.
    --include-mine) include_mine=1 ;;
    --dry-run) dry=1 ;;
    # Refused, never ignored — an unrecognised flag that is silently dropped is how
    # `--include-mine` would look exactly like a reap that was never gated.
    *) usage_error "unknown flag '$a' — env:reap takes [--now] [--include-mine] [--dry-run]" ;;
    esac
  done
  REAP_NOW="$now"
  REAP_INCLUDE_MINE="$include_mine"
  REAP_DRY="$dry"
}

cmd_reap() {
  need jq
  local idle envs="" now="" include_mine=0 dry=""
  reap_flags "$@"
  now="$REAP_NOW"
  include_mine="$REAP_INCLUDE_MINE"
  dry="$REAP_DRY"

  # The dry run mutates nothing, so it does not need the state file and must work from a
  # worktree — which is where an agent asking "would this be safe?" actually is.
  if [ -n "$dry" ]; then
    cmd_reap_dry_run "$include_mine"
    return $?
  fi

  require_main_checkout "env:reap"
  box_exists || {
    echo "box already down — nothing billing but the IP (EUR 0.50/mo) and the snapshot."
    return 0
  }
  ensure_ssh_allowlist
  # 255 is ssh's own transport failure. It used to fold into idle=0 like any other empty answer, so
  # an unreachable box read as "most recent env activity was 0m ago" on every timer tick, for ever
  # (#5025). Unreachable is not idle and not busy: it is "cannot decide", so it refuses and says why.
  local idle_raw idle_rc=0
  idle_raw="$(ssh_box "$REMOTE/bin/env-registry.sh idle-minutes")" || idle_rc=$?
  if [ "$idle_rc" = 255 ]; then
    ssh_unreachable_hint
    die "cannot reach the box over SSH — not reaping (the env registry is the only evidence of who is using it)."
  fi
  idle="$(idle_normalise "$idle_raw")"
  # Row count, for the MESSAGES only — it is what lets them say "no activity recorded"
  # rather than "activity was 0m ago". Deliberately fail-soft: a failure leaves it empty
  # and the wording falls back. It must never reach a decision, only an echo.
  envs="$(read_registry | jq -r 'length' 2>/dev/null || true)"

  # --now is "I am finished for the day". The idle threshold assumes several people whose
  # runs must not be reaped out from under them; with one user it mostly means the box is
  # NEVER reaped — and an unreaped box is the entire cost problem, because Hetzner bills a
  # server for as long as it EXISTS, running or not.
  #
  # This runs BEFORE the ownership guard on purpose. The unattended timer calls reap without
  # --now every 30 minutes, and its common case is "too early": that has to stay a cheap
  # message and exit 0, not a refusal. Nothing is destroyed either way — the guard still runs
  # before any snapshot or destroy below.
  if [ -z "$now" ] && [ "$idle" -lt "$REAP_AFTER_MIN" ]; then
    echo "not reaping: $(idle_phrase "$idle" "$envs") (threshold ${REAP_AFTER_MIN}m)."
    echo "  Finished for the day?  pnpm env:reap --now"
    return 0
  fi

  reap_guard "$(read_registry)" "$include_mine"

  if [ -n "$now" ] && [ "$idle" -lt 30 ]; then
    if [ "$envs" = "0" ]; then
      # NOT "something was active 0m ago" — nothing was, because nothing was registered.
      # The warning still fires: an empty registry is exactly the case where whatever is
      # using the box is invisible to this command (#3922).
      echo "⚠ --now on a box with no registered environments. The registry cannot see what else"
      echo "  may be using it — reaping anyway; anything in flight dies with the box."
    else
      echo "⚠ --now, but something was active ${idle}m ago. Reaping anyway; a run in flight will die."
    fi
  fi

  # Snapshot storage is billed per GB, so what is on disk when you reap is what you pay
  # to keep. env:test prunes old traces for this reason.
  echo "→ snapshotting before delete ($(idle_phrase "$idle" "$envs"))"
  hc server create-image --type snapshot \
    --description "alethia-sandbox $(date -u +%Y-%m-%dT%H:%M:%SZ)" \
    --label "$SNAPSHOT_LABEL" "$SERVER_NAME" ||
    die "snapshot failed — NOT deleting the box."

  # Prune AFTER the new snapshot succeeded, never before: old snapshots deleted ahead of
  # a snapshot that then fails is how you lose the box's state entirely.
  #
  # Nothing pruned these before, and cmd_reap makes one every time. At ~20GB and
  # EUR 0.0143/GB, 30 reaps is EUR 8.58/mo — more than the cpx32 box the reaping exists to
  # save money on. The saving leaked straight back out.
  local keep="${ALETHIA_SNAPSHOT_KEEP:-2}" stale
  stale="$(hc image list -t snapshot -l "$SNAPSHOT_LABEL" -o json 2>/dev/null |
    jq -r --argjson k "$keep" 'sort_by(.created) | reverse | .[$k:] | .[].id' || true)"
  if [ -n "$stale" ]; then
    echo "→ pruning $(printf '%s\n' "$stale" | grep -c .) old snapshot(s), keeping $keep"
    printf '%s\n' "$stale" | while read -r id; do
      [ -n "$id" ] && hc image delete "$id" >/dev/null 2>&1 || true
    done
  fi

  # Only the server is destroyed. The tunnel, the DNS records and the Primary IP stay, so
  # env:box brings the same hostnames back ON THE SAME ADDRESS.
  # -auto-approve: see the note above cmd_box. The gates that matter ran already.
  tofu -chdir="$TF_DIR" destroy -input=false -auto-approve -target=hcloud_server.sandbox
  echo "✓ reaped — the server meter has stopped. Still billing: the Primary IP"
  echo "  (EUR 0.50/mo, which is what keeps the address stable) and the snapshot."
  echo "  Restore with: pnpm env:box   (~1-2 min, SAME address; hostnames error until then)"
}

# `pnpm env:timer` — run env:reap on a schedule, so an idle box cannot survive the night.
#
# Deliberately runs reap WITHOUT --now: the script already does all the deciding, and it
# is safe unattended for a reason worth stating. reap_guard only counts envs touched in the
# last REAP_LIVE_WINDOW_MIN (60) minutes, and REAP_AFTER_MIN is 90 — so by the time a box is
# reapable, nothing can still be blocking it, MINE INCLUDED: the timer never passes
# --include-mine and never needs to. The two thresholds cannot deadlock as long as
# REAP_AFTER_MIN stays above the window, which cmd_timer asserts below rather than trusting.
#
# A run that fires too early prints "not reaping" and exits 0. That is the common case and
# it must stay cheap and silent.
cmd_timer() {
  case "${1:-on}" in
  status)
    if [ -f "$LAUNCH_PLIST" ]; then
      echo "installed: $LAUNCH_PLIST"
      # Capture, then match — do NOT pipe into `grep -q`. grep exits on the first match
      # and closes the pipe, launchctl takes SIGPIPE, and `set -o pipefail` reports the
      # pipeline as FAILED even though the match succeeded. It is timing-dependent, so
      # it passes in a quick test and then lies in the field: this reported "loaded: NO"
      # about a timer that was demonstrably loaded and had already run.
      local loaded=""
      loaded="$(launchctl list 2>/dev/null || true)"
      case "$loaded" in
      *"$LAUNCH_LABEL"*) echo "loaded:    yes (every $((REAP_EVERY_SEC / 60))m)" ;;
      *) echo "loaded:    NO — pnpm env:timer to reload" ;;
      esac
      echo "log:       $REAP_TIMER_LOG"
      [ -s "$REAP_TIMER_LOG" ] && {
        echo "last runs:"
        tail -5 "$REAP_TIMER_LOG" | sed 's/^/  /'
      }
    else
      echo "not installed — an idle box will bill until someone remembers."
      echo "  pnpm env:timer"
    fi
    return 0
    ;;
  off)
    launchctl unload "$LAUNCH_PLIST" 2>/dev/null || true
    rm -f "$LAUNCH_PLIST"
    echo "✓ timer removed. Nothing reaps the box now — pnpm env:reap --now by hand."
    return 0
    ;;
  on | "") ;;
  *) die "usage: pnpm env:timer [on|off|status]" ;;
  esac

  # A deadlock here is silent and expensive: the box would simply never be reaped.
  [ "$REAP_AFTER_MIN" -gt "$REAP_LIVE_WINDOW_MIN" ] ||
    die "REAP_AFTER_MIN is ${REAP_AFTER_MIN}m but reap_guard blocks on activity in the last
  ${REAP_LIVE_WINDOW_MIN}m — the timer could never reap. Raise it above ${REAP_LIVE_WINDOW_MIN}."

  # launchd does NOT give a job your shell's PATH; it gets /usr/bin:/bin:/usr/sbin:/sbin,
  # where none of these live. Resolve them now and embed the real directories, so the
  # failure is at install time and visible rather than at 3am in a log nobody reads.
  local paths="" p d
  for p in hcloud tofu jq ssh rsync; do
    d="$(command -v "$p" 2>/dev/null)" || die "$p is required by env:reap but not on PATH."
    d="$(dirname "$d")"
    case ":$paths:" in *":$d:"*) ;; *) paths="${paths:+$paths:}$d" ;; esac
  done
  paths="$paths:/usr/bin:/bin:/usr/sbin:/sbin"

  case "$MAIN_CHECKOUT$paths" in
  *'<'* | *'&'*) die "path contains XML metacharacters; refusing to write a broken plist." ;;
  esac

  mkdir -p "$(dirname "$LAUNCH_PLIST")"
  cat >"$LAUNCH_PLIST" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LAUNCH_LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/bash</string>
    <string>$MAIN_CHECKOUT/scripts/env.sh</string>
    <string>reap</string>
  </array>
  <!-- require_main_checkout refuses to write OpenTofu state from anywhere else. -->
  <key>WorkingDirectory</key><string>$MAIN_CHECKOUT</string>
  <key>EnvironmentVariables</key>
  <dict><key>PATH</key><string>$paths</string></dict>
  <key>StartInterval</key><integer>$REAP_EVERY_SEC</integer>
  <!-- Also on login: a laptop shut mid-session is exactly when a box gets forgotten. -->
  <key>RunAtLoad</key><true/>
  <key>StandardOutPath</key><string>$REAP_TIMER_LOG</string>
  <key>StandardErrorPath</key><string>$REAP_TIMER_LOG</string>
</dict>
</plist>
PLIST

  launchctl unload "$LAUNCH_PLIST" 2>/dev/null || true
  launchctl load "$LAUNCH_PLIST" || die "launchctl load failed — see $LAUNCH_PLIST"

  echo "✓ timer installed — env:reap runs every $((REAP_EVERY_SEC / 60))m and reaps the box"
  echo "  once it has been idle ${REAP_AFTER_MIN}m. An early run prints 'not reaping' and exits."
  echo "  log:     $REAP_TIMER_LOG          status:  pnpm env:timer status"
  echo "  remove:  pnpm env:timer off"
  echo ""
  echo "  This does NOT replace pnpm env:reap --now when you finish for the day — it only"
  echo "  guarantees a forgotten box dies within ${REAP_AFTER_MIN}m rather than billing all month."
}

# ── Arguments first, then anything remote (#5504) ─────────────────────────────────────────────
#
# The allowlist check below used to run on the command NAME alone, before any command had read its
# arguments — so `pnpm env:check --help` looked up this machine's IP and, when the firewall did not
# admit it, rewrote terraform.tfvars and applied a targeted firewall plan, and `env:up --bogus`
# did the same before refusing the flag. Three lanes moved the firewall that way in one day.
#
# So the whole argument list is read here, before the first remote call: -h/--help prints usage and
# exits 0, --no-refresh is taken off the list, and every command's arguments are checked against
# what it accepts. Only an invocation that has passed all of that reaches ensure_ssh_allowlist.
# scripts/lib/env-allowlist-test.sh drives every command with --help and with a bad argument, with
# tofu/curl/ssh/hcloud stubbed, and fails if any of them reached the network or tofu.
ENV_CMD="${1:-}"
shift || true
ENV_ARGS=()
ENV_NO_REFRESH=""
for _a in "$@"; do
  case "$_a" in
  -h | --help)
    usage
    exit 0
    ;;
  --no-refresh) ENV_NO_REFRESH=1 ;;
  *) ENV_ARGS+=("$_a") ;;
  esac
done
ENV_NARGS=${#ENV_ARGS[@]}
ENV_ARG1="${ENV_ARGS[0]:-}"

case "$ENV_CMD" in
help | -h | --help)
  usage
  exit 0
  ;;
allow-ip)
  # allow-ip IS the refresh; asking it not to refresh has no reading.
  [ -z "$ENV_NO_REFRESH" ] || usage_error "env:allow-ip is the refresh itself — it does not take --no-refresh."
  [ "$ENV_NARGS" = 0 ] || usage_error "env:allow-ip takes no arguments (got: ${ENV_ARGS[*]})"
  ;;
down | status | verify | logs | open | ssh | check | runner)
  [ "$ENV_NARGS" = 0 ] || usage_error "env:$ENV_CMD takes no arguments (got: ${ENV_ARGS[*]})"
  ;;
up) up_flags ${ENV_ARGS[@]+"${ENV_ARGS[@]}"} ;;
push)
  [ "$ENV_NARGS" = 0 ] || { [ "$ENV_NARGS" = 1 ] && [ "$ENV_ARG1" = --watch ]; } ||
    usage_error "env:push takes [--watch] (got: ${ENV_ARGS[*]})"
  ;;
test)
  # One optional Playwright argument, passed through (default --project=hero).
  [ "$ENV_NARGS" -le 1 ] || usage_error "env:test takes at most one Playwright argument, e.g. --project=canvas (got: ${ENV_ARGS[*]})"
  ;;
reap) reap_flags ${ENV_ARGS[@]+"${ENV_ARGS[@]}"} ;;
set) env_set_flags ${ENV_ARGS[@]+"${ENV_ARGS[@]}"} ;;
box)
  [ "$ENV_NARGS" = 0 ] || { [ "$ENV_NARGS" = 1 ] && [ "$ENV_ARG1" = --fresh ]; } ||
    usage_error "env:box takes [--fresh] (got: ${ENV_ARGS[*]})"
  ;;
timer)
  [ "$ENV_NARGS" -le 1 ] || usage_error "env:timer takes one of [on|off|status] (got: ${ENV_ARGS[*]})"
  case "$ENV_ARG1" in "" | on | off | status) ;; *) usage_error "env:timer takes one of [on|off|status] (got: $ENV_ARG1)" ;; esac
  ;;
*)
  usage
  exit 1
  ;;
esac

# Exported as the variable every refresh site already reads, so env:box (which refuses rather than
# rewrites in this mode) and env:reap honour the flag too.
[ -z "$ENV_NO_REFRESH" ] || export ALETHIA_SANDBOX_NO_IP_REFRESH=1

# Every command that SSHes to the box gets the allowlist checked first (#5025) — and only now, after
# its arguments were accepted (#5504), and only if the box is up (ensure_ssh_allowlist's box_exists).
# Not box (its own, stricter check runs inside cmd_box), reap (inside cmd_reap, and only for a REAL
# reap: --dry-run mutates nothing, so it reports a mismatch instead of fixing it), timer (no SSH) or
# allow-ip (it is the refresh).
case "$ENV_CMD" in
up | push | down | status | verify | logs | open | ssh | check | test | runner) ensure_ssh_allowlist ;;
esac

set -- ${ENV_ARGS[@]+"${ENV_ARGS[@]}"}
case "$ENV_CMD" in
box) cmd_box "$@" ;;
allow-ip) cmd_allow_ip ;;
up) cmd_up "$@" ;;
push) cmd_push "$@" ;;
down) cmd_down ;;
status) cmd_status ;;
verify) cmd_verify ;;
logs) cmd_logs ;;
open) cmd_open ;;
ssh) cmd_ssh ;;
check) cmd_check ;;
test) cmd_test "$@" ;;
runner) cmd_runner ;;
reap) cmd_reap "$@" ;;
timer) cmd_timer "$@" ;;
# Not in the allowlist list above: cmd_set refreshes it itself, AFTER resolving its creds profile
# and checking every value, and not at all for --dry-run (which sends nothing).
set) cmd_set "$@" ;;
esac
