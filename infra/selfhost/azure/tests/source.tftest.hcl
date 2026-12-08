# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# What the stack's committed files say, asserted with no provider at all: the state key, the
# absence of the hosted service's domain, state and resources, and the VM's one narrow identity.
# A separate file from posture.tftest.hcl because mock providers are per file, and this run's
# helper module must be offered none.

run "source" {
  command = plan

  module {
    source = "../modules/source-scan"
  }

  variables {
    dir = "."
  }

  assert {
    condition     = contains(keys(output.files), "main.tf") && contains(keys(output.files), "backend.hcl.example")
    error_message = "the source scan must see this stack's files."
  }

  assert {
    condition     = length(regexall("(?m)^key\\s*=\\s*\"alethia-selfhost/azure\\.tfstate\"", output.files["backend.hcl.example"])) == 1
    error_message = "the state key must default to alethia-selfhost/azure.tfstate."
  }

  # `legal@alethialabs.io` in the SPDX headers names no host, so an @ before the domain is allowed.
  assert {
    condition = alltrue([
      for f, body in output.files :
      !can(regex("(^|[^@])alethialabs\\.io|hetzner/terraform\\.tfstate|alethia-tofu-state-|alethiatfstate", body))
    ])
    error_message = "no file may name a hosted domain, a hosted state key or a hosted state account."
  }

  assert {
    condition = alltrue([
      for f, body in output.files :
      !contains(["mail.tf", "inbound-mail.tf", "access.tf"], f) && !can(regex("resource \"cloudflare_(email_routing|zero_trust_access|access_)", body))
    ])
    error_message = "the hosted stack's mail and access resources must not appear here."
  }

  # One identity (tunnel mode's), and two role assignments, both on the tunnel token's vault: the
  # VM reads its secrets, the deployer writes them. No grant reaches past that vault.
  assert {
    condition = alltrue([
      for f, body in output.files :
      length(regexall("resource \"azurerm_user_assigned_identity\"", body)) == (f == "main.tf" ? 1 : 0) &&
      length(regexall("resource \"azurerm_role_assignment\"", body)) == (f == "main.tf" ? 2 : 0)
    ])
    error_message = "the stack holds one user-assigned identity and two role assignments, in main.tf."
  }
  assert {
    condition = length(regexall("(?m)^\\s*scope\\s*=", output.files["main.tf"])) == 2 && alltrue([
      for m in regexall("(?m)^\\s*scope\\s*=\\s*(\\S+)", output.files["main.tf"]) : m[0] == "azurerm_key_vault.alethia[0].id"
    ])
    error_message = "every role assignment must be scoped to the tunnel token's vault, nothing broader."
  }
  assert {
    condition = alltrue([
      for m in regexall("(?m)^\\s*role_definition_name\\s*=\\s*\"([^\"]+)\"", output.files["main.tf"]) : contains(["Key Vault Secrets User", "Key Vault Secrets Officer"], m[0])
    ])
    error_message = "the only roles granted are Key Vault Secrets User (the VM) and Key Vault Secrets Officer (the deployer)."
  }
}
