#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# One-click CI, Azure: deploy deploy/oneclick/azure-arm.json for real, check it, tear it down
# (EDN-H10b, #8990; editions spec §2.3 D7). Driven by .github/workflows/oneclick-azure.yml after
# azure/login (GitHub OIDC, the `oneclick` environment's app registration from
# infra/azure-e2e/oneclick-ci.tf: Contributor on the resource group below and nothing else). Never
# run by hand: every subcommand except `verify-empty` creates or deletes.
#
#   oneclick-azure.sh sweep                       empty the resource group of any leftover
#   oneclick-azure.sh deploy DEPLOYMENT VERSION   deploy the template; outputs result=success|failure
#   oneclick-azure.sh assert                      selfhost-assert.sh on the VM by Run Command, MCP from outside
#   oneclick-azure.sh collect DEPLOYMENT          why it failed: operations, the install's output, containers
#   oneclick-azure.sh teardown                    delete every resource in the group
#   oneclick-azure.sh verify-empty                fail when any resource is left in the group
#
# WHY TEARDOWN EMPTIES THE GROUP rather than deleting by the alethia-ci=oneclick tag. The template
# tags its resources itself (project/role) and has no tags parameter, and ARM does not copy a
# deployment's tags to the resources it creates, so no resource it makes could carry the CI tag. The
# group, though, is the CI's alone: oneclick-ci.tf creates it for this workflow and grants the
# identity Contributor on it and nothing wider. So "every resource in alethia-oneclick-ci" is exactly
# "every resource a run made", and emptying it is the teardown. It is done with a Complete-mode
# deployment of an empty template, which deletes every resource in the group (in dependency order,
# as ARM resolves it) and leaves the group itself.
#
# The template's resource names are fixed (prefix alethia-cp), so two runs in the group would
# collide: the workflow runs one at a time (its concurrency group), which is also why the sweep may
# delete everything it finds: any resource present when a run starts belongs to a run that ended.
set -euo pipefail

# shellcheck source=scripts/ci/oneclick-lib.sh
. "$(dirname "$0")/oneclick-lib.sh"

TEMPLATE="$ONECLICK_ROOT/deploy/oneclick/azure-arm.json"
RG="${ONECLICK_RESOURCE_GROUP:-alethia-oneclick-ci}"
VM="alethia-cp"

case "$RG" in alethia-*) ;; *) oc_fail "refusing a resource group outside alethia-*: $RG (the shared subscription's rule)" ;; esac

# rg_resources — every resource id in the group, one per line.
rg_resources() {
	az resource list -g "$RG" --query '[].id' -o tsv
}

# empty_group — delete every resource in the group with a Complete-mode empty deployment.
empty_group() {
	local name="oneclick-empty-${GITHUB_RUN_ID:-local}-$RANDOM" tmpl
	tmpl="$(mktemp --suffix .json)"
	# shellcheck disable=SC2016 # "$schema" is a JSON key, not a shell expansion.
	printf '%s\n' '{"$schema":"https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#","contentVersion":"1.0.0.0","resources":[]}' >"$tmpl"
	az deployment group create -g "$RG" -n "$name" --mode Complete --template-file "$tmpl" --only-show-errors -o none
}

# public_ip — the VM's public address.
public_ip() {
	az network public-ip show -g "$RG" -n "$VM-pip" --query ipAddress -o tsv
}

# run_on_vm SCRIPT_FILE OUT_FILE — run a script on the VM by Run Command (no SSH) and write the
# message it returns. Azure returns only the last 4 KiB of a run's output.
run_on_vm() {
	az vm run-command invoke -g "$RG" -n "$VM" --command-id RunShellScript --scripts @"$1" \
		--query 'value[0].message' -o tsv >"$2"
}

cmd_sweep() {
	oc_log "sweep: leftover resources in $RG"
	local left
	left="$(rg_resources)"
	if [ -z "$left" ]; then
		oc_pass "$RG is empty"
		return 0
	fi
	echo "$left"
	empty_group
	oc_pass "$RG emptied"
}

