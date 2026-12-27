# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only

output "repository_names" {
  description = "Repository names as a list, in the sorted order of their logical keys. Empty when no repository is created."
  value       = [for key, repo in module.ecr : repo.repository_name]

  precondition {
    condition     = local.region_code != ""
    error_message = "No short region code for ${var.aws_region}. Pass aws_region_code, or add the region to the table in modules/ecr/locals.tf."
  }

  precondition {
    condition     = length(local.invalid_repository_names) == 0
    error_message = "Every repository name must be 2 to 256 characters: lower-case letters and digits, separated by single '.', '_' or '-', with '/' between path parts. Invalid: ${join(", ", local.invalid_repository_names)}."
  }
}

output "repository_names_map" {
  description = "Repository name keyed by logical key. Empty when no repository is created."
  value       = { for key, repo in module.ecr : key => repo.repository_name }
}

output "repository_urls_map" {
  description = "Repository URL keyed by logical key, for example `{ app = \"111122223333.dkr.ecr.us-east-1.amazonaws.com/demo-app-images\" }`. Empty when no repository is created."
  value       = { for key, repo in module.ecr : key => repo.repository_url }
}

output "lifecycle_policy_document" {
  description = "The lifecycle policy JSON handed to every repository: `ecr_repository_lifecycle_policy` when set, otherwise the built-in policy. Present even when no repository is created."
  value       = local.lifecycle_policy
}

output "image_settings" {
  description = "Resolved image settings keyed by logical key: `image_tag_mutability` (`IMMUTABLE` or `MUTABLE`) and `image_scan_on_push` (bool)."
  value       = local.image_settings
}
