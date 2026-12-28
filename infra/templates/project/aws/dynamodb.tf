# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only

# Two independent table sets from the same module, each with its own switch and table list. They
# stay two calls because the labels are state addresses.

# Regional tables.
module "dynamodb" {
  count  = var.ddb_create ? 1 : 0
  source = "./modules/dynamodb"

  region              = var.region
  region_code         = local.aws_regions_short[var.region]
  environment         = var.environment
  assume_role_arn     = "arn:aws:iam::${var.aws_account_id}:role/role-alethia-deployment"
  table_configuration = var.ddb_table_configuration
}

# Global tables (replicated to the regions each table lists).
module "global_dynamodb" {
  count  = var.ddb_global_create ? 1 : 0
  source = "./modules/dynamodb"

  region              = var.region
  region_code         = local.aws_regions_short[var.region]
  environment         = var.environment
  assume_role_arn     = "arn:aws:iam::${var.aws_account_id}:role/role-alethia-deployment"
  table_configuration = var.ddb_global_table_configuration
}
