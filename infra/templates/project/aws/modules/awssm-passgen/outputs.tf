# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only

output "secret_arns" {
  description = "ARN of each secret, keyed by secret_name."
  value       = { for name, secret in aws_secretsmanager_secret.secret : name => secret.arn }
}

output "secret_names" {
  description = "Full deployed name of each secret (prefix, secret_name, suffix), keyed by secret_name."
  value       = { for name, secret in aws_secretsmanager_secret.secret : name => secret.name }
}

output "secret_versions" {
  description = "Id of the version this module wrote for each secret, keyed by secret_name. It is not the current version once something else has stored a newer value."
  value       = { for name, version in aws_secretsmanager_secret_version.version : name => version.version_id }
}
