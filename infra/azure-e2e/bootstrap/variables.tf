# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only

variable "subscription_id" {
  description = "The DEDICATED e2e Azure subscription. MUST be the same subscription_id the parent infra/azure-e2e stack is applied into — the state then sits inside the same blast radius as the identity it describes."
  type        = string

  validation {
    condition     = can(regex("^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$", var.subscription_id))
    error_message = "subscription_id must be a GUID."
  }
}

variable "location" {
  description = "Azure region for the state resource group + storage account."
  type        = string
  default     = "germanywestcentral"
}

variable "state_resource_group_name" {
  description = "Resource group holding the state storage account. Matches `resource_group_name` in backend.hcl."
  type        = string
  default     = "alethia-tfstate"
}

variable "state_storage_account_name" {
  description = "Storage account holding the state container. Azure storage account names are GLOBALLY unique and allow ONLY lowercase letters and digits — no hyphens, 3-24 characters — so this is a fixed literal rather than anything derived. Change it if the default is taken; keep backend.hcl in step."
  type        = string
  default     = "alethiatfstate"

  validation {
    condition     = can(regex("^[a-z0-9]{3,24}$", var.state_storage_account_name))
    error_message = "state_storage_account_name must be 3-24 characters of lowercase letters and digits only (Azure's rule — no hyphens, no uppercase)."
  }
}

variable "state_container_name" {
  description = "Blob container holding the state blobs. Matches `container_name` in backend.hcl."
  type        = string
  default     = "tfstate"
}

variable "state_writer_principal_ids" {
  description = <<-EOT
    Entra object ids granted `Storage Blob Data Contributor` on the state account — the maintainers
    who run `tofu apply` against infra/azure-e2e.

    This is NOT optional decoration. The account is created with `shared_access_key_enabled = false`
    so that no storage key exists to leak, which means the ONLY way to read or write state is an
    Entra role assignment. Leave this empty and every `tofu init` against the real backend fails
    with a 403 that looks like a backend misconfiguration rather than a missing grant.

    Get yours with `az ad signed-in-user show --query id -o tsv`.
  EOT
  type        = list(string)
  default     = []
}

variable "state_writer_service_principal_ids" {
  description = <<-EOT
    Entra object ids of SERVICE PRINCIPALS granted `Storage Blob Data Contributor` on the state
    account, alongside the people in `state_writer_principal_ids`.

    A separate variable, with its value as the DEFAULT, because the two lists have different owners.
    `state_writer_principal_ids` holds personal object ids, so it is supplied from a gitignored
    `terraform.tfvars` and cannot carry a committed value: whatever that file sets replaces a default
    wholesale. A service principal's object id is not personal, so it is committed here, and a
    maintainer's tfvars cannot drop it by omission.

    The default is `alethia-agent-ops`, the service principal agents use in the Alethia e2e
    subscription (maintainer ruling 2026-12-03, #4903). It holds Contributor on the subscription,
    which is control plane only: without this grant its `tofu init` against the state account
    returns `403 AuthorizationPermissionMismatch`. Granting it needs `roleAssignments/write`, which
    Contributor lacks, so this stack is applied by an Owner.

    A fork applying this stack into its own subscription sets this to its own ids, or `[]`.
  EOT
  type        = list(string)
  default     = ["affa5ba7-8b65-4767-99a4-66fb67137546"] # alethia-agent-ops

  validation {
    condition = alltrue([
      for id in var.state_writer_service_principal_ids :
      can(regex("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", id))
    ])
    error_message = "state_writer_service_principal_ids must be lowercase Entra object id GUIDs."
  }
}

variable "state_network_allowed_cidrs" {
  description = <<-EOT
    Public IP ranges allowed to reach the state account. Non-empty flips the account's network
    default action to `Deny`, so ONLY these ranges (plus trusted Azure services) can reach it.

    REQUIRED, with no default, deliberately (#3290). `main.tf` reads
    `default_action = length(var.state_network_allowed_cidrs) > 0 ? "Deny" : "Allow"`, so this
    variable IS the account's network posture — and while it defaulted to `[]`, the UNSET value
    selected `Allow`. Every other empty default #3108 swept fails in the safe direction; this one
    inverted. Removing the default is the fix #3105 applied to `e2e_budget_alert_emails`: a bare
    `tofu plan`/`apply` now exits 1 with "No value for required variable" instead of choosing.

    WHAT THAT ENFORCES, exactly, because this is the comment somebody reads while deciding whether
    to widen the account: OpenTofu refuses to run without a value. That is all it does. It makes the
    posture CHOSEN; it does not make the account closed. `state_network_allowed_cidrs = []` is still
    a legal input and still selects `Allow` — deliberately, because this account is reached from a
    maintainer's laptop whose address changes with the network they are on, and a default-Deny with
    a stale allowlist locks the only person who can apply these stacks out of the state that
    describes them. Nothing here checks that a non-empty list is the RIGHT list, and no check block
    fires on `[]`.

    Unaffected either way, and the account's real wall: `shared_access_key_enabled = false`, so no
    storage key exists to steal and every request carries an Entra identity that must hold
    `Storage Blob Data Contributor` (see `state_writer_principal_ids`, which does have a check).

    Set your stable egress ranges, or `[]` to opt into `Allow` explicitly.
  EOT
  type        = list(string)
}

variable "state_retention_days" {
  description = "How long soft-deleted blobs and containers are recoverable. This is the recovery window for 'someone deleted the state', so it is deliberately generous."
  type        = number
  default     = 30

  validation {
    condition     = var.state_retention_days >= 7 && var.state_retention_days <= 365
    error_message = "state_retention_days must be between 7 and 365 (Azure's own bounds for blob soft delete)."
  }
}

variable "state_log_workspace_name" {
  description = "Log Analytics workspace receiving the state account's blob access logs (#4903). Unlike the storage account, this name is unique only within the resource group, so the default needs no escape hatch — but it is a variable because the resource group is."
  type        = string
  default     = "alethia-tfstate-access"

  validation {
    condition     = can(regex("^[a-zA-Z0-9][a-zA-Z0-9-]{2,61}[a-zA-Z0-9]$", var.state_log_workspace_name))
    error_message = "state_log_workspace_name must be 4-63 characters of letters, digits and hyphens, not starting or ending with a hyphen (Azure's rule for a Log Analytics workspace name)."
  }
}

variable "access_log_retention_days" {
  description = <<-EOT
    How long blob StorageRead/StorageWrite/StorageDelete records are kept in the workspace. This is
    the forensic window for "who read or wrote the e2e state".

    90 rather than the 30 used for `state_retention_days`, and the difference is deliberate.
    `state_retention_days` is sized for "I deleted the state blob this month and want it back"; an
    access question is not noticed that way. An unauthorized read of this state shows up as its
    CONSEQUENCES — a client id that moved, a role assignment that appeared — which surface weeks
    later, and a log that has already expired answers nothing.

    30 is Azure's floor for a PerGB2018 workspace, and the first 31 days of retention are included
    in the ingestion price; days 32-90 are billed per GB-month. The stacks are applied by hand a
    handful of times a year, so the workspace holds kilobytes and that difference is fractions of a
    euro. Do not tune this down for cost.
  EOT
  type        = number
  default     = 90

  validation {
    condition     = var.access_log_retention_days >= 30 && var.access_log_retention_days <= 730
    error_message = "access_log_retention_days must be between 30 and 730 (Azure's own bounds for Log Analytics interactive retention)."
  }
}
