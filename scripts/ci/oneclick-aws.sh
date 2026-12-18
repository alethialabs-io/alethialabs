#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# One-click CI, AWS: deploy deploy/oneclick/aws-cloudformation.yaml for real, check it, tear it
# down (EDN-H10b, #8990; editions spec §2.3 D7). Driven by .github/workflows/oneclick-aws.yml, with
# credentials from GitHub OIDC (the `oneclick` environment's role, alethialabs-io/ops#50) and
# AWS_REGION set. Never run by hand: every subcommand except `verify-empty` creates or deletes.
#
#   oneclick-aws.sh sweep                  delete every leftover alethia-oneclick-ci-* stack
#   oneclick-aws.sh deploy STACK VERSION   create the stack; outputs result=success|failure
#   oneclick-aws.sh assert STACK           selfhost-assert.sh on the VM by SSM, MCP from outside
#   oneclick-aws.sh collect STACK          why it failed: stack events, cloud-init, containers
#   oneclick-aws.sh teardown STACK         delete the stack and wait for it
#   oneclick-aws.sh verify-empty           fail when any CI stack or CI-tagged resource is left
#
# Every CI stack is named alethia-oneclick-ci-<run id>-<attempt> (the role may touch nothing else)
# and tagged alethia-ci=oneclick; CloudFormation copies the stack tags to the instance, its security
# group, Elastic IP, launch template and instance role, which is what the role's tag conditions and
# verify-empty key on.
#
# The sweep deletes EVERY leftover CI stack, not only those older than three hours as the spec's
# sweep reads: the workflow runs one at a time (its concurrency group), so any CI stack that exists
# when a run starts belongs to a run that has already ended.
set -euo pipefail

# shellcheck source=scripts/ci/oneclick-lib.sh
. "$(dirname "$0")/oneclick-lib.sh"

TEMPLATE="$ONECLICK_ROOT/deploy/oneclick/aws-cloudformation.yaml"
PREFIX="alethia-oneclick-ci-"
TAG_KEY="alethia-ci"
TAG_VALUE="oneclick"
LIVE_STATES="CREATE_IN_PROGRESS CREATE_FAILED CREATE_COMPLETE ROLLBACK_IN_PROGRESS ROLLBACK_FAILED ROLLBACK_COMPLETE DELETE_IN_PROGRESS DELETE_FAILED UPDATE_IN_PROGRESS UPDATE_COMPLETE_CLEANUP_IN_PROGRESS UPDATE_COMPLETE UPDATE_FAILED UPDATE_ROLLBACK_IN_PROGRESS UPDATE_ROLLBACK_FAILED UPDATE_ROLLBACK_COMPLETE_CLEANUP_IN_PROGRESS UPDATE_ROLLBACK_COMPLETE REVIEW_IN_PROGRESS IMPORT_IN_PROGRESS IMPORT_COMPLETE IMPORT_ROLLBACK_IN_PROGRESS IMPORT_ROLLBACK_FAILED IMPORT_ROLLBACK_COMPLETE"

: "${AWS_REGION:?AWS_REGION is not set}"

# ci_stacks — the name of every CI stack that is not DELETE_COMPLETE, one per line.
ci_stacks() {
	# shellcheck disable=SC2086 # LIVE_STATES is a word list on purpose.
	aws cloudformation list-stacks --stack-status-filter $LIVE_STATES \
		--query "StackSummaries[?starts_with(StackName, '$PREFIX')].StackName" --output text | tr '\t' '\n' | sed '/^$/d;/^None$/d'
}

# stack_output STACK KEY — one output of a stack.
stack_output() {
	aws cloudformation describe-stacks --stack-name "$1" \
		--query "Stacks[0].Outputs[?OutputKey=='$2'].OutputValue | [0]" --output text
}

# failure_events STACK — the stack events that carry a failure reason, oldest first. The boot
# script's cfn-signal reason lands here on BootComplete.
failure_events() {
	aws cloudformation describe-stack-events --stack-name "$1" \
		--query "reverse(StackEvents[?contains(ResourceStatus, 'FAILED')].[LogicalResourceId, ResourceStatus, ResourceStatusReason])" \
		--output text || true
}

# delete_stack STACK — delete a stack and wait. A stack stuck in DELETE_FAILED is retried once; a
# second failure is reported with its events and fails the step.
delete_stack() {
	local stack="$1" attempt
	for attempt in 1 2; do
		echo "deleting $stack (attempt $attempt)"
		aws cloudformation delete-stack --stack-name "$stack"
		if aws cloudformation wait stack-delete-complete --stack-name "$stack"; then
			oc_pass "$stack deleted"
			return 0
		fi
	done
	failure_events "$stack"
	oc_fail "$stack did not delete; its failed events are above. The next run's sweep retries it."
}

