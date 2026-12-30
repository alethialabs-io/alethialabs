# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only

# The cluster key encrypts the cluster's storage and its Performance Insights data. It has the
# account's default key policy and no alias.
resource "aws_kms_key" "rds" {
  description         = "RDS cluster encryption key"
  enable_key_rotation = true

  lifecycle {
    precondition {
      condition     = local.region_code != ""
      error_message = "No short region code for ${var.aws_region}. Pass aws_region_code, or add the region to the table in modules/rds/locals.tf."
    }

    # The derived identifier is shortened to fit (locals.tf), so this refuses only a caller's
    # rds_cluster_name, which is never rewritten.
    precondition {
      condition     = length(local.deployed_cluster_identifier) <= local.cluster_identifier_max && can(regex("^[a-z]", local.deployed_cluster_identifier))
      error_message = "The cluster identifier ${local.deployed_cluster_identifier} must start with a letter and be at most ${local.cluster_identifier_max} characters; it is ${length(local.deployed_cluster_identifier)}. ${var.rds_monitoring_role_enabled ? "The Enhanced Monitoring role is named <identifier>-enhanced-monitoring, and IAM allows 64. " : ""}Choose a shorter rds_cluster_name."
    }
  }
}

# The secret key encrypts the two credential secrets. Its policy has one statement, which hands
# the key to IAM in the account: a principal of that account may use the key when an IAM policy
# allows it.
resource "aws_kms_key" "rds_secret_kms_key" {
  description         = "KMS key to be used to encrypt the RDS secret values"
  enable_key_rotation = true

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid       = "Full Access for root account"
        Effect    = "Allow"
        Principal = { AWS = "arn:aws:iam::${var.aws_account_id}:root" }
        Action    = ["kms:*"]
        Resource  = "*"
      },
    ]
  })
}

resource "aws_kms_alias" "rds_secret_kms_key_alias" {
  name          = local.secret_key_alias
  target_key_id = aws_kms_key.rds_secret_kms_key.key_id
}
