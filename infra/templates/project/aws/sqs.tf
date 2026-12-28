# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only

# SQS queues and SNS topics. The label says `dev` but the module serves every environment; it is
# part of existing state addresses, so it stays.
module "sqs_dev" {
  count  = var.provision_sqs ? 1 : 0
  source = "./modules/sqs-sns"

  environment = var.environment
  sqs_queues  = var.sqs_queues
  sns_topics  = var.sns_topics

  # Optional access: an IAM user, and an IAM role trusted by the listed ServiceAccounts through the
  # cluster's OIDC provider ("" when there is no cluster).
  sqs_username                   = var.sqs_username
  sqs_iam_role_name              = var.sqs_iam_role_name
  sqs_iam_role_oidc_provider_arn = try(module.eks[0].oidc_provider_arn, null) != null ? module.eks[0].oidc_provider_arn : ""
  sqs_iam_role_service_accounts  = var.sqs_iam_role_service_accounts

  global_tags = local.aws_default_tags
}
