# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only

# Log delivery. The entries the replication group receives are composed in locals.tf: CloudWatch
# when `cloudwatch_logs_enabled`, else Firehose when `firehose_logs_enabled`, unless the caller
# passes its own `log_delivery_configuration`.

resource "aws_cloudwatch_log_group" "redis" {
  count = var.cloudwatch_logs_enabled ? 1 : 0

  name              = local.log_group_name
  retention_in_days = var.cloudwatch_log_group_retention_in_days
}

################################################################################
# Firehose to S3
################################################################################

data "aws_s3_bucket" "engine_logs" {
  count = var.s3_logs_enabled ? 1 : 0

  bucket = var.s3_log_bucket_name
}

data "aws_iam_policy_document" "firehose_s3_policy" {
  count = var.s3_logs_enabled ? 1 : 0

  statement {
    sid    = "AllowBucketSync"
    effect = "Allow"
    actions = [
      "s3:AbortMultipartUpload",
      "s3:GetBucketLocation",
      "s3:GetObject",
      "s3:ListBucket",
      "s3:ListBucketMultipartUploads",
      "s3:PutObject",
    ]
    resources = [
      one(data.aws_s3_bucket.engine_logs[*].arn),
      "${one(data.aws_s3_bucket.engine_logs[*].arn)}/*",
    ]
  }
}

resource "aws_iam_policy" "s3_firehose_policy" {
  count = var.s3_logs_enabled ? 1 : 0

  name        = local.firehose_policy_name
  description = "Policy to allow kinesis firehose to write to destination s3 bucket for redis cluster ${var.redis_name}"
  policy      = one(data.aws_iam_policy_document.firehose_s3_policy[*].json)

  lifecycle {
    precondition {
      condition     = var.firehose_logs_enabled && var.s3_log_bucket_name != ""
      error_message = "s3_logs_enabled needs firehose_logs_enabled and s3_log_bucket_name: only the Firehose stream writes to the bucket."
    }
  }
}

resource "aws_iam_role" "firehose_role" {
  count = var.firehose_logs_enabled ? 1 : 0

  name = local.firehose_role_name

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect    = "Allow"
        Principal = { Service = "firehose.amazonaws.com" }
        Action    = "sts:AssumeRole"
      },
    ]
  })

  lifecycle {
    precondition {
      condition     = var.s3_logs_enabled && var.s3_log_bucket_name != ""
      error_message = "firehose_logs_enabled needs s3_logs_enabled and s3_log_bucket_name: the Firehose stream exists only to write the logs to that bucket."
    }
  }
}

resource "aws_iam_role_policy_attachment" "attach_s3_policy_to_firehose_role" {
  count = local.firehose_s3_enabled ? 1 : 0

  role       = one(aws_iam_role.firehose_role[*].name)
  policy_arn = one(aws_iam_policy.s3_firehose_policy[*].arn)
}

resource "aws_kinesis_firehose_delivery_stream" "redis" {
  count = local.firehose_s3_enabled ? 1 : 0

  name        = local.firehose_stream_name
  destination = "extended_s3"

  extended_s3_configuration {
    role_arn   = one(aws_iam_role.firehose_role[*].arn)
    bucket_arn = one(data.aws_s3_bucket.engine_logs[*].arn)
    prefix     = local.s3_logs_prefix
  }

  tags = {
    LogDeliveryEnabled = tostring(var.s3_logs_enabled)
  }

  lifecycle {
    ignore_changes = [tags["LogDeliveryEnabled"]]
  }
}