# ssm_run INSTANCE SCRIPT_FILE OUT_FILE TIMEOUT_S — run a script on the instance by SSM Run Command
# and write its output to OUT_FILE. Returns non-zero when the command did not complete.
ssm_run() {
	local instance="$1" script="$2" out="$3" timeout="$4" params cid status waited=0
	params="$(jq -cn --arg s "$(cat "$script")" '{commands: [$s], executionTimeout: ["1800"]}')"
	cid="$(aws ssm send-command --instance-ids "$instance" --document-name AWS-RunShellScript \
		--comment "alethia-oneclick-ci ${GITHUB_RUN_ID:-local}" --parameters "$params" \
		--query Command.CommandId --output text)"
	while :; do
		status="$(aws ssm get-command-invocation --command-id "$cid" --instance-id "$instance" --query Status --output text 2>/dev/null || echo Pending)"
		case "$status" in
			Success | Failed | Cancelled | TimedOut) break ;;
		esac
		[ "$waited" -lt "$timeout" ] || { echo "SSM command $cid still $status after ${timeout}s" >"$out"; return 1; }
		sleep 10
		waited=$((waited + 10))
	done
	aws ssm get-command-invocation --command-id "$cid" --instance-id "$instance" \
		--query '[StandardOutputContent, StandardErrorContent]' --output text >"$out" || true
	[ "$status" = Success ] || [ "$status" = Failed ]
}

# wait_for_ssm INSTANCE — wait until the SSM agent on the instance is registered and online.
wait_for_ssm() {
	local waited=0 ping
	while :; do
		ping="$(aws ssm describe-instance-information --filters "Key=InstanceIds,Values=$1" \
			--query 'InstanceInformationList[0].PingStatus' --output text 2>/dev/null || true)"
		[ "$ping" = Online ] && return 0
		[ "$waited" -lt 300 ] || return 1
		sleep 10
		waited=$((waited + 10))
	done
}

cmd_sweep() {
	oc_log "sweep: leftover CI stacks"
	local stack found=0
	while read -r stack; do
		[ -n "$stack" ] || continue
		found=1
		delete_stack "$stack"
	done < <(ci_stacks)
	[ "$found" -eq 1 ] || oc_pass "no leftover CI stack"
}

cmd_deploy() {
	local stack="${1:?stack}" version="${2:?version}"
	case "$stack" in "$PREFIX"*) ;; *) oc_fail "a CI stack name must start with $PREFIX: $stack" ;; esac
	oc_valid_version "$version" || oc_log "version $version is not a release version: the stack is expected to refuse it"
	oc_log "deploy: $stack (Alethia $version, $AWS_REGION, no domain)"
	aws cloudformation create-stack --stack-name "$stack" \
		--template-body "file://$TEMPLATE" \
		--parameters "ParameterKey=AlethiaVersion,ParameterValue=$version" \
		--capabilities CAPABILITY_IAM \
		--on-failure DO_NOTHING \
		--tags "Key=$TAG_KEY,Value=$TAG_VALUE" "Key=alethia-ci-run,Value=${GITHUB_RUN_ID:-local}" \
		--query StackId --output text || { oc_output result failure; oc_output reason "create-stack refused the template or its parameters"; return 0; }
	# DO_NOTHING keeps a failed stack's instance so `collect` can read why; teardown deletes it.
	if aws cloudformation wait stack-create-complete --stack-name "$stack"; then
		oc_pass "$stack is CREATE_COMPLETE: the boot script signalled that Alethia is healthy and the runner online"
		oc_output result success
		oc_output instance_id "$(stack_output "$stack" InstanceId)"
		oc_output public_ip "$(stack_output "$stack" PublicIp)"
	else
		echo "$stack: $(aws cloudformation describe-stacks --stack-name "$stack" --query 'Stacks[0].StackStatus' --output text)"
		failure_events "$stack"
		oc_output result failure
		oc_output reason "$(failure_events "$stack" | awk -F'\t' '$1 == "BootComplete" { print $3; exit }')"
		oc_output instance_id "$(aws cloudformation describe-stack-resource --stack-name "$stack" --logical-resource-id Instance \
			--query StackResourceDetail.PhysicalResourceId --output text 2>/dev/null || true)"
	fi
}

