# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only

# DynamoDB tables, one per table_configuration entry, each built by the published table module.
#
# Every label below and every for_each key (table_name_suffix) is part of an existing state
# address. The upstream source and its 0.37 line decide the addresses inside module.dynamodb_table.

locals {
  # Region name to the three-character code used in deployed names. These codes are inside existing
  # table names and must not change. Used only when the caller does not pass region_code.
  region_codes = {
    "ap-east-1"      = "ae1"
    "ap-northeast-1" = "an1"
    "ap-northeast-2" = "an2"
    "ap-northeast-3" = "an3"
    "ap-south-1"     = "as0"
    "ap-southeast-1" = "as1"
    "ap-southeast-2" = "as2"
    "ca-central-1"   = "cc1"
    "eu-central-1"   = "ec1"
    "eu-north-1"     = "en1"
    "eu-south-1"     = "es1"
    "eu-west-1"      = "ew1"
    "eu-west-2"      = "ew2"
    "eu-west-3"      = "ew3"
    "af-south-1"     = "fs1"
    "me-south-1"     = "ms1"
    "sa-east-1"      = "se1"
    "us-east-1"      = "ue1"
    "us-east-2"      = "ue2"
    "us-west-1"      = "uw1"
    "us-west-2"      = "uw2"
  }

  region_code = coalesce(var.region_code, lookup(local.region_codes, var.region, null))

  tables = { for table in var.table_configuration : table.table_name_suffix => table }

  # A regional table carries the region code; a global table carries the word `global` instead.
  # Neither carries the project name.
  table_names = {
    for suffix, table in local.tables : suffix => (
      table.table_type == "global"
      ? "ddb-global-${var.environment}-${suffix}"
      : "ddb-${local.region_code}-${var.environment}-${suffix}"
    )
  }

  # An empty principal list is treated like none at all, so no policy without a principal is made.
  trusted_principals = {
    for suffix, table in local.tables : suffix => table.trusted_principal_arns
    if try(length(table.trusted_principal_arns), 0) > 0
  }
}

# The key is created for every table that asks for one, whether or not the table then uses it.
module "dynamodb_kms" {
  source = "./modules/kms-dynamodb/"

  for_each = { for suffix, table in local.tables : suffix => table if table.custom_kms_key_create }

  kms_key_alias              = "alias/${local.table_names[each.key]}"
  kms_trusted_principal_arns = lookup(local.trusted_principals, each.key, [])
}

module "dynamodb_table" {
  source  = "cloudposse/dynamodb/aws"
  version = "~> 0.37.0"

  for_each = local.tables

  table_name = local.table_names[each.key]

  hash_key                      = each.value.hash_key
  hash_key_type                 = each.value.hash_key_type
  range_key                     = each.value.range_key
  range_key_type                = each.value.range_key_type
  enable_autoscaler             = each.value.enable_autoscaler
  dynamodb_attributes           = each.value.dynamodb_attributes
  global_secondary_index_map    = each.value.global_secondary_index_map
  local_secondary_index_map     = each.value.local_secondary_index_map
  replicas                      = each.value.replicas
  tags_enabled                  = each.value.tags_enabled
  billing_mode                  = each.value.billing_mode
  enable_point_in_time_recovery = each.value.enable_point_in_time_recovery
  ttl_enabled                   = each.value.ttl_enabled
  ttl_attribute                 = each.value.ttl_attribute
  deletion_protection_enabled   = each.value.deletion_protection_enabled

  # Replication reads the stream, so a global table records new and old images.
  stream_view_type = each.value.table_type == "global" ? "NEW_AND_OLD_IMAGES" : ""

  # Null leaves the table on the AWS-managed DynamoDB key.
  server_side_encryption_kms_key_arn = (
    each.value.custom_kms_key_create && each.value.custom_kms_key_use
    ? module.dynamodb_kms[each.key].kms_key_arn
    : null
  )
}

# Records a global table's deletion protection and replica regions, and is replaced when either
# changes. It creates nothing in AWS and runs nothing; it is kept so that existing state holds no
# orphaned entry.
resource "null_resource" "replica_deletion_protection" {
  for_each = { for suffix, table in local.tables : suffix => table if table.table_type == "global" }

  triggers = {
    deletion_protection_enabled = tostring(each.value.deletion_protection_enabled)
    replicas                    = join(",", each.value.replicas)
  }

  depends_on = [module.dynamodb_table]
}

data "aws_iam_policy_document" "dynamodb_table" {
  for_each = local.trusted_principals

  statement {
    sid    = "TrustedPrincipalItemAccess"
    effect = "Allow"

    principals {
      type        = "AWS"
      identifiers = each.value
    }

    actions = [
      "dynamodb:BatchGetItem",
      "dynamodb:BatchWriteItem",
      "dynamodb:DeleteItem",
      "dynamodb:DescribeTable",
      "dynamodb:GetItem",
      "dynamodb:PutItem",
      "dynamodb:Query",
      "dynamodb:Scan",
      "dynamodb:UpdateItem",
    ]

    # The table, and everything under it: its indexes and streams.
    resources = [
      module.dynamodb_table[each.key].table_arn,
      "${module.dynamodb_table[each.key].table_arn}/*",
    ]
  }
}

resource "aws_dynamodb_resource_policy" "dynamodb_table" {
  for_each = local.trusted_principals

  resource_arn = module.dynamodb_table[each.key].table_arn
  policy       = data.aws_iam_policy_document.dynamodb_table[each.key].json
}
