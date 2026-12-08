# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# What the stack's committed files say, asserted with no provider at all: the state prefix, the
# absence of the hosted service's domain, state and resources, no identity on the VM, and the
# ignore_changes that keep a new image or edited cloud-init from replacing the data.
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
    condition     = length(regexall("(?m)^prefix\\s*=\\s*\"alethia-selfhost/gcp\"", output.files["backend.hcl.example"])) == 1
    error_message = "the state prefix must default to alethia-selfhost/gcp."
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

  # No service account and no IAM grant: the VM never calls a Google API, so it holds no identity.
  # (Enabling APIs is left to the operator too: google_project_service changes the whole project.)
  assert {
    condition = alltrue([
      for f, body in output.files :
      !can(regex("resource \"google_(service_account|project_iam_|service_account_iam_|project_service\")|(?m)^\\s*service_account\\s*\\{", body))
    ])
    error_message = "the VM must stay without a service account or an IAM grant (least privilege)."
  }

  # A raw customer-supplied key would be written to the state file.
  assert {
    condition     = alltrue([for f, body in output.files : !can(regex("(?m)^\\s*(raw_key|rsa_encrypted_key|disk_encryption_key_raw)\\s*=", body))])
    error_message = "no raw disk key: the boot disk uses Google's key or a Cloud KMS key."
  }

  # The disk IS the data: a newer image must not replace it, and an edited cloud-init is not applied.
  assert {
    condition = (
      length(regexall("ignore_changes\\s*=\\s*\\[image\\]", output.files["main.tf"])) == 1 &&
      length(regexall("ignore_changes\\s*=\\s*\\[metadata\\[\"user-data\"\\]\\]", output.files["main.tf"])) == 1
    )
    error_message = "the boot disk must ignore image changes and the VM must ignore user-data changes."
  }
}
