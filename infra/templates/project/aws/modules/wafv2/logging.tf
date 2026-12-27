# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only

# Web ACL traffic logs, delivered to a CloudWatch log group in the provider's region (WAF requires
# the group to be in the Web ACL's region; `us-east-1` for a CLOUDFRONT Web ACL). Created only
# while both the Web ACL and logging are on.

data "aws_caller_identity" "current" {}

data "aws_region" "current" {}

resource "aws_cloudwatch_log_group" "wafv2-cloudwatch-log-group" {
  count = local.logging_enabled ? 1 : 0

  name              = local.log_group_name
  retention_in_days = var.waf_log_retention_days
}

resource "aws_wafv2_web_acl_logging_configuration" "wafv2-logging-configs" {
  count = local.logging_enabled ? 1 : 0

  resource_arn            = aws_wafv2_web_acl.wafv2_web_acl[count.index].arn
  log_destination_configs = [aws_cloudwatch_log_group.wafv2-cloudwatch-log-group[count.index].arn]
}

# The log delivery service writes to the group on the account's behalf. The conditions limit it to
# deliveries from this account, in the log group's region.
data "aws_iam_policy_document" "wafv2-cloudwatch-iam-policy" {
  count = local.logging_enabled ? 1 : 0

  statement {
    effect = "Allow"

    principals {
      type        = "Service"
      identifiers = ["delivery.logs.amazonaws.com"]
    }

    actions   = ["logs:CreateLogStream", "logs:PutLogEvents"]
    resources = ["${aws_cloudwatch_log_group.wafv2-cloudwatch-log-group[count.index].arn}:*"]

    condition {
      test     = "ArnLike"
      variable = "aws:SourceArn"
      values   = ["arn:aws:logs:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:*"]
    }

    condition {
      test     = "StringEquals"
      variable = "aws:SourceAccount"
      values   = [data.aws_caller_identity.current.account_id]
    }
  }
}

resource "aws_cloudwatch_log_resource_policy" "wafv2-resource-policy" {
  count = local.logging_enabled ? 1 : 0

  policy_name     = local.log_policy_name
  policy_document = data.aws_iam_policy_document.wafv2-cloudwatch-iam-policy[count.index].json
}
