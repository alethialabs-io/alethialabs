#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# The applied proof of the self-host OpenTofu stacks (EDN-H11e, #8996; spec editions H9-H11 §3.3 D7):
# apply infra/selfhost/<cloud> in direct mode with the H10 one-click identities, wait for the boot,
# run selfhost-assert.sh on the VM, destroy, and prove nothing is left.
#
#   selfhost-stack-proof.sh <aws|azure> apply  NAME VERSION   plan -out, show the Plan line, apply that plan
#   selfhost-stack-proof.sh <aws|azure> boot                  wait for the bootstrap status: healthy | failed
#   selfhost-stack-proof.sh <aws|azure> assert                selfhost-assert.sh on the VM, MCP from outside
#   selfhost-stack-proof.sh <aws|azure> destroy NAME VERSION  tofu destroy with the same inputs
#   selfhost-stack-proof.sh <aws|azure> verify-empty          nothing tagged for the run is left
#
# WHY IT SHARES THE ONE-CLICK IDENTITIES, TAG AND RESOURCE GROUP. The H10 identities are the ones the
# founder approved for these proofs (§5 Q4). The AWS role creates only what carries
# alethia-ci=oneclick, and the Azure app is Contributor on alethia-oneclick-ci only, so the stacks
# take that tag (extra_tags), on AWS the role's IAM path (iam_path = /alethia-oneclick/), and on
# Azure that group (existing_resource_group). The workflow
# shares the one-click workflows' concurrency groups: a one-click sweep must never delete a stack
# proof that is still running, and the reverse.
#
# STATE. Apply, assert and destroy run in one job, so the state is local (a backend override written
# here). A job that dies before destroy leaves its resources tagged and in the one group; the next
# run's verify-empty names them.
set -euo pipefail

# shellcheck source=scripts/ci/oneclick-lib.sh
. "$(dirname "$0")/oneclick-lib.sh"

CLOUD="${1:?cloud: aws or azure}"
CMD="${2:?command}"
shift 2
STACK="$ONECLICK_ROOT/infra/selfhost/$CLOUD"
TAG_KEY=alethia-ci
TAG_VALUE=oneclick
RG="${ONECLICK_RESOURCE_GROUP:-alethia-oneclick-ci}"
STATUS_FILE=/var/lib/alethia-bootstrap/status
BOOT_TIMEOUT="${BOOT_TIMEOUT:-2400}"

case "$CLOUD" in aws | azure) ;; *) oc_fail "unknown cloud '$CLOUD' (aws or azure; GCP and Hetzner stay plan-only)" ;; esac
case "$RG" in alethia-*) ;; *) oc_fail "refusing a resource group outside alethia-*: $RG (the shared subscription's rule)" ;; esac

# write_inputs NAME VERSION — the stack's inputs for this run, as a .tfvars.json in the stack dir.
write_inputs() {
	local name="$1" version="$2"
	case "$name" in alethia-shci-*) ;; *) oc_fail "a CI stack name must start with alethia-shci- (the Azure stack caps name at 31 characters): $name" ;; esac
	oc_valid_version "$version" || oc_fail "not a release version: $version"
	if [ "$CLOUD" = aws ]; then
		jq -n --arg n "$name" --arg v "$version" --arg k "$TAG_KEY" --arg t "$TAG_VALUE" \
			'{name: $n, alethia_version: $v, domain: "", route53_zone_id: null, ingress_mode: "direct",
			  aws_region: (env.AWS_REGION // "eu-central-1"), iam_path: "/alethia-oneclick/", extra_tags: {($k): $t}}' >"$STACK/ci.auto.tfvars.json"
	else
		# A throwaway key: admin access is Run Command, and the private half is never written.
		local key
		key="$(mktemp -u)"
		ssh-keygen -q -t ed25519 -N '' -f "$key" -C selfhost-stack-proof
		jq -n --arg n "$name" --arg v "$version" --arg k "$TAG_KEY" --arg t "$TAG_VALUE" --arg rg "$RG" \
			--arg pub "$(cat "$key.pub")" \
			'{name: $n, alethia_version: $v, domain: "", dns_zone: null, ingress_mode: "direct",
			  ssh_public_key: $pub, existing_resource_group: $rg, extra_tags: {($k): $t}}' >"$STACK/ci.auto.tfvars.json"
		rm -f "$key" "$key.pub"
	fi
}

