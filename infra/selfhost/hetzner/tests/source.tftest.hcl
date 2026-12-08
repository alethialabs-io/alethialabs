# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# What the stack's committed files say, asserted with no provider at all: the state key, the
# absence of the hosted production stack's domain, state, names and resources, and the
# ignore_changes that keep an edited cloud-init, image or key from replacing the server.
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
    condition     = length(regexall("(?m)^key\\s*=\\s*\"alethia-selfhost/hetzner\\.tfstate\"", output.files["backend.hcl.example"])) == 1
    error_message = "the state key must default to alethia-selfhost/hetzner.tfstate."
  }

  # The production stack's state key is hetzner/terraform.tfstate and its server is alethia-cp: a
  # customer stack must name neither, so the two can never be confused or share state.
  # `legal@alethialabs.io` in the SPDX headers names no host, so an @ before the domain is allowed.
  assert {
    condition = alltrue([
      for f, body in output.files :
      !can(regex("(^|[^@])alethialabs\\.io|hetzner/terraform\\.tfstate|alethia-tofu-state-|\"alethia-cp\"|\"alethia-data\"", body))
    ])
    error_message = "no file may name a hosted domain, the production state key, the hosted state bucket or the production server and volume."
  }

  assert {
    condition = alltrue([
      for f, body in output.files :
      !contains(["mail.tf", "inbound-mail.tf", "access.tf"], f) && !can(regex("resource \"cloudflare_(email_routing|zero_trust_access|access_)", body))
    ])
    error_message = "the hosted stack's mail and access resources must not appear here."
  }

  # The provider token comes from HCLOUD_TOKEN, never a variable that would land in tfvars or a plan.
  assert {
    condition     = alltrue([for f, body in output.files : !can(regex("variable \"hcloud_token\"|(?m)^\\s*token\\s*=", body))])
    error_message = "the Hetzner token must come from HCLOUD_TOKEN, not a variable."
  }

  # On Hetzner a change to user_data, image or ssh_keys replaces the server, and its disk is the data.
  assert {
    condition     = length(regexall("ignore_changes\\s*=\\s*\\[user_data, image, ssh_keys\\]", output.files["main.tf"])) == 1
    error_message = "the server must ignore user_data, image and ssh_keys changes."
  }
}
