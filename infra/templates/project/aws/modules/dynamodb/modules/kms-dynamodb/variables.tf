# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only

variable "kms_key_alias" {
  type        = string
  description = "Alias for the key, for example `alias/ddb-ue1-production-ledger`."

  validation {
    condition     = can(regex("^alias/[A-Za-z0-9:/_-]+$", var.kms_key_alias)) && !startswith(var.kms_key_alias, "alias/aws/")
    error_message = "kms_key_alias must start with 'alias/', hold only letters, digits, ':', '/', '_' and '-', and not start with 'alias/aws/'."
  }
}

variable "kms_trusted_principal_arns" {
  type        = list(string)
  default     = []
  nullable    = false
  description = "Principals, usually in other accounts, allowed to use the key through DynamoDB. Empty means none."
}
