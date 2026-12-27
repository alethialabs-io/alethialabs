# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only

output "redis_replication_group_arn" {
  description = "ARN of the replication group."
  value       = module.redis.arn
}

output "redis_replication_group_cluster_name" {
  description = "ID of the replication group."
  value       = module.redis.id
}

output "redis_host" {
  description = "DNS host name the upstream module creates for the cache; empty, since no zone is given."
  value       = module.redis.host
}

output "redis_port" {
  description = "Port of the cache."
  value       = module.redis.port
}

output "redis_member_clusters" {
  description = "IDs of the replication group's member clusters."
  value       = module.redis.member_clusters
}

output "redis_security_group_id" {
  description = "ID of the cache's security group."
  value       = aws_security_group.redis_cluster_sg.id
}

output "redis_security_group_name" {
  description = "Name of the cache's security group."
  value       = aws_security_group.redis_cluster_sg.name
}

output "redis_primary_endpoint_address" {
  description = "Host name clients connect to: the configuration endpoint in cluster mode, the primary endpoint otherwise."
  value       = module.redis.endpoint
}

output "redis_reader_endpoint_address" {
  description = "Host name of the read-only endpoint, or the primary endpoint when there is none."
  value       = module.redis.reader_endpoint_address
}

output "redis_engine_version_actual" {
  description = "Engine version the replication group runs."
  value       = module.redis.engine_version_actual
}

output "redis_policy_documents_for_tenants" {
  description = "JSON of each tenant's connect policy, keyed by tenant."
  value       = { for tenant, document in data.aws_iam_policy_document.redis_authnz_policy_documents : tenant => document.json }
}

output "redis_secret_kms_key_arn" {
  description = "ARN of the key the credential secret is encrypted with. A reader of the secret needs decrypt on it."
  value       = aws_kms_key.redis_secrets_kms_key.arn
}

output "redis_user_name" {
  description = "User name of the password user."
  value       = aws_elasticache_user.redis_password_user.user_name
}

output "redis_secret_name" {
  description = "Name of the Secrets Manager secret holding the password user's credentials as JSON with `username` and `password`."
  value       = var.redis_user_name
}

output "redis_secret_arn" {
  description = "ARN of that secret."
  value       = module.redis_additional_secrets.secret_arns[var.redis_user_name]
}
