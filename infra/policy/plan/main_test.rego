# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# `conftest verify -p infra/policy/plan`. Each rule is shown to FIRE on the shape it exists for and
# to stay quiet on its documented neighbour — a rule nobody has seen fire is indistinguishable from
# no rule.
package main

import rego.v1

rc(t, actions, after, unknown) := {
	"address": sprintf("%s.x", [t]),
	"mode": "managed",
	"type": t,
	"change": {"actions": actions, "after": after, "after_unknown": unknown},
}

plan(changes) := {"resource_changes": changes}

test_fresh_create_passes if {
	count(deny) == 0 with input as plan([rc("aws_s3_bucket", ["create"], {}, {})])
}

test_fresh_replace_denied if {
	count(deny) == 1 with input as plan([rc("aws_s3_bucket", ["delete", "create"], {}, {})])
}

test_data_source_read_ignored if {
	count(deny) == 0 with input as plan([{"address": "data.x.y", "mode": "data", "type": "x", "change": {"actions": ["read"]}}])
}

test_contributor_on_resource_group_denied if {
	count(deny) == 1 with input as plan([rc("azurerm_role_assignment", ["create"], {"role_definition_name": "Contributor", "scope": "/subscriptions/0000/resourceGroups/rg-a"}, {})])
}

test_owner_on_subscription_denied if {
	count(deny) == 1 with input as plan([rc("azurerm_role_assignment", ["create"], {"role_definition_name": "Owner", "scope": "/subscriptions/0000"}, {})])
}

test_contributor_on_one_resource_passes if {
	count(deny) == 0 with input as plan([rc("azurerm_role_assignment", ["create"], {"role_definition_name": "Contributor", "scope": "/subscriptions/0000/resourceGroups/rg-a/providers/Microsoft.Network/applicationGateways/agw"}, {})])
}

test_unknown_scope_is_not_judged if {
	count(deny) == 0 with input as plan([rc("azurerm_role_assignment", ["create"], {"role_definition_name": "Contributor"}, {"scope": true})])
}

test_gcp_editor_denied if {
	count(deny) == 1 with input as plan([rc("google_project_iam_member", ["create"], {"role": "roles/editor"}, {})])
}

test_gcp_narrow_role_passes if {
	count(deny) == 0 with input as plan([rc("google_project_iam_member", ["create"], {"role": "roles/container.nodeServiceAccount"}, {})])
}

test_aws_admin_attachment_denied if {
	count(deny) == 1 with input as plan([rc("aws_iam_role_policy_attachment", ["create"], {"policy_arn": "arn:aws:iam::aws:policy/AdministratorAccess"}, {})])
}

test_azure_tags_without_managedby_denied if {
	count(deny) == 1 with input as plan([rc("azurerm_storage_account", ["create"], {"tags": {"Service": "x"}}, {})])
}

test_azure_tags_with_managedby_quiet if {
	count(deny) == 0 with input as plan([rc("azurerm_storage_account", ["create"], {"tags": {"ManagedBy": "opentofu"}}, {})])
}

test_gcp_labels_without_managed_by_denied if {
	count(deny) == 1 with input as plan([rc("google_storage_bucket", ["create"], {"labels": {"service": "x"}}, {})])
}

test_talos_stored_kubeconfig_denied if {
	count(deny) == 1 with input as plan([rc("talos_cluster_kubeconfig", ["create"], {}, {})])
}

test_talos_kubeconfig_forget_allowed if {
	# The migration's own plan: the resource is forgotten, never created or destroyed. (Rule 1 still
	# flags a non-create action in a FRESH plan; this rule must not add a second finding.)
	denials := deny with input as plan([rc("talos_cluster_kubeconfig", ["forget"], {}, {})])
	count([m | some m in denials; contains(m, "admin kubeconfig")]) == 0
}

test_talos_kubeconfig_output_denied if {
	count(deny) == 1 with input as {
		"resource_changes": [rc("talos_machine_secrets", ["create"], {}, {})],
		"output_changes": {"kubeconfig": {"actions": ["create"]}},
	}
}

test_kubeconfig_output_on_another_cloud_is_not_this_rule if {
	count(deny) == 0 with input as {
		"resource_changes": [rc("aws_eks_cluster", ["create"], {}, {})],
		"output_changes": {"kubeconfig": {"actions": ["create"]}},
	}
}

stateful_rc(t, actions, before) := {
	"address": sprintf("%s.x", [t]),
	"mode": "managed",
	"type": t,
	"change": {"actions": actions, "before": before, "after": null, "after_unknown": {}},
}

test_a_plan_over_state_is_not_judged_as_fresh if {
	# A forget (or an update) over state an earlier apply left is not an incoherent fresh plan.
	denials := deny with input as plan([stateful_rc("terraform_data", ["update"], {"input": "a"})])
	count([m | some m in denials; contains(m, "empty state")]) == 0
}

test_a_fresh_plan_is_still_judged_as_fresh if {
	# The scoping must not switch rule 1 off: no prior object anywhere, a non-create still fires.
	denials := deny with input as plan([rc("aws_s3_bucket", ["delete", "create"], {}, {})])
	count([m | some m in denials; contains(m, "empty state")]) == 1
}

test_deleting_a_shared_talos_cache_entry_denied if {
	denials := deny with input as plan([stateful_rc("imager_image", ["delete"], {"labels": {"alethia.io/cache": "talos-image", "alethia.io/talos-built-by": "acme-dev"}})])
	count([m | some m in denials; contains(m, "SHARED Talos image-cache entry")]) == 1
}

test_replacing_a_shared_talos_cache_entry_denied if {
	denials := deny with input as plan([stateful_rc("imager_image", ["delete", "create"], {"labels": {"alethia.io/cache": "talos-image"}})])
	count([m | some m in denials; contains(m, "SHARED Talos image-cache entry")]) == 1
}

test_forgetting_a_shared_talos_cache_entry_allowed if {
	count(deny) == 0 with input as plan([stateful_rc("imager_image", ["forget"], {"labels": {"alethia.io/cache": "talos-image"}})])
}

test_deleting_a_private_per_cluster_talos_image_allowed if {
	count(deny) == 0 with input as plan([stateful_rc("imager_image", ["delete"], {"labels": {"cluster": "acme-dev", "os": "talos"}})])
}
