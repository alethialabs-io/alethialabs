#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# Install CI, leg L3 on Hetzner: what the editions spec (section 7) says L3 proves after the install
# — sign in → connect Hetzner from the instance → one small cluster to Ready → destroy — driven from
# OUTSIDE the VM, over the instance's public origin https://<ip> (Let's Encrypt IP-address
# certificate; selfhost-public-origin.sh proved it first). Runs on the GitHub runner. CI only: the
# cluster is real and billed in the Hetzner project HCLOUD_TOKEN names.
#
#   scripts/ci/selfhost-cluster.sh <ipv4>
#
# Env: HCLOUD_TOKEN       the alethia-e2e project's scoped token (never printed). It becomes the
#                         instance's Hetzner connector, and the runner's hcloud CLI reads it for the
#                         label checks below.
#      SELFHOST_VM_NAME   this job's VM (selfhost-hcloud-vm.sh), the value of the ci-vm label
#      ALETHIA_BIN        the `alethia` CLI built from the release tag's apps/cli
#      GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT   name the project, so the cluster is unique to the run
#
# THE PATH, and who does each step:
#   1. Sign in as a new user: Better Auth's email code, which a fresh instance with no email provider
#      writes to the console log (read on the VM, selfhost-instance-ops.sh otp). Sign-up is open on
#      self-host; the first user gets their own org as owner. The address is @example.com (RFC 2606):
#      nothing is ever delivered to it. No real credential is involved.
#   2. The CLI's device login, approved with that session (the same three calls `alethia login` and
#      its browser approval make), then one service token minted with the CLI token, the way a person
#      sets up a pipeline. Every later step is the released CLI with that token, against https://<ip>.
#   3. The two steps that are a person's in the product and have no API — listing the environment on
#      the token so the deploy runs unattended, and approving the destroy — and the org's two
#      classification dimensions, run on the VM (selfhost-instance-ops.sh). They are the e2e
#      cli-demo leg's own owner steps (apps/console/scripts/cli-demo-approval.mts).
#   4. Connect Hetzner (`alethia connector hetzner --token-stdin`), create the project, add one
#      cluster (the template's smallest: one control plane and one cpx22 worker), plan, deploy, wait
#      for the environment to be ACTIVE (the runner reports a deploy SUCCESS only with the cluster
#      ready), and check the servers carry cluster=<name> AND alethia_ci=selfhost-l3.
#   5. Destroy, approve it, wait for DESTROYED, and check nothing labelled cluster=<name> is left.
#
# TEARDOWN. The product's destroy is the teardown under test. The workflow ALSO runs
# scripts/e2e/hcloud-cleanup.sh <cluster> in an always() step (label-scoped to cluster=<name>; it
# also reaches the CCM's unlabelled load balancer through its network), and selfhost-hcloud-vm.sh
# down sweeps any cluster carrying alethia_ci=selfhost-l3 older than four hours.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
# shellcheck source=scripts/ci/selfhost-lib.sh
. "$ROOT/scripts/ci/selfhost-lib.sh"

IP="${1:?usage: $0 <ipv4>}"
[[ "$IP" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]] || ci_fail "not an IPv4 address: $IP"
: "${HCLOUD_TOKEN:?HCLOUD_TOKEN is required}"
: "${SELFHOST_VM_NAME:?SELFHOST_VM_NAME is required}"
: "${ALETHIA_BIN:?ALETHIA_BIN is required (the CLI built from the release tag)}"
RUN="${GITHUB_RUN_ID:?}-${GITHUB_RUN_ATTEMPT:?}"

ORIGIN="https://$IP"
EMAIL="selfhost-l3-$RUN@example.com"
# The workflow's always() backstop names the same cluster: sl3-<run id>-<attempt>-development.
PROJECT="sl3-$RUN"
ENV_NAME="development"
CLUSTER="$PROJECT-$ENV_NAME"
REGION="nbg1"
DEPLOY_TIMEOUT="${DEPLOY_TIMEOUT:-2700}"
DESTROY_TIMEOUT="${DESTROY_TIMEOUT:-1800}"
STATE="${RUNNER_TEMP:-/tmp}/selfhost-cluster"
JAR="$STATE/cookies"
rm -rf "$STATE"
mkdir -p "$STATE/home"
chmod 700 "$STATE"

# The CLI runs with its own HOME, so no config of the runner's can point it anywhere else.
export ALETHIA_WEB_ORIGIN="$ORIGIN" ALETHIA_NO_UPDATE_CHECK=1 HOME="$STATE/home"

