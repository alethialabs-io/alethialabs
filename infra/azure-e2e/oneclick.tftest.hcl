# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# Proof that the one-click CI identity (oneclick-ci.tf, #8988) plans what it claims: one alethia-*
# resource group in swedencentral, one application with ONE exact environment subject, and ONE
# Contributor assignment scoped to that group — and that a wildcard subject or a role assignment
# outside the group cannot plan at all.
#
# Providers are mocked, so this needs no credentials:
#   tofu init -backend=false && tofu test -filter=oneclick.tftest.hcl

mock_provider "azurerm" {
  mock_data "azurerm_subscription" {
    defaults = { id = "/subscriptions/00000000-0000-0000-0000-000000000000" }
  }
  mock_resource "azurerm_resource_group" {
    defaults = { id = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/alethia-oneclick-ci" }
  }
}
mock_provider "azuread" {
  mock_data "azuread_client_config" {
    defaults = {
      object_id = "11111111-1111-1111-1111-111111111111"
      tenant_id = "22222222-2222-2222-2222-222222222222"
    }
  }
  mock_resource "azuread_application" {
    defaults = { id = "/applications/33333333-3333-3333-3333-333333333333", client_id = "44444444-4444-4444-4444-444444444444" }
  }
  mock_resource "azuread_service_principal" {
    defaults = { object_id = "55555555-5555-5555-5555-555555555555" }
  }
  mock_resource "azuread_group" {
    defaults = { object_id = "66666666-6666-6666-6666-666666666666", id = "/groups/66666666-6666-6666-6666-666666666666" }
  }
}

variables {
  subscription_id         = "00000000-0000-0000-0000-000000000000"
  e2e_budget_alert_emails = []
  entra_owner_object_ids  = ["77777777-7777-7777-7777-777777777777"]
  e2e_github_environment  = ""
  e2e_broker_issuer_url   = null
}

run "plans_one_group_one_subject_one_role" {
  command = plan

  # Literals, not locals: a change to any of these values must fail here, not pass by construction.
  assert {
    condition = alltrue([
      azurerm_resource_group.oneclick_ci.name == "alethia-oneclick-ci",
      azurerm_resource_group.oneclick_ci.location == "swedencentral",
      azurerm_resource_group.oneclick_ci.tags["owner"] == "alethia",
      !contains(keys(azurerm_resource_group.oneclick_ci.tags), "alethia-ci"),
    ])
    error_message = "the one-click group must be alethia-oneclick-ci in swedencentral, tagged owner=alethia, and NOT tagged alethia-ci (the teardown sweep selects that tag)."
  }

  assert {
    condition = alltrue([
      azuread_application_federated_identity_credential.oneclick_ci.subject == "repo:alethialabs-io/alethialabs:environment:oneclick",
      azuread_application_federated_identity_credential.oneclick_ci.issuer == "https://token.actions.githubusercontent.com",
      azuread_application_federated_identity_credential.oneclick_ci.audiences == tolist(["api://AzureADTokenExchange"]),
    ])
    error_message = "the one-click credential must pin subject repo:alethialabs-io/alethialabs:environment:oneclick, the GitHub issuer and the token-exchange audience exactly."
  }

  assert {
    condition = alltrue([
      azurerm_role_assignment.oneclick_ci_contributor.role_definition_name == "Contributor",
      azurerm_role_assignment.oneclick_ci_contributor.scope == "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/alethia-oneclick-ci",
      azurerm_role_assignment.oneclick_ci_contributor.principal_id == "55555555-5555-5555-5555-555555555555",
    ])
    error_message = "the one-click SP must hold Contributor on the alethia-oneclick-ci group and nothing wider."
  }

  # A fixed owner list, never "whoever runs the plan" (#4903): the maintainer list plus the committed
  # alethia-agent-ops object id from terraform.tfvars, which Application.ReadWrite.OwnedBy needs.
  assert {
    condition = alltrue([
      azuread_application.oneclick_ci.owners == toset(["77777777-7777-7777-7777-777777777777", "affa5ba7-8b65-4767-99a4-66fb67137546"]),
      azuread_service_principal.oneclick_ci.owners == toset(["77777777-7777-7777-7777-777777777777", "affa5ba7-8b65-4767-99a4-66fb67137546"]),
    ])
    error_message = "the one-click application and SP must be owned by entra_owner_object_ids plus oneclick_extra_owner_object_ids (alethia-agent-ops), not the planning identity."
  }

  # The extra owner reaches the one-click objects ONLY: every other application and SP keeps the
  # maintainer list alone.
  assert {
    condition = alltrue([
      azuread_application.e2e.owners == toset(["77777777-7777-7777-7777-777777777777"]),
      azuread_service_principal.e2e.owners == toset(["77777777-7777-7777-7777-777777777777"]),
      azuread_application.spend_reporter.owners == toset(["77777777-7777-7777-7777-777777777777"]),
      azuread_service_principal.spend_reporter.owners == toset(["77777777-7777-7777-7777-777777777777"]),
    ])
    error_message = "oneclick_extra_owner_object_ids must not become an owner of any other application or service principal in the stack."
  }

  # Additive: the e2e SP's own credentials are untouched by this file.
  assert {
    condition     = keys(azuread_application_federated_identity_credential.github) == ["ref"]
    error_message = "the one-click identity must not add to or change the e2e SP's GitHub credentials."
  }
}

# The variable refuses a wildcard before the precondition is even reached.
run "wildcard_environment_is_refused" {
  command = plan
  variables {
    oneclick_github_environment = "*"
  }
  expect_failures = [var.oneclick_github_environment]
}

# A role assignment scoped to the subscription instead of the group cannot plan.
run "subscription_scoped_role_is_refused" {
  command = plan
  override_resource {
    target = azurerm_resource_group.oneclick_ci
    values = { id = "/subscriptions/00000000-0000-0000-0000-000000000000" }
  }
  expect_failures = [azurerm_role_assignment.oneclick_ci_contributor]
}

# Without the extra list the owners fall back to the maintainer list alone.
run "no_extra_owners_means_maintainers_only" {
  command = plan
  variables {
    oneclick_extra_owner_object_ids = []
  }
  assert {
    condition     = azuread_application.oneclick_ci.owners == toset(["77777777-7777-7777-7777-777777777777"])
    error_message = "with no extra owners the one-click application must be owned by entra_owner_object_ids only."
  }
}

run "a_non_guid_extra_owner_is_refused" {
  command = plan
  variables {
    oneclick_extra_owner_object_ids = ["alethia-agent-ops"]
  }
  expect_failures = [var.oneclick_extra_owner_object_ids]
}
