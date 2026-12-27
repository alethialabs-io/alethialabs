# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only

locals {
  create_user = var.sqs_username != ""
  create_role = var.sqs_iam_role_name != ""

  # The issuer as IAM writes it in a condition key: host and path, no scheme. An OIDC provider's
  # ARN ends in exactly that, so it is read from the ARN unless the caller gives it.
  oidc_issuer = trimprefix(
    var.sqs_iam_role_oidc_issuer != "" ? var.sqs_iam_role_oidc_issuer : replace(var.sqs_iam_role_oidc_provider_arn, "/^.*:oidc-provider\\//", ""),
    "https://",
  )
}

# What the user and the role may do: any SQS or SNS action, on the queues and topics created here.
# Dead-letter queues are not included.
data "aws_iam_policy_document" "sqsmq" {
  statement {
    effect  = "Allow"
    actions = ["sqs:*", "sns:*"]
    resources = concat(
      [for queue in aws_sqs_queue.sqs_queue : queue.arn],
      [for topic in aws_sns_topic.sns_topic : topic.arn],
    )
  }
}

# Who may assume the role: the listed ServiceAccounts of one cluster, through that cluster's OIDC
# provider and by web identity only. The token must be issued for STS (`aud`) and to one of the
# listed ServiceAccounts (`sub`); both are compared exactly.
data "aws_iam_policy_document" "assume" {
  dynamic "statement" {
    for_each = local.create_role ? [var.sqs_iam_role_oidc_provider_arn] : []

    content {
      effect  = "Allow"
      actions = ["sts:AssumeRoleWithWebIdentity"]

      principals {
        type        = "Federated"
        identifiers = [statement.value]
      }

      condition {
        test     = "StringEquals"
        variable = "${local.oidc_issuer}:sub"
        values   = [for sa in var.sqs_iam_role_service_accounts : "system:serviceaccount:${sa}"]
      }

      condition {
        test     = "StringEquals"
        variable = "${local.oidc_issuer}:aud"
        values   = ["sts.amazonaws.com"]
      }
    }
  }
}

resource "aws_iam_user" "sqs" {
  count = local.create_user ? 1 : 0

  name = var.sqs_username
  tags = var.global_tags
}

resource "aws_iam_access_key" "sqs" {
  count = local.create_user ? 1 : 0

  user = one(aws_iam_user.sqs[*].name)
}

resource "aws_iam_user_policy" "sns_granular_access" {
  count = local.create_user ? 1 : 0

  name   = "SQS-Granular-Access"
  user   = one(aws_iam_user.sqs[*].name)
  policy = data.aws_iam_policy_document.sqsmq.json
}

resource "aws_iam_role" "sqsmq" {
  count = local.create_role ? 1 : 0

  name               = var.sqs_iam_role_name
  assume_role_policy = data.aws_iam_policy_document.assume.json
  tags               = var.global_tags
}

resource "aws_iam_role_policy" "sqsmq" {
  count = local.create_role ? 1 : 0

  name   = "${var.sqs_iam_role_name}-policy"
  role   = one(aws_iam_role.sqsmq[*].id)
  policy = data.aws_iam_policy_document.sqsmq.json
}