cmd_assert() {
	local stack="${1:?stack}" instance ip out rc
	instance="$(stack_output "$stack" InstanceId)"
	ip="$(stack_output "$stack" PublicIp)"
	oc_log "assert: selfhost-assert.sh on $instance by SSM Run Command"
	wait_for_ssm "$instance" || oc_fail "the SSM agent on $instance never came online, so nothing can be asserted on it"
	out="$(mktemp)"
	oc_assert_script "https://$ip" >"$out.sh"
	ssm_run "$instance" "$out.sh" "$out" 900 || { cat "$out"; oc_fail "the assertion did not complete on $instance"; }
	cat "$out"
	rc="$(oc_assert_rc "$out")"
	[ "$rc" = 0 ] || oc_fail "selfhost-assert.sh failed on the VM (exit $rc)"
	oc_pass "selfhost-assert.sh passed on the VM"
	oc_mcp_outside "https://$ip"
}

cmd_collect() {
	local stack="${1:?stack}" instance out
	oc_log "collect: $stack"
	failure_events "$stack"
	instance="$(aws cloudformation describe-stack-resource --stack-name "$stack" --logical-resource-id Instance \
		--query StackResourceDetail.PhysicalResourceId --output text 2>/dev/null || true)"
	[ -n "$instance" ] && [ "$instance" != None ] || { echo "no instance was created"; return 0; }
	out="$(mktemp)"
	oc_collect_script >"$out.sh"
	if wait_for_ssm "$instance" && ssm_run "$instance" "$out.sh" "$out" 300; then
		cat "$out"
	else
		echo "SSM could not reach $instance; the serial console instead (last lines):"
		aws ec2 get-console-output --instance-id "$instance" --latest --query Output --output text 2>/dev/null |
			tail -n 120 | sed 's/^::/  ::/' || echo "(no console output)"
	fi
}

cmd_teardown() {
	local stack="${1:?stack}" status
	oc_log "teardown: $stack"
	status="$(aws cloudformation describe-stacks --stack-name "$stack" --query 'Stacks[0].StackStatus' --output text 2>/dev/null || echo NONE)"
	if [ "$status" = NONE ] || [ "$status" = DELETE_COMPLETE ]; then
		oc_pass "$stack does not exist; nothing to delete"
		return 0
	fi
	delete_stack "$stack"
}

cmd_verify_empty() {
	oc_log "verify-empty: no CI stack and no $TAG_KEY=$TAG_VALUE resource is left in $AWS_REGION"
	local left="" found tag="Name=tag:$TAG_KEY,Values=$TAG_VALUE"
	found="$(ci_stacks)"
	[ -z "$found" ] || left="$left stacks:[$(echo "$found" | tr '\n' ' ')]"
	found="$(aws ec2 describe-instances --filters "$tag" "Name=instance-state-name,Values=pending,running,stopping,stopped,shutting-down" \
		--query 'Reservations[].Instances[].InstanceId' --output text)"
	[ -z "$found" ] || left="$left instances:[$found]"
	found="$(aws ec2 describe-addresses --filters "$tag" --query 'Addresses[].AllocationId' --output text)"
	[ -z "$found" ] || left="$left addresses:[$found]"
	found="$(aws ec2 describe-security-groups --filters "$tag" --query 'SecurityGroups[].GroupId' --output text)"
	[ -z "$found" ] || left="$left security-groups:[$found]"
	found="$(aws ec2 describe-launch-templates --filters "$tag" --query 'LaunchTemplates[].LaunchTemplateId' --output text)"
	[ -z "$found" ] || left="$left launch-templates:[$found]"
	found="$(aws ec2 describe-volumes --filters "$tag" --query 'Volumes[].VolumeId' --output text)"
	[ -z "$found" ] || left="$left volumes:[$found]"
	found="$(aws iam list-roles --path-prefix /alethia-oneclick/ --query 'Roles[].RoleName' --output text)"
	[ -z "$found" ] || left="$left roles:[$found]"
	[ -z "$left" ] || oc_fail "teardown left resources behind:$left"
	oc_pass "nothing tagged $TAG_KEY=$TAG_VALUE is left"
}

case "${1:-}" in
	sweep) cmd_sweep ;;
	deploy) shift; cmd_deploy "$@" ;;
	assert) shift; cmd_assert "$@" ;;
	collect) shift; cmd_collect "$@" ;;
	teardown) shift; cmd_teardown "$@" ;;
	verify-empty) cmd_verify_empty ;;
	*) echo "usage: $0 sweep | deploy STACK VERSION | assert STACK | collect STACK | teardown STACK | verify-empty" >&2; exit 64 ;;
esac
