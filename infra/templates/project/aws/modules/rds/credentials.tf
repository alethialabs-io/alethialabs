# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only

# Both passwords are generated once and never rotated. They are kept in the state and in the
# secrets. Any change to an argument of a random_password generates a new password, which for the
# master password changes the cluster's admin password.

# The cluster's admin password.
resource "random_password" "dbpass" {
  length  = 32
  special = false
}

# The master secret: JSON with exactly `username` and `password`.
resource "aws_secretsmanager_secret" "dbsecret" {
  name                    = local.master_secret_name
  description             = "RDS Master credentials"
  kms_key_id              = aws_kms_key.rds_secret_kms_key.arn
  recovery_window_in_days = 0

  tags = var.rds_tags
}

resource "aws_secretsmanager_secret_version" "dbsecret_version" {
  secret_id = aws_secretsmanager_secret.dbsecret.id
  secret_string = jsonencode({
    username = var.rds_default_username
    password = random_password.dbpass.result
  })
}

# The extra password, generated only when the caller gives none.
resource "random_password" "dbpass_extra" {
  count = var.rds_extra_credentials.password == null ? 1 : 0

  length  = 32
  special = false
}

# The extra secret: JSON with exactly `username`, `password` and `database`. Nothing in this module
# creates that user or database in the engine; the values are for a bootstrap step that does.
resource "aws_secretsmanager_secret" "dbsecret_extra" {
  name                    = local.extra_secret_name
  description             = "RDS Extra credentials"
  kms_key_id              = aws_kms_key.rds_secret_kms_key.arn
  recovery_window_in_days = 0

  tags = var.rds_tags
}

resource "aws_secretsmanager_secret_version" "dbsecret_extra_version" {
  secret_id = aws_secretsmanager_secret.dbsecret_extra.id
  secret_string = jsonencode({
    username = var.rds_extra_credentials.username
    password = local.extra_password
    database = var.rds_extra_credentials.database
  })
}
