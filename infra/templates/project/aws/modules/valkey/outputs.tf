# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only

# The upstream module returns each endpoint as a list of one { address, port } object.

output "valkey_primary_endpoint_address" {
  description = "Host name of the cache's endpoint, or null before it is known."
  value       = try(module.elasticache_serverless_valkey.serverless_cache_endpoint[0].address, null)
}

output "valkey_reader_endpoint_address" {
  description = "Host name of the cache's read-only endpoint, or null before it is known."
  value       = try(module.elasticache_serverless_valkey.serverless_cache_reader_endpoint[0].address, null)
}

output "valkey_port" {
  description = "Port of the cache's endpoint, or null before it is known."
  value       = try(module.elasticache_serverless_valkey.serverless_cache_endpoint[0].port, null)
}

output "cache_arn" {
  description = "ARN of the serverless cache."
  value       = module.elasticache_serverless_valkey.serverless_cache_arn
}

output "security_group_id" {
  description = "ID of the cache's security group."
  value       = aws_security_group.valkey_sg.id
}

output "user_name" {
  description = "Name (and id) of the cache user, or null when no user is created."
  value       = one(aws_elasticache_user.valkey_user[*].user_name)
}

output "user_group_id" {
  description = "ID of the user group attached to the cache, or null when no user is created."
  value       = one(aws_elasticache_user_group.valkey_users[*].user_group_id)
}

output "secret_name" {
  description = "Name of the Secrets Manager secret holding the user's credentials as JSON with `username` and `password`, or null when no user is created."
  value       = local.create_user ? local.user_name : null
}

output "secret_arn" {
  description = "ARN of that secret, or null when no user is created."
  value       = try(module.valkey_additional_secrets[0].secret_arns, null) != null ? module.valkey_additional_secrets[0].secret_arns[local.user_name] : null
}