# tofu_init — local state for this one job (see STATE above).
tofu_init() {
	printf 'terraform {\n  backend "local" {}\n}\n' >"$STACK/backend_override.tf"
	tofu -chdir="$STACK" init -input=false -no-color >/dev/null
}

out() { tofu -chdir="$STACK" output -raw "$1"; }

# on_vm SCRIPT_FILE OUT_FILE TIMEOUT_S — run a script on the VM without SSH (SSM Run Command on AWS,
# Run Command on Azure) and write what it printed.
on_vm() {
	local script="$1" dest="$2" timeout="$3"
	if [ "$CLOUD" = aws ]; then
		local instance params cid status waited=0
		instance="$(out instance_id)"
		params="$(jq -cn --arg s "$(cat "$script")" '{commands: [$s], executionTimeout: ["1800"]}')"
		cid="$(aws ssm send-command --instance-ids "$instance" --document-name AWS-RunShellScript \
			--comment "selfhost-stack-proof ${GITHUB_RUN_ID:-local}" --parameters "$params" \
			--query Command.CommandId --output text)"
		while :; do
			status="$(aws ssm get-command-invocation --command-id "$cid" --instance-id "$instance" --query Status --output text 2>/dev/null || echo Pending)"
			case "$status" in Success | Failed | Cancelled | TimedOut) break ;; esac
			[ "$waited" -lt "$timeout" ] || { echo "SSM command $cid still $status after ${timeout}s" >"$dest"; return 1; }
			sleep 10
			waited=$((waited + 10))
		done
		aws ssm get-command-invocation --command-id "$cid" --instance-id "$instance" \
			--query '[StandardOutputContent, StandardErrorContent]' --output text >"$dest" || true
		[ "$status" = Success ] || [ "$status" = Failed ]
	else
		az vm run-command invoke -g "$(out resource_group_name)" -n "$(out vm_name)" --command-id RunShellScript \
			--scripts @"$script" --query 'value[0].message' -o tsv >"$dest"
	fi
}

cmd_apply() {
	local name="${1:?name}" version="${2:?version}"
	oc_log "apply: infra/selfhost/$CLOUD as $name (Alethia $version, direct mode, no domain)"
	write_inputs "$name" "$version"
	tofu_init
	tofu -chdir="$STACK" plan -input=false -no-color -out=tfplan >"$STACK/plan.log" || { cat "$STACK/plan.log"; oc_fail "the plan failed"; }
	grep -E '^Plan:' "$STACK/plan.log" || true
	tofu -chdir="$STACK" apply -input=false -no-color tfplan
	oc_pass "applied: $(out url)"
}

cmd_boot() {
	oc_log "boot: wait for $STATUS_FILE (up to ${BOOT_TIMEOUT}s)"
	local script waited=0 status dest
	script="$(mktemp)"
	dest="$(mktemp)"
	printf '#!/bin/bash\ncat %s 2>/dev/null || echo pending\n' "$STATUS_FILE" >"$script"
	if [ "$CLOUD" = aws ]; then
		local instance ping
		instance="$(out instance_id)"
		until ping="$(aws ssm describe-instance-information --filters "Key=InstanceIds,Values=$instance" \
			--query 'InstanceInformationList[0].PingStatus' --output text 2>/dev/null)" && [ "$ping" = Online ]; do
			[ "$waited" -lt 600 ] || oc_fail "the SSM agent on $instance never came online"
			sleep 15
			waited=$((waited + 15))
		done
	fi
	while :; do
		on_vm "$script" "$dest" 120 || true
		status="$(grep -Eo '(healthy|failed:.*|pending)' "$dest" | head -n 1 || true)"
		case "$status" in
			healthy) oc_pass "the bootstrap reports healthy"; return 0 ;;
			failed:*) oc_fail "the bootstrap reports $status" ;;
		esac
		[ "$waited" -lt "$BOOT_TIMEOUT" ] || oc_fail "no bootstrap outcome after ${BOOT_TIMEOUT}s (last: ${status:-nothing})"
		sleep 30
		waited=$((waited + 30))
	done
}

