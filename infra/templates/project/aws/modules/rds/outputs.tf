# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only

output "rds_cluster_endpoint" {
  description = "Writer endpoint of the cluster."
  value       = module.aurora_serverless_v2.endpoint
}

output "rds_cluster_reader_endpoint" {
  description = "Reader endpoint of the cluster, which spreads connections over its readers."
  value       = module.aurora_serverless_v2.reader_endpoint
}

output "rds_cluster_port" {
  description = "Port the cluster listens on."
  value       = var.rds_config.db_port
}

output "rds_cluster_security_group_id" {
  description = "ID of the cluster's security group."
  value       = module.aurora_serverless_v2.security_group_id
}

output "rds_cluster_identifier" {
  description = "Identifier of the cluster."
  value       = module.aurora_serverless_v2.cluster_identifier
}

output "rds_cluster_arn" {
  description = "ARN of the cluster."
  value       = module.aurora_serverless_v2.arn
}

output "rds_cluster_resource_id" {
  description = "Resource ID of the cluster (`cluster-…`), the form an `rds-db:connect` ARN names. An empty string, not null, when the cluster has none."
  value       = module.aurora_serverless_v2.cluster_resource_id
}

output "rds_master_credentials_secret_arn" {
  description = "ARN of the secret holding the admin credentials as JSON with `username` and `password`."
  value       = aws_secretsmanager_secret.dbsecret.arn
}

output "rds_master_credentials_secret_name" {
  description = "Name of the secret holding the admin credentials."
  value       = aws_secretsmanager_secret.dbsecret.name
}

output "rds_extra_credentials_secret_arn" {
  description = "ARN of the secret holding the extra credentials as JSON with `username`, `password` and `database`."
  value       = aws_secretsmanager_secret.dbsecret_extra.arn
}

output "rds_extra_credentials_secret_name" {
  description = "Name of the secret holding the extra credentials."
  value       = aws_secretsmanager_secret.dbsecret_extra.name
}

output "rds_credentials_kms_key_arn" {
  description = "ARN of the key that encrypts both credential secrets (not the cluster key). A reader of the secrets needs decrypt permission on it."
  value       = aws_kms_key.rds_secret_kms_key.arn
}
