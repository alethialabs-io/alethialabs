# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# The Azure stack's promises, proven with mocked providers: no subscription, no Cloudflare token.
#   tofu init -backend=false && tofu test
# from infra/selfhost/azure. Every run plans one ingress mode.

mock_provider "azurerm" {
  # The provider checks IDs it is handed against Azure's ID format, even under a mock.
  mock_resource "azurerm_resource_group" {
    defaults = { id = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/alethia-selfhost" }
  }
  mock_resource "azurerm_subnet" {
    defaults = { id = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/alethia-selfhost/providers/Microsoft.Network/virtualNetworks/alethia-selfhost/subnets/default" }
  }
  mock_resource "azurerm_public_ip" {
    defaults = { id = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/alethia-selfhost/providers/Microsoft.Network/publicIPAddresses/alethia-selfhost" }
  }
  mock_resource "azurerm_network_interface" {
    defaults = { id = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/alethia-selfhost/providers/Microsoft.Network/networkInterfaces/alethia-selfhost" }
  }
  mock_resource "azurerm_network_security_group" {
    defaults = { id = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/alethia-selfhost/providers/Microsoft.Network/networkSecurityGroups/alethia-selfhost" }
  }
  mock_resource "azurerm_user_assigned_identity" {
    defaults = {
      id           = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/alethia-selfhost/providers/Microsoft.ManagedIdentity/userAssignedIdentities/alethia-selfhost-vm"
      client_id    = "11111111-1111-1111-1111-111111111111"
      principal_id = "22222222-2222-2222-2222-222222222222"
    }
  }
  mock_resource "azurerm_key_vault" {
    defaults = { id = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/alethia-selfhost/providers/Microsoft.KeyVault/vaults/alethia-selfhost-abc123" }
  }
  # existing_resource_group (#9332): the group read instead of created.
  mock_data "azurerm_resource_group" {
    defaults = {
      id       = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/alethia-oneclick-ci"
      location = "swedencentral"
    }
  }
  mock_data "azurerm_client_config" {
    defaults = {
      tenant_id = "33333333-3333-3333-3333-333333333333"
      object_id = "44444444-4444-4444-4444-444444444444"
    }
  }
}
mock_provider "cloudflare" {
  mock_data "cloudflare_zero_trust_tunnel_cloudflared_token" {
    defaults = { token = "mock-tunnel-token" }
  }
}
mock_provider "random" {
  mock_resource "random_string" {
    defaults = { result = "abc123" }
  }
}
mock_provider "time" {}

variables {
  alethia_version = "1.2.3"
  domain          = "alethia.example.com"
  dns_zone        = null
  # A throwaway public key whose private half was discarded; it only has to parse.
  ssh_public_key = "ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABAQDVYL+6kFLRZyS0xMmoVNISOQq9LfkHvMOlLuP359mI2gaANUa5/ErLcA+WDl6tZyuXPGxSB6iU0XykCWUjgkLwLfdK+UY4lUN/r/aehE09wyojknkKGxmnxPP+QrlY+B5kTuNq+kf/8wf19t6XXqyXhue/QtmbQynfxu3jzEPHsl86EwpBKnePCs1Il93MDJORvGq17s9DpV1Vfipmm388aHyzOam8MJKFxg8ryk9OOHVGvxoXqQZT7dYLMh0OBQApqMH69lecl/h68voGENbMRt+xfb1ZlGCA2BVtQMNZ0LgsqbkR8vtPvCeD/PBwMaCLq+1LxuXX32SmCWHqT76z mock-only"
}

run "direct_allows_only_web_ports" {
  command = plan

  assert {
    condition     = length(azurerm_network_security_rule.web) == 2
    error_message = "direct mode allows 80 and 443 inbound."
  }
  assert {
    condition = alltrue([
      for r in azurerm_network_security_rule.web :
      contains(["80", "443"], r.destination_port_range) && r.protocol == "Tcp" && r.access == "Allow" && r.direction == "Inbound"
    ])
    error_message = "only 80 and 443 may be allowed inbound; never 22, 3389 or a range."
  }
  assert {
    condition     = length(module.tunnel) == 0
    error_message = "direct mode must create no Cloudflare resource."
  }
  assert {
    condition     = length(azurerm_dns_a_record.alethia) == 0
    error_message = "with dns_zone = null, no record is created."
  }
}

run "posture_invariants" {
  command = plan

  assert {
    condition     = azurerm_linux_virtual_machine.alethia.secure_boot_enabled && azurerm_linux_virtual_machine.alethia.vtpm_enabled
    error_message = "Trusted Launch (secure boot and vTPM) must be on."
  }
  assert {
    condition     = azurerm_linux_virtual_machine.alethia.encryption_at_host_enabled
    error_message = "encryption at host must be on by default (managed disks are encrypted at rest by the platform regardless)."
  }
  assert {
    condition     = azurerm_linux_virtual_machine.alethia.disable_password_authentication
    error_message = "password login must stay disabled."
  }
  assert {
    condition     = length(azurerm_linux_virtual_machine.alethia.identity) == 0
    error_message = "in direct mode the VM carries no managed identity: nothing on it calls an Azure API."
  }
  assert {
    condition     = length(azurerm_key_vault.alethia) == 0 && length(azurerm_role_assignment.vm_secrets_user) == 0 && length(azurerm_role_assignment.deployer_secrets_officer) == 0
    error_message = "direct mode creates no vault and no role assignment."
  }
}

run "direct_installs_the_pinned_release" {
  command = plan

  assert {
    condition     = strcontains(base64decode(azurerm_linux_virtual_machine.alethia.custom_data), "INSTALL_REF='v1.2.3'") && strcontains(base64decode(azurerm_linux_virtual_machine.alethia.custom_data), "ALETHIA_VERSION_PIN='1.2.3'")
    error_message = "the VM must install tag v1.2.3 with ALETHIA_VERSION=1.2.3."
  }
  assert {
    condition     = !strcontains(base64decode(azurerm_linux_virtual_machine.alethia.custom_data), "cloudflared")
    error_message = "direct mode must not install cloudflared."
  }
}

run "direct_with_a_zone_creates_the_record" {
  command = plan

  variables {
    dns_zone = { name = "example.com", resource_group_name = "dns" }
  }

  assert {
    condition     = length(azurerm_dns_a_record.alethia) == 1 && azurerm_dns_a_record.alethia[0].name == "alethia" && azurerm_dns_a_record.alethia[0].zone_name == "example.com"
    error_message = "a zone creates the A record for domain, named relative to the zone."
  }
}

run "zone_apex_record_is_at" {
  command = plan

  variables {
    domain   = "example.com"
    dns_zone = { name = "example.com", resource_group_name = "dns" }
  }

  assert {
    condition     = azurerm_dns_a_record.alethia[0].name == "@"
    error_message = "a domain equal to the zone name is the apex record @."
  }
}

# `apply` against the mocks (nothing real is created): the tunnel token is read from a data source
# that waits on the tunnel's ID, so a plan cannot show the custom data yet.
run "tunnel_allows_nothing" {
  command = apply

  variables {
    ingress_mode = "cloudflare_tunnel"
    cloudflare = {
      account_id = "0123456789abcdef0123456789abcdef"
      zone_id    = "fedcba9876543210fedcba9876543210"
    }
  }

  assert {
    condition     = length(azurerm_network_security_rule.web) == 0
    error_message = "tunnel mode must have no inbound Allow rule."
  }
  assert {
    condition     = length(module.tunnel) == 1
    error_message = "tunnel mode creates the tunnel."
  }
  assert {
    condition     = strcontains(base64decode(azurerm_linux_virtual_machine.alethia.custom_data), "cloudflared-alethia.service")
    error_message = "tunnel mode runs cloudflared as a host service."
  }

  # The token: in Key Vault, never in the custom data.
  assert {
    condition     = !strcontains(base64decode(azurerm_linux_virtual_machine.alethia.custom_data), "mock-tunnel-token")
    error_message = "the tunnel token must not be in the custom data."
  }
  assert {
    condition     = azurerm_key_vault_secret.tunnel_token[0].value == "mock-tunnel-token" && azurerm_key_vault_secret.tunnel_token[0].key_vault_id == azurerm_key_vault.alethia[0].id
    error_message = "the token must be a secret in the stack's vault."
  }
  assert {
    condition     = azurerm_key_vault.alethia[0].rbac_authorization_enabled && azurerm_key_vault.alethia[0].purge_protection_enabled
    error_message = "the vault must use Azure RBAC and purge protection."
  }
  assert {
    condition     = azurerm_key_vault.alethia[0].name == "alethia-selfhost-abc123"
    error_message = "the vault name is the stack name plus the random suffix."
  }
  assert {
    condition     = strcontains(base64decode(azurerm_linux_virtual_machine.alethia.custom_data), "VAULT = \"alethia-selfhost-abc123\"") && strcontains(base64decode(azurerm_linux_virtual_machine.alethia.custom_data), "CLIENT_ID = \"11111111-1111-1111-1111-111111111111\"")
    error_message = "the VM must fetch the token from the stack's vault with its own identity."
  }

  # The VM's one identity reads the secrets of that vault only.
  assert {
    condition     = one(azurerm_linux_virtual_machine.alethia.identity).type == "UserAssigned" && length(one(azurerm_linux_virtual_machine.alethia.identity).identity_ids) == 1 && contains(one(azurerm_linux_virtual_machine.alethia.identity).identity_ids, azurerm_user_assigned_identity.vm[0].id)
    error_message = "in tunnel mode the VM carries exactly the one user-assigned identity."
  }
  assert {
    condition     = azurerm_role_assignment.vm_secrets_user[0].role_definition_name == "Key Vault Secrets User" && azurerm_role_assignment.vm_secrets_user[0].scope == azurerm_key_vault.alethia[0].id && azurerm_role_assignment.vm_secrets_user[0].principal_id == azurerm_user_assigned_identity.vm[0].principal_id
    error_message = "the VM identity holds Key Vault Secrets User on the token's vault only."
  }
  assert {
    condition     = azurerm_role_assignment.deployer_secrets_officer[0].scope == azurerm_key_vault.alethia[0].id && azurerm_role_assignment.deployer_secrets_officer[0].principal_id == "44444444-4444-4444-4444-444444444444"
    error_message = "the deployer's write access is scoped to the token's vault."
  }
}

run "tunnel_without_cloudflare_is_refused" {
  command = plan

  variables {
    ingress_mode = "cloudflare_tunnel"
  }

  expect_failures = [var.cloudflare]
}

run "zone_outside_domain_is_refused" {
  command = plan

  variables {
    domain   = "alethia.example.org"
    dns_zone = { name = "example.com", resource_group_name = "dns" }
  }

  expect_failures = [azurerm_linux_virtual_machine.alethia]
}

# Decoupled from the hosted service: the VM is pointed at no hosted domain. The file-level half
# (state key, hosted resources) is tests/source.tftest.hcl.
run "decoupled_from_the_hosted_service" {
  command = plan

  assert {
    condition     = !can(regex("(^|[^@])alethialabs\\.io", base64decode(azurerm_linux_virtual_machine.alethia.custom_data)))
    error_message = "the VM must not be pointed at a hosted Alethia domain."
  }
}

# extra_tags (#9332): a CI run tags every resource for its scoped role and its sweep.
run "extra_tags_merge_under_the_stacks_own" {
  command = plan

  variables {
    extra_tags = { "alethia-ci" = "selfhost-stack", project = "not-alethia" }
  }

  assert {
    condition     = lookup(azurerm_linux_virtual_machine.alethia.tags, "alethia-ci", "") == "selfhost-stack" && lookup(azurerm_linux_virtual_machine.alethia.tags, "project", "") == "alethia"
    error_message = "extra_tags reach the VM, and the stack's own tags win on a clash."
  }
}

# existing_resource_group (#9332): a CI identity that is Contributor on one group only can apply the
# stack into that group; the stack must not try to create one.
run "existing_resource_group_creates_none" {
  command = plan

  variables {
    existing_resource_group = "alethia-oneclick-ci"
  }

  assert {
    condition     = length(azurerm_resource_group.alethia) == 0 && azurerm_linux_virtual_machine.alethia.resource_group_name == "alethia-oneclick-ci"
    error_message = "with existing_resource_group set, the stack creates no group and deploys into that one."
  }
}