cmd_assert() {
	oc_log "assert: selfhost-assert.sh on the VM"
	local script dest rc
	script="$(mktemp)"
	dest="$(mktemp)"
	oc_assert_script >"$script"
	on_vm "$script" "$dest" 900 || { cat "$dest"; oc_fail "the assertion did not complete on the VM"; }
	cat "$dest"
	rc="$(oc_assert_rc "$dest")"
	[ "$rc" = 0 ] || oc_fail "selfhost-assert.sh failed on the VM (exit $rc)"
	oc_pass "selfhost-assert.sh passed on the VM"
	oc_mcp_outside "http://$(out public_ip)"
}

cmd_destroy() {
	local name="${1:?name}" version="${2:?version}" attempt
	oc_log "destroy: $name"
	[ -f "$STACK/backend_override.tf" ] || { write_inputs "$name" "$version"; tofu_init; }
	for attempt in 1 2; do
		if tofu -chdir="$STACK" destroy -input=false -no-color -auto-approve; then
			oc_pass "destroyed (attempt $attempt)"
			return 0
		fi
	done
	oc_fail "tofu destroy failed twice; verify-empty names what is left"
}

cmd_verify_empty() {
	oc_log "verify-empty: nothing tagged $TAG_KEY=$TAG_VALUE is left from a stack proof"
	local left="" found
	if [ "$CLOUD" = aws ]; then
		local tag="Name=tag:$TAG_KEY,Values=$TAG_VALUE" role="Name=tag:role,Values=selfhost-aws"
		found="$(aws ec2 describe-instances --filters "$tag" "$role" "Name=instance-state-name,Values=pending,running,stopping,stopped,shutting-down" \
			--query 'Reservations[].Instances[].InstanceId' --output text)"
		[ -z "$found" ] || left="$left instances:[$found]"
		for kind in "addresses:Addresses[].AllocationId" "security-groups:SecurityGroups[].GroupId" \
			"network-interfaces:NetworkInterfaces[].NetworkInterfaceId" "volumes:Volumes[].VolumeId"; do
			found="$(aws ec2 "describe-${kind%%:*}" --filters "$tag" "$role" --query "${kind#*:}" --output text)"
			[ -z "$found" ] || left="$left ${kind%%:*}:[$found]"
		done
		found="$(aws iam list-roles --path-prefix /alethia-oneclick/ --query "Roles[?starts_with(RoleName, 'alethia-shci-')].RoleName" --output text)"
		[ -z "$found" ] || left="$left roles:[$found]"
	else
		found="$(az resource list -g "$RG" --tag "$TAG_KEY=$TAG_VALUE" --query "[?tags.role=='selfhost-azure'].id" -o tsv)"
		[ -z "$found" ] || left="$left resources:[$found]"
	fi
	[ -z "$left" ] || oc_fail "a stack proof left resources behind:$left"
	oc_pass "nothing from a stack proof is left"
}

case "$CMD" in
	apply) cmd_apply "$@" ;;
	boot) cmd_boot ;;
	assert) cmd_assert ;;
	destroy) cmd_destroy "$@" ;;
	verify-empty) cmd_verify_empty ;;
	*) oc_fail "unknown command '$CMD'" ;;
esac
