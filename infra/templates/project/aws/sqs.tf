module "sqs_dev" {
  source = "./modules/sqs-sns"
  count  = var.provision_sqs ? 1 : 0

  environment = var.environment
  sqs_queues  = var.sqs_queues
  sns_topics  = var.sns_topics

  sqs_username = var.sqs_username

  # The optional role is assumed by ServiceAccounts of this project's cluster, so its trust names
  # that cluster's OIDC provider. The provider is read with the same probe the IRSA roles in irsa.tf
  # use: an empty string when there is no cluster, and a renamed output stays a validation error.
  sqs_iam_role_name              = var.sqs_iam_role_name
  sqs_iam_role_oidc_provider_arn = try(module.eks[0].oidc_provider_arn, null) != null ? module.eks[0].oidc_provider_arn : ""
  sqs_iam_role_service_accounts  = var.sqs_iam_role_service_accounts

  global_tags = local.aws_default_tags
}
