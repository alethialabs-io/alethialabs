# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# Policy over the project templates' PLAN JSON (`tofu show -json` shape), run by conftest in
# .github/workflows/infra-templates.yml against the plans scripts/ci/plan-shape.mjs extracts from
# `tofu test -json -verbose`. Mocked providers, so a value a provider computes is UNKNOWN or noise.
# Every rule below therefore judges only values the CONFIG decides, and skips a value the plan marks
# unknown (`after_unknown`). A rule that fired on mock noise would be a rule nobody trusts.
#
# What each rule guards, and why it is a plan rule rather than a `tofu test` assertion: these are
# invariants over EVERY resource of a type, including resources nobody has written yet. A test
# names the resources its author knew about; a policy over the plan also catches the next one.
package main

import rego.v1

managed contains rc if {
	some rc in input.resource_changes
	rc.mode == "managed"
}

# known(rc, attr): the attribute is in the planned `after` and the plan does not mark it unknown.
known(rc, attr) if {
	_ = rc.change.after[attr]
	not rc.change.after_unknown[attr]
}

# ── 1. A plan from an empty state only creates. ───────────────────────────────────────────────────
# Every snapshotted run plans against an empty state, so any other action (delete, replace, update)
# means the config itself is incoherent — e.g. a resource keyed on a value that changes within the
# same plan. It would show up for a customer as a replace on their FIRST apply.
#
# The rule judges only plans that ARE from an empty state — none of its changes had a prior object
# (`change.before` is null throughout). A snapshotted run that plans over state an earlier `apply`
# run left (hetzner's image_cache_ownership.tftest.hcl, which pins a `forget`) is judged by the
# other rules, never mistaken for an incoherent fresh plan.
allowed_fresh_actions := {"create", "no-op", "read"}

stateful_plan if {
	some rc in managed
	rc.change.before != null
}

deny contains msg if {
	not stateful_plan
	some rc in managed
	some a in rc.change.actions
	not allowed_fresh_actions[a]
	msg := sprintf("%s: a plan from an empty state must only create, but this plans %v", [rc.address, rc.change.actions])
}

# ── 2. No broad Azure role at subscription or resource-group scope. ────────────────────────────────
# The connector identity is least-privilege by design (#9809). A template that grants Owner,
# Contributor or User Access Administrator over a whole subscription or group hands a workload
# identity the customer's estate. A grant on ONE resource (AGIC's Contributor on its gateway) is
# the documented pattern and passes; its scope is that resource's id.
broad_azure_roles := {"Owner", "Contributor", "User Access Administrator", "Role Based Access Control Administrator"}

deny contains msg if {
	some rc in managed
	rc.type == "azurerm_role_assignment"
	known(rc, "role_definition_name")
	known(rc, "scope")
	broad_azure_roles[rc.change.after.role_definition_name]
	regex.match(`(?i)^/subscriptions/[^/]+(/resourcegroups/[^/]+)?/?$`, rc.change.after.scope)
	msg := sprintf("%s: grants %q over a whole subscription or resource group (%s); grant it on the one resource that needs it", [rc.address, rc.change.after.role_definition_name, rc.change.after.scope])
}

# ── 3. No primitive GCP owner/editor role at project level. ───────────────────────────────────────
gcp_project_iam_types := {"google_project_iam_member", "google_project_iam_binding"}

gcp_primitive_roles := {"roles/owner", "roles/editor"}

deny contains msg if {
	some rc in managed
	gcp_project_iam_types[rc.type]
	known(rc, "role")
	gcp_primitive_roles[rc.change.after.role]
	msg := sprintf("%s: grants the primitive role %s on the project", [rc.address, rc.change.after.role])
}

# ── 4. No AWS AdministratorAccess attachment. ─────────────────────────────────────────────────────
deny contains msg if {
	some rc in managed
	rc.type == "aws_iam_role_policy_attachment"
	known(rc, "policy_arn")
	endswith(rc.change.after.policy_arn, ":policy/AdministratorAccess")
	msg := sprintf("%s: attaches AdministratorAccess", [rc.address])
}

# ── 5. The sweep/ownership tag reaches every tagged Azure and GCP resource. ────────────────────────
# The e2e sweepers and a customer's cost reports both find our resources by these keys
# (azure_base_tags / gcp_base_labels in each template's locals.tf). A resource that sets its own
# `tags`/`labels` map and drops them is invisible to both. AWS is not judged here: it carries the
# tags through provider `default_tags`, which a mocked plan cannot show (`tags_all` is computed).
#
# DENY: its first CI run (2026-12-22) measured zero misses on every snapshotted plan.
deny contains msg if {
	some rc in managed
	startswith(rc.type, "azurerm_")
	known(rc, "tags")
	is_object(rc.change.after.tags)
	not rc.change.after.tags.ManagedBy
	msg := sprintf("%s: sets tags without ManagedBy (azure_base_tags); the e2e sweep and cost reports cannot attribute it", [rc.address])
}

deny contains msg if {
	some rc in managed
	startswith(rc.type, "google_")
	known(rc, "labels")
	is_object(rc.change.after.labels)
	not rc.change.after.labels["managed-by"]
	msg := sprintf("%s: sets labels without managed-by (gcp_base_labels); the e2e sweep and cost reports cannot attribute it", [rc.address])
}

# ── 6. No admin kubeconfig stored in a Talos (hetzner) state. ─────────────────────────────────────
# A system:masters certificate cannot be revoked short of a CA rotation, and every consumer mints a
# fresh kubeconfig from the talosconfig at the point of use (packages/core/provisioner/
# talos_remint.go). A stored one is a standing admin credential in state and — through the provider's
# renewal window (siderolabs/terraform-provider-talos#203) — a pending change on every plan.
talos_plan if {
	some rc in managed
	startswith(rc.type, "talos_")
}

deny contains msg if {
	some rc in managed
	rc.type == "talos_cluster_kubeconfig"
	some a in rc.change.actions
	a in {"create", "update"}
	msg := sprintf("%s: a Talos state must not store an admin kubeconfig; mint it from the talosconfig at the point of use", [rc.address])
}

deny contains msg if {
	talos_plan
	input.output_changes.kubeconfig
	msg := "a Talos template must not output a kubeconfig: it would put a system:masters credential in state"
}

# ── 7. A shared Talos image-cache entry is never DELETED by a cluster's plan. ─────────────────────
# A cache entry (`alethia.io/cache=talos-image`, hetzner image.tf) is built by one cluster and booted
# from by every other cluster in the Hetzner project. The builder hands it off with
# `lifecycle { destroy = false }`, so leaving its config — `count` to 0, or a teardown — is a
# `forget`. A `delete` would take down the image other live environments depend on. The private
# per-cluster image (`talos_image_cache = "disabled"`, `cluster`-labelled, no cache label) is
# deleted with its cluster and is not this rule. The label string mirrors image.tf's
# `talos_image_cache_label_key` / `_value`.
deny contains msg if {
	some rc in managed
	rc.type == "imager_image"
	"delete" in rc.change.actions
	rc.change.before.labels["alethia.io/cache"] == "talos-image"
	msg := sprintf("%s: deletes a SHARED Talos image-cache entry other clusters boot from; it must be forgotten (lifecycle { destroy = false }), never deleted", [rc.address])
}
