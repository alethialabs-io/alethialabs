# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only

variable "custom_secrets" {
  type = list(object({
    secret_name      = string
    length           = optional(number)
    special          = optional(bool, false)
    override_special = optional(string)
    keepers          = optional(map(string), {})
    manual           = optional(bool, false)
    value            = optional(string)
  }))
  description = <<-EOT
    The Secrets Manager secrets to create, one per entry. Each entry gets a secret and a first value.

    - `secret_name`: short name. It keys every resource of the entry and is the middle part of the
      deployed name (`<secret_name_prefix><secret_name><secret_name_suffix>`). It must be unique.
    - `length`: length of the generated password. Required unless `manual` is true.
    - `special`: whether the generated password may hold special characters. Default false.
    - `override_special`: the special characters to draw from, when `special` is true.
    - `keepers`: values that, when any of them changes, make the entry generate a new password.
      Merged over the entry's map in `secret_keepers`.
    - `manual`: the value is entered by an operator after creation. No password is generated and
      the secret is seeded with the placeholder `editme`. The placeholder version is written
      once; a value an operator stores later is a newer version and is left alone.
    - `value`: an explicit first value. When set and not empty it is what the secret stores, for
      manual entries too. An empty string counts as not set.

    The first value is chosen in this order: `value`, then the placeholder for a manual entry, then
    the generated password. A password is generated for every entry that is not manual, whether or
    not `value` is set.

    Every value this module handles, generated passwords included, is recorded in the state in
    clear text. Keep the state in an encrypted backend with restricted access.
  EOT

  validation {
    condition     = length(distinct(var.custom_secrets[*].secret_name)) == length(var.custom_secrets)
    error_message = "Each custom_secrets entry needs its own secret_name: the name keys the secret's resources."
  }

  validation {
    condition     = alltrue([for s in var.custom_secrets : s.manual || s.length != null])
    error_message = "A custom_secrets entry that is not manual needs a length for its generated password. Missing on: ${join(", ", [for s in var.custom_secrets : s.secret_name if !s.manual && s.length == null])}."
  }
}

variable "secret_name_prefix" {
  type        = string
  default     = ""
  description = "Text placed directly before every `secret_name` in the deployed name, for example `ue1-production-demo-`. Nothing is added between the two, so include the separator."
}

variable "secret_name_suffix" {
  type        = string
  default     = ""
  description = "Text placed directly after every `secret_name` in the deployed name. Nothing is added between the two, so include the separator."
}

variable "secret_keepers" {
  type        = map(map(string))
  default     = {}
  description = "Per-secret rotation handles, keyed by `secret_name`. A secret's map is merged with the entry's own `keepers`, and the entry wins a shared key. Changing any value in the merged map generates a new password for that secret."
}