cmd_deploy() {
	local name="${1:?deployment}" version="${2:?version}" key params
	oc_valid_version "$version" || oc_log "version $version is not a release version: the deployment is expected to refuse it"
	oc_log "deploy: $name into $RG (Alethia $version, no domain)"
	# Azure requires a key on a Linux VM (D4). This one is generated for the run and thrown away
	# with the runner: nobody can use it, and port 22 is closed anyway.
	key="$(mktemp -d)/id"
	ssh-keygen -q -t ed25519 -N '' -C alethia-oneclick-ci -f "$key"
	params="$(mktemp --suffix .json)"
	jq -n --arg v "$version" --arg k "$(cat "$key.pub")" \
		'{"$schema":"https://schema.management.azure.com/schemas/2019-04-01/deploymentParameters.json#","contentVersion":"1.0.0.0",
		  parameters:{alethiaVersion:{value:$v}, sshPublicKey:{value:$k}}}' >"$params"
	# No --tags: `az deployment group create` has no such argument, and the CLI refused the whole
	# command before ARM saw it (#9289: every release run from alpha.5 to alpha.9 failed this way,
	# with no deployment and so no operations to read). The header says why a deployment tag would
	# not have reached the resources anyway: the group is the CI's alone.
	local err reason rc=0
	err="$(mktemp)"
	az deployment group create -g "$RG" -n "$name" --template-file "$TEMPLATE" --parameters @"$params" \
		--only-show-errors -o none 2>"$err" || rc=$?
	cat "$err" >&2
	if [ "$rc" = 0 ]; then
		oc_pass "$name succeeded: the install's run command reported Alethia healthy and the runner online"
		oc_output result success
	else
		oc_output result failure
		oc_output failed_resources "$(az deployment operation group list -g "$RG" -n "$name" \
			--query "[?properties.provisioningState=='Failed'].properties.targetResource.resourceName" -o tsv 2>/dev/null | tr '\n' ' ')"
		reason="$(az deployment operation group list -g "$RG" -n "$name" \
			--query "[?properties.provisioningState=='Failed'] | [0].properties.statusMessage.error.message" -o tsv 2>/dev/null | head -c 500 | tr '\n' ' ')"
		# A command the CLI itself refuses creates no deployment, so there are no operations to read;
		# its own error is then the reason, instead of an empty one that says "see below" to nothing.
		[ -n "$reason" ] || reason="$(grep -m1 -i 'error' "$err" | head -c 500 | tr '\n' ' ')"
		oc_output reason "$reason"
	fi
}

cmd_assert() {
	local ip out rc
	ip="$(public_ip)"
	oc_log "assert: selfhost-assert.sh on $VM by Run Command"
	out="$(mktemp)"
	oc_assert_script "https://$ip" >"$out.sh"
	run_on_vm "$out.sh" "$out" || { cat "$out"; oc_fail "the assertion did not run on $VM"; }
	cat "$out"
	rc="$(oc_assert_rc "$out")"
	[ "$rc" = 0 ] || oc_fail "selfhost-assert.sh failed on the VM (exit $rc)"
	oc_pass "selfhost-assert.sh passed on the VM"
	oc_mcp_outside "https://$ip"
}

cmd_collect() {
	local name="${1:?deployment}" out
	oc_log "collect: $name"
	az deployment operation group list -g "$RG" -n "$name" \
		--query "[?properties.provisioningState=='Failed'].[properties.targetResource.resourceName, properties.statusMessage.error.message]" -o tsv 2>/dev/null |
		sed 's/^::/  ::/' || true
	if ! az vm show -g "$RG" -n "$VM" --query id -o tsv >/dev/null 2>&1; then
		echo "no VM was created"
		return 0
	fi
	echo "== the install run command's own output"
	az vm run-command show -g "$RG" --vm-name "$VM" -n alethia-install --instance-view \
		--query '[instanceView.exitCode, instanceView.output, instanceView.error]' -o tsv 2>/dev/null | tail -n 80 | sed 's/^::/  ::/' || true
	out="$(mktemp)"
	oc_collect_script >"$out.sh"
	run_on_vm "$out.sh" "$out" && cat "$out" || echo "Run Command could not reach $VM"
}

cmd_teardown() {
	oc_log "teardown: every resource in $RG"
	empty_group
	oc_pass "$RG emptied"
}

cmd_verify_empty() {
	oc_log "verify-empty: nothing is left in $RG"
	local left
	left="$(rg_resources)"
	[ -z "$left" ] || oc_fail "teardown left resources in $RG: $(echo "$left" | tr '\n' ' ')"
	oc_pass "$RG holds no resource"
}

case "${1:-}" in
	sweep) cmd_sweep ;;
	deploy) shift; cmd_deploy "$@" ;;
	assert) cmd_assert ;;
	collect) shift; cmd_collect "$@" ;;
	teardown) cmd_teardown ;;
	verify-empty) cmd_verify_empty ;;
	*) echo "usage: $0 sweep | deploy DEPLOYMENT VERSION | assert | collect DEPLOYMENT | teardown | verify-empty" >&2; exit 64 ;;
esac
