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
