# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only

# Two WAFv2 web ACLs: a regional one for the load balancer and a CloudFront one, which AWS only
# accepts in us-east-1. Both are always instantiated and each turns itself off with its own switch.
# They share the rule inputs, and with them one priority space. Logging is off for a disabled ACL.

module "wafv2_application" {
  source = "./modules/wafv2"

  waf_enabled         = var.application_waf_enabled
  project             = var.project_name
  pid                 = var.project_name
  env                 = var.environment
  aws_region          = var.region
  web_acl_scope       = "REGIONAL"
  waf_attachment_type = "application"

  waf_default_action         = var.waf_default_action
  web_acl_cloudwatch_enabled = var.waf_webacl_cloudwatch_enabled
  sampled_requests_enabled   = var.waf_sampled_requests_enabled
  aws_waf_logging_enabled    = var.application_waf_enabled ? var.waf_logging_enabled : false
  waf_log_retention_days     = var.waf_log_retention_days

  aws_managed_waf_rule_groups    = var.aws_managed_waf_rule_groups
  custom_managed_waf_rule_groups = var.custom_managed_waf_rule_groups
  custom_rules                   = var.waf_custom_rules
  rate_limit_rules               = var.waf_rate_limit_rules
}

module "wafv2_cloudfront" {
  source = "./modules/wafv2"
  providers = {
    aws = aws.virginia
  }

  waf_enabled         = var.cloudfront_waf_enabled
  project             = var.project_name
  pid                 = var.project_name
  env                 = var.environment
  aws_region          = var.region
  web_acl_scope       = "CLOUDFRONT"
  waf_attachment_type = "cloudfront"

  waf_default_action         = var.waf_default_action
  web_acl_cloudwatch_enabled = var.waf_webacl_cloudwatch_enabled
  sampled_requests_enabled   = var.waf_sampled_requests_enabled
  aws_waf_logging_enabled    = var.cloudfront_waf_enabled ? var.waf_logging_enabled : false
  waf_log_retention_days     = var.waf_log_retention_days

  aws_managed_waf_rule_groups    = var.aws_managed_waf_rule_groups
  custom_managed_waf_rule_groups = var.custom_managed_waf_rule_groups
  custom_rules                   = var.waf_custom_rules
  rate_limit_rules               = var.waf_rate_limit_rules
}
