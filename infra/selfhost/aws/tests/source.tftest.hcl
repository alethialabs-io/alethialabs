# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# What the stack's committed files say, asserted with no provider at all: the state key, the
# absence of the hosted service's domain, state and resources, and a least-privilege identity.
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
    condition     = length(regexall("(?m)^key\\s*=\\s*\"alethia-selfhost/aws\\.tfstate\"", output.files["backend.hcl.example"])) == 1
    error_message = "the state key must default to alethia-selfhost/aws.tfstate."
  }

  # `legal@alethialabs.io` in the SPDX headers names no host, so an @ before the domain is allowed.
  assert {
    condition = alltrue([
      for f, body in output.files :
      !can(regex("(^|[^@])alethialabs\\.io|hetzner/terraform\\.tfstate|alethia-tofu-state-", body))
    ])
    error_message = "no file may name a hosted domain, the production state key or the hosted state bucket."
  }

  assert {
    condition = alltrue([
      for f, body in output.files :
      !contains(["mail.tf", "inbound-mail.tf", "access.tf"], f) && !can(regex("resource \"cloudflare_(email_routing|zero_trust_access|access_)", body))
    ])
    error_message = "the hosted stack's mail and access resources must not appear here."
  }

  # One SSM attachment and no other policy, inline or managed: a second would widen the instance
  # identity.
  assert {
    condition = alltrue([
      for f, body in output.files :
      length(regexall("resource \"aws_iam_(role_policy|policy|role_policy_attachment|policy_attachment)\"", body)) == (f == "main.tf" ? 1 : 0)
    ])
    error_message = "the instance identity must stay least-privilege: one SSM attachment, no other policy."
  }

  assert {
    condition     = alltrue([for f, body in output.files : !can(regex("(?m)^\\s*key_name\\s*=", body))])
    error_message = "no key pair: admin access is SSM Session Manager."
  }
}
