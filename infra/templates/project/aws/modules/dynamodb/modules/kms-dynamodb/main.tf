# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only

# A customer-managed symmetric key for one DynamoDB table, and its alias.
#
# The resource labels are part of existing state addresses and stay as they are.

data "aws_caller_identity" "current" {}

data "aws_partition" "current" {}

locals {
  account_id = data.aws_caller_identity.current.account_id
  partition  = data.aws_partition.current.partition

  # The actions DynamoDB needs on a table key.
  table_key_actions = [
    "kms:CreateGrant",
    "kms:Decrypt",
    "kms:DescribeKey",
    "kms:Encrypt",
    "kms:GenerateDataKey*",
    "kms:ReEncrypt*",
  ]
}

data "aws_iam_policy_document" "kms_dynamodb" {
  # Control of the key is delegated to the account's IAM policies.
  statement {
    sid       = "AccountRootFullAccess"
    effect    = "Allow"
    actions   = ["kms:*"]
    resources = ["*"]

    principals {
      type        = "AWS"
      identifiers = ["arn:${local.partition}:iam::${local.account_id}:root"]
    }
  }

  # Principals of this account may use the key, but only through DynamoDB.
  statement {
    sid       = "AccountUseThroughDynamoDB"
    effect    = "Allow"
    actions   = local.table_key_actions
    resources = ["*"]

    principals {
      type        = "AWS"
      identifiers = ["*"]
    }

    condition {
      test     = "StringLike"
      variable = "kms:ViaService"
      values   = ["dynamodb.*.amazonaws.com"]
    }

    condition {
      test     = "StringEquals"
      variable = "kms:CallerAccount"
      values   = [local.account_id]
    }
  }

  statement {
    sid       = "DynamoDBServiceUse"
    effect    = "Allow"
    actions   = local.table_key_actions
    resources = ["*"]

    principals {
      type        = "Service"
      identifiers = ["dynamodb.amazonaws.com"]
    }
  }

  # Trusted principals may use the key through DynamoDB, to read a table shared with them.
  dynamic "statement" {
    for_each = length(var.kms_trusted_principal_arns) > 0 ? [var.kms_trusted_principal_arns] : []

    content {
      sid       = "TrustedPrincipalUseThroughDynamoDB"
      effect    = "Allow"
      actions   = local.table_key_actions
      resources = ["*"]

      principals {
        type        = "AWS"
        identifiers = statement.value
      }

      condition {
        test     = "StringLike"
        variable = "kms:ViaService"
        values   = ["dynamodb.*.amazonaws.com"]
      }
    }
  }
}

resource "aws_kms_key" "kms_dynamodb" {
  description         = "DynamoDB encryption"
  enable_key_rotation = true
  policy              = data.aws_iam_policy_document.kms_dynamodb.json
}

resource "aws_kms_alias" "kms_dynamodb" {
  name          = var.kms_key_alias
  target_key_id = aws_kms_key.kms_dynamodb.key_id
}
