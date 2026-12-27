# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only

data "aws_caller_identity" "current" {}

data "aws_partition" "current" {}

data "aws_region" "current" {}

locals {
  # Short region codes. They are part of deployed names, so an existing code never changes.
  # `ap-south-1` is `as0`, not a typo.
  region_codes = {
    "af-south-1"     = "fs1"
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
    "me-south-1"     = "ms1"
    "sa-east-1"      = "se1"
    "us-east-1"      = "ue1"
    "us-east-2"      = "ue2"
    "us-west-1"      = "uw1"
    "us-west-2"      = "uw2"
  }

  # Empty when the region has no code; the security group refuses to plan then.
  region_code = var.aws_region_code != null ? var.aws_region_code : lookup(local.region_codes, var.aws_region, "")

  # The stem of every name this module composes. The root's NAMING-004 (checks_naming.tf) composes
  # the same string to derive the four identifiers it passes in, so the two must stay identical.
  name_stem = "${local.region_code}-${var.environment}-${var.product_name}"

  security_group_name     = "${local.name_stem}-redis-cluster"
  replication_description = var.description != "" ? var.description : "Redis instance ${local.name_stem}"

  log_group_name         = "/aws/redis/redis-${local.name_stem}"
  firehose_role_name     = "role-${local.name_stem}"
  firehose_policy_name   = "policy-firehose-s3-${local.name_stem}"
  firehose_stream_name   = "firehose-${local.name_stem}"
  default_s3_logs_prefix = "elasticachelogs/AWSLogs/${data.aws_caller_identity.current.account_id}/RedisLogs/${data.aws_region.current.region}/"
  s3_logs_prefix         = var.s3_logs_prefix != "" ? var.s3_logs_prefix : local.default_s3_logs_prefix

  # The upstream module composes the subnet group's and the parameter group's names from these four
  # labels (`<namespace>-<environment>-<stage>-<name>`). Both names are fixed at creation.
  label_namespace   = "alethia"
  label_environment = local.region_code
  label_stage       = var.environment
  label_name        = var.product_name

  firehose_s3_enabled = var.firehose_logs_enabled && var.s3_logs_enabled

  # The module's own delivery entries: CloudWatch when on, else Firehose when on, else none.
  log_types = ["slow-log", "engine-log"]
  builtin_log_delivery = var.cloudwatch_logs_enabled ? [
    for log_type in local.log_types : {
      destination      = one(aws_cloudwatch_log_group.redis[*].name)
      destination_type = "cloudwatch-logs"
      log_format       = var.log_format
      log_type         = log_type
    }
    ] : var.firehose_logs_enabled ? [
    for log_type in local.log_types : {
      destination      = one(aws_kinesis_firehose_delivery_stream.redis[*].name)
      destination_type = "kinesis-firehose"
      log_format       = var.log_format
      log_type         = log_type
    }
  ] : []
  log_delivery = length(var.log_delivery_configuration) > 0 ? var.log_delivery_configuration : local.builtin_log_delivery
}