vm_ops() { bash "$ROOT/scripts/ci/selfhost-hcloud-vm.sh" run -- scripts/ci/selfhost-instance-ops.sh "$@"; }

# api ARGS… — curl against the instance, failing on an HTTP error with the body (never a secret).
api() { curl -sS --fail-with-body --max-time 60 -H "Origin: $ORIGIN" -H 'Content-Type: application/json' "$@"; }

cli() { "$ALETHIA_BIN" --no-input "$@"; }

# env_status — the environment's status as the CLI reports it (`project env list`).
env_status() {
	cli project env list --project "$PID" --output json 2>/dev/null |
		sed -n '/^\[/,$p' | jq -r --arg e "$ENV_NAME" '.[] | select(.name == $e) | .status' 2>/dev/null || true
}

# wait_env WANT TIMEOUT — poll until the environment is WANT; FAILED (or the timeout) fails the leg.
wait_env() {
	local want="$1" limit="$2" waited=0 s=""
	while :; do
		s="$(env_status)"
		[ "$s" = "$want" ] && break
		[ "$s" != FAILED ] || ci_fail "environment $ENV_NAME of $PROJECT is FAILED (wanted $want): see \`alethia jobs list\` on the instance"
		[ "$waited" -lt "$limit" ] || ci_fail "environment $ENV_NAME of $PROJECT is '${s:-unknown}' after ${limit}s (wanted $want)"
		sleep 30
		waited=$((waited + 30))
	done
	ci_pass "environment $ENV_NAME is $want after ${waited}s"
}

# hcloud_left — every server, network, firewall and primary IP still carrying cluster=<CLUSTER>.
hcloud_left() {
	local ty
	for ty in server network firewall primary-ip; do
		# hcloud prints one blank line for an empty list; drop blank lines before prefixing, or an
		# empty list reads as a leftover (run 49781161505 failed on exactly that, with nothing left).
		hcloud "$ty" list --selector "cluster=$CLUSTER" -o noheader -o columns=name | sed -e '/^[[:space:]]*$/d' -e "s/^/$ty /"
	done
}

ci_log "1. sign in at $ORIGIN as $EMAIL (email code from the console log; no email provider is configured)"
api -c "$JAR" -b "$JAR" -X POST "$ORIGIN/api/auth/email-otp/send-verification-otp" \
	-d "$(jq -nc --arg e "$EMAIL" '{email: $e, type: "sign-in"}')" >/dev/null
code="$(vm_ops otp "$EMAIL" | tail -n 1)"
[[ "$code" =~ ^[0-9]{6}$ ]] || ci_fail "no sign-in code came back from the VM"
echo "::add-mask::$code"
api -c "$JAR" -b "$JAR" -X POST "$ORIGIN/api/auth/sign-in/email-otp" \
	-d "$(jq -nc --arg e "$EMAIL" --arg o "$code" '{email: $e, otp: $o}')" >/dev/null
who="$(api -b "$JAR" "$ORIGIN/api/auth/get-session" | jq -r '.user.email // empty')"
[ "$who" = "$EMAIL" ] || ci_fail "signed in, but the session at $ORIGIN is not $EMAIL ('$who'): the cookie did not round-trip over https"
ci_pass "a session for $EMAIL over $ORIGIN"

ci_log "2. CLI device login approved with that session, then one service token"
device_code="$(cat /proc/sys/kernel/random/uuid)"
# The user code: eight letters of the server's alphabet, XXXX-XXXX. Exactly eight bytes are read
# first (od -N8 stops by itself); no stage of a pipeline is cut off by a reader that exits early,
# which under `set -o pipefail` turns the writer's SIGPIPE into a failed step (run 49605013947:
# `tr … </dev/urandom | head -c 8` died with "tr: write error: Broken pipe").
alphabet="BCDFGHJKMNPQRSTVWXZ"
user_code=""
for b in $(od -An -tu1 -N8 /dev/urandom); do
	[ "${#user_code}" -ne 4 ] || user_code+="-"
	user_code+="${alphabet:$((b % ${#alphabet})):1}"
