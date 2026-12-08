# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# ── The one-click CI's Azure identity (EDN-H10-0b, #8988) ─────────────────────────────────────
# `.github/workflows/oneclick-azure.yml` deploys deploy/oneclick/azure-arm.json for real, checks it,
# and tears it down (editions spec §2.3 D7). This file gives that workflow somewhere to run and an
# identity that can reach nothing else:
#
#   * a FIXED resource group `alethia-oneclick-ci` in swedencentral, tagged owner=alethia. The
#     subscription is shared with another company (its rules allow writes only inside `alethia-*`
#     groups), so the group is the boundary, not the subscription;
#   * a SEPARATE Entra application + service principal. Not a credential on the e2e SP: that one
#     holds Contributor + User Access Administrator on the whole subscription (roles.tf), and a
#     template test must not be able to touch, or grant itself, anything outside its group;
#   * ONE federated credential, subject `repo:<repo>:environment:<oneclick env>` exactly. No wildcard
#     and no ref subject: the workflow selects the `oneclick` environment for dispatches and for
#     release tags alike, and the environment is the one place the trust is narrowed further;
#   * ONE role assignment: Contributor, scoped to that resource group. Contributor cannot write role
#     assignments, so the SP cannot widen itself, and the template creates none.
#
# Teardown deletes the resources in the group by tag (`alethia-ci=oneclick`) and leaves the group,
# which is why the group itself does NOT carry that tag: the sweep must never select it.
#
# The two properties that matter here — the subject is exact and the role stays inside the group —
# are `precondition`s, not `check`s: a check only warns (see checks.tf), and these must be
# un-appliable when wrong. oneclick.tftest.hcl proves both with mocked providers.

variable "oneclick_github_environment" {
  description = "The GitHub Actions environment oneclick-azure.yml selects. The one-click application trusts EXACTLY repo:<github_repo>:environment:<this>, and nothing else."
  type        = string
  default     = "oneclick"

  validation {
    condition     = can(regex("^[A-Za-z0-9_.-]+$", var.oneclick_github_environment))
    error_message = "oneclick_github_environment must be a plain environment name (no '*', ':' or spaces)."
  }
}

variable "oneclick_extra_owner_object_ids" {
  description = <<-EOT
    Entra object ids added BESIDE entra_owner_object_ids as owners of the one-click application and
    its service principal, and of nothing else in this stack. It holds the agent service principal
    `alethia-agent-ops`, whose Graph grant is Application.ReadWrite.OwnedBy: that permission manages
    only objects the caller OWNS, so without this the agent can create the application and then
    cannot add its service principal or federated credential (the first apply on 2026-12-08 failed
    exactly so, 403 "Request principal is not the owner"). The portal cannot add a service principal
    as an app owner, so it has to be set here, at creation.

    A fixed list, committed in terraform.tfvars, never "whoever runs the plan" (#4903). A service
    principal's object id is not personal data, unlike entra_owner_object_ids.
  EOT
  type        = list(string)
  default     = []

  validation {
    condition = alltrue([
      for id in var.oneclick_extra_owner_object_ids :
      can(regex("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", id))
    ])
    error_message = "oneclick_extra_owner_object_ids must be lowercase Entra object id GUIDs."
  }
}

variable "oneclick_location" {
  description = "Region of the one-click CI resource group. swedencentral per the editions spec §2.3 D7: the only EU region this subscription can deploy into today."
  type        = string
  default     = "swedencentral"
}

locals {
  oneclick_resource_group_name = "alethia-oneclick-ci"
  oneclick_subject             = "repo:${var.github_repo}:environment:${var.oneclick_github_environment}"
  oneclick_owners              = distinct(concat(var.entra_owner_object_ids, var.oneclick_extra_owner_object_ids))
}

resource "azurerm_resource_group" "oneclick_ci" {
  name     = local.oneclick_resource_group_name
  location = var.oneclick_location
  tags = {
    owner   = "alethia"
    purpose = "oneclick-ci"
    managed = "opentofu:infra/azure-e2e"
  }

  lifecycle {
    precondition {
      condition     = startswith(local.oneclick_resource_group_name, "alethia-")
      error_message = "the one-click CI resource group must be an alethia-* group: the subscription is shared and only alethia-* groups are ours."
    }
  }
}

resource "azuread_application" "oneclick_ci" {
  display_name = "alethia-oneclick-ci"
  description  = "Alethia one-click template CI (oneclick-azure.yml): Contributor on the alethia-oneclick-ci resource group only. Federated to GitHub OIDC (oneclick environment). See infra/azure-e2e/oneclick-ci.tf."
  owners       = local.oneclick_owners
}

resource "azuread_service_principal" "oneclick_ci" {
  client_id                    = azuread_application.oneclick_ci.client_id
  app_role_assignment_required = false
  owners                       = local.oneclick_owners
}

resource "azuread_application_federated_identity_credential" "oneclick_ci" {
  application_id = azuread_application.oneclick_ci.id
  display_name   = "gh-oidc-oneclick"
  description    = "GitHub Actions OIDC — ${local.oneclick_subject}"
  audiences      = [local.token_audience]
  issuer         = local.github_oidc_issuer
  subject        = local.oneclick_subject

  lifecycle {
    precondition {
      condition     = can(regex("^repo:[^:*/]+/[^:*/]+:environment:[^:*]+$", local.oneclick_subject))
      error_message = "the one-click federated subject must be exactly repo:<owner>/<repo>:environment:<env>, with no '*' and no ref subject."
    }
  }
}

resource "azurerm_role_assignment" "oneclick_ci_contributor" {
  scope                = azurerm_resource_group.oneclick_ci.id
  role_definition_name = "Contributor"
  principal_id         = azuread_service_principal.oneclick_ci.object_id
  principal_type       = "ServicePrincipal"

  lifecycle {
    precondition {
      condition     = azurerm_resource_group.oneclick_ci.id != local.subscription_scope && startswith(azurerm_resource_group.oneclick_ci.id, "${local.subscription_scope}/resourceGroups/")
      error_message = "the one-click SP's Contributor must be scoped to the alethia-oneclick-ci resource group, never the subscription or wider."
    }
  }
}

output "oneclick_azure_client_id" {
  description = "Set as the `oneclick` environment's Actions VARIABLE AZURE_CLIENT_ID (the ARM_CLIENT_ID oneclick-azure.yml federates into). Tenant and subscription are the e2e_azure_* outputs."
  value       = azuread_application.oneclick_ci.client_id
}

output "oneclick_resource_group_name" {
  description = "The one resource group oneclick-azure.yml deploys into and sweeps by tag."
  value       = azurerm_resource_group.oneclick_ci.name
}