done
[[ "$user_code" =~ ^[BCDFGHJKMNPQRSTVWXZ]{4}-[BCDFGHJKMNPQRSTVWXZ]{4}$ ]] || ci_fail "could not make a device user code"
device="$(jq -nc --arg d "$device_code" --arg u "$user_code" '{device_code: $d, user_code: $u, client_name: "selfhost-l3 CI"}')"
api -X POST "$ORIGIN/api/auth/cli/start" -d "$device" >/dev/null
api -b "$JAR" -X POST "$ORIGIN/api/auth/cli/generate" -d "$device" >/dev/null
jwt="$(api -X POST "$ORIGIN/api/auth/cli/exchange" -d "$(jq -nc --arg d "$device_code" '{device_code: $d}')" | jq -r '.access_token // empty')"
[ -n "$jwt" ] || ci_fail "the device login returned no access token"
echo "::add-mask::$jwt"
minted="$(api -H "Authorization: Bearer $jwt" -X POST "$ORIGIN/api/cli/tokens" \
	-d "$(jq -nc --arg n "selfhost-l3 $RUN" '{name: $n, expires_in_days: 1}')")"
sat="$(printf '%s' "$minted" | jq -r '.token // empty')"
[ -n "$sat" ] || ci_fail "minting the service token returned no token"
echo "::add-mask::$sat"
unset jwt minted
export ALETHIA_TOKEN="$sat"
# The VM finds the token's row by its SHA-256, as the console does; no part of the token (not even
# its display prefix) is passed in argv or printed.
printf '%s' "$sat" | vm_ops creds
vm_ops classify "$SELFHOST_VM_NAME"
cli whoami
ci_pass "the CLI acts for $EMAIL with a service token (alethia_sat_…)"

ci_log "3. connect Hetzner from the instance"
printf '%s' "$HCLOUD_TOKEN" | cli connector hetzner --token-stdin
cli connector list
ci_pass "Hetzner connected"

ci_log "4. project $PROJECT, one cluster, plan, deploy, Ready"
out="$(cli project create "$PROJECT" --region "$REGION" --stage "$ENV_NAME" --cloud-account HETZNER --output json)"
PID="$(printf '%s' "$out" | sed -n '/^{/,$p' | jq -r '.id // .project.id // empty' 2>/dev/null || true)"
if [ -z "$PID" ] && [[ "$out" =~ [0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12} ]]; then
	PID="${BASH_REMATCH[0]}"
fi
[ -n "$PID" ] || ci_fail "no project id in \`project create\` output"
echo "  project $PID; the cluster will be $CLUSTER"
cli classification assign project "$PID" ci selfhost-l3
cli classification assign project "$PID" ci-vm "$SELFHOST_VM_NAME"
vm_ops approval auto-approve --project "$PID" --env "$ENV_NAME"
cli project component add --project "$PID" --kind cluster --env "$ENV_NAME" --set node_min_size=1 --set node_max_size=2
cli project plan --project-id "$PID" --env "$ENV_NAME" --wait
cli project apply --project-id "$PID" --env "$ENV_NAME" --latest-plan --yes --no-wait
wait_env ACTIVE "$DEPLOY_TIMEOUT"
cli clusters get "$PROJECT"
labelled="$(hcloud server list --selector "cluster=$CLUSTER,alethia_ci=selfhost-l3" -o noheader -o columns=name)"
[ -n "$labelled" ] || ci_fail "no server carries cluster=$CLUSTER and alethia_ci=selfhost-l3: the cluster is not where it should be, or its labels did not reach Hetzner"
printf '%s\n' "$labelled" | sed 's/^/  /'
ci_pass "cluster $CLUSTER is Ready, its servers labelled alethia_ci=selfhost-l3"

ci_log "5. destroy (a person approves it), DESTROYED, nothing left"
rc=0
out="$(cli project destroy --project-id "$PID" --env "$ENV_NAME" --yes --no-wait --output json 2>&1)" || rc=$?
# jq reads every line and picks the first id itself: no `| head`, which could cut jq off mid-write.
approval="$(printf '%s\n' "$out" | jq -rRn '[inputs | fromjson? | .error.operation.id // empty] | first // empty')"
[ "$rc" -eq 9 ] && [ -n "$approval" ] || ci_fail "the destroy did not stop for an approval (exit $rc): $out"
vm_ops approval approve --approval "$approval" --confirm-env "$ENV_NAME"
# --latest-plan: destroy against the plan the approval above was granted for. Without it the CLI
# plans the teardown again, asks for a NEW approval nobody grants, and waits until the timeout
# (run 49762242596).
timeout "$DESTROY_TIMEOUT" "$ALETHIA_BIN" --no-input project destroy --project-id "$PID" --env "$ENV_NAME" --latest-plan --yes --wait
wait_env DESTROYED 600
left="$(hcloud_left)"
[ -z "$left" ] || ci_fail "the destroy left resources labelled cluster=$CLUSTER: $(printf '%s' "$left" | tr '\n' ';')"
ci_pass "destroyed: nothing labelled cluster=$CLUSTER is left"
