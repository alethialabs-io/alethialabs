# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only

locals {
  # Deployed names. The Web ACL name forces replacement when it changes.
  web_acl_name    = "${var.project}-${var.env}-${var.waf_attachment_type}-security"
  log_group_name  = "aws-waf-logs-${local.web_acl_name}" # WAF only delivers to groups with this prefix
  log_policy_name = "${local.web_acl_name}-cloudwatch-policy"

  # Logging needs a Web ACL to log; without one the module creates no logging resource.
  logging_enabled = var.waf_enabled && var.aws_waf_logging_enabled

  bot_control_group = "AWSManagedRulesBotControlRuleSet"

  # The scope marker in a rule group ARN: `arn:aws:wafv2:<region>:<account>:regional/rulegroup/...`
  # or `...:global/rulegroup/...`. Each Web ACL takes the groups of its own scope.
  scope_marker = var.web_acl_scope == "CLOUDFRONT" ? ":global/" : ":regional/"
  custom_managed_groups = [
    for g in var.custom_managed_waf_rule_groups : g if strcontains(g.rule_group_arn, local.scope_marker)
  ]

  custom_rules = [
    for r in var.custom_rules : {
      name      = r.name
      priority  = r.priority
      action    = r.action
      statement = r.statement
      metrics   = try(r.visibility_config.cloudwatch_metrics_enabled, var.web_acl_cloudwatch_enabled)
      sampled   = try(r.visibility_config.sampled_requests_enabled, var.sampled_requests_enabled)
      metric    = try(r.visibility_config.metric_name, r.name)
    }
  ]

  # Every rule this Web ACL holds, of all four kinds. WAF rejects two rules with one name or one
  # priority; the Web ACL's preconditions refuse them at plan time instead.
  rule_names = concat(
    [for g in var.aws_managed_waf_rule_groups : g.name],
    [for g in local.custom_managed_groups : g.name],
    [for r in local.custom_rules : r.name],
    [for r in var.rate_limit_rules : r.name],
  )
  rule_priorities = concat(
    [for g in var.aws_managed_waf_rule_groups : g.priority],
    [for g in local.custom_managed_groups : g.priority],
    [for r in local.custom_rules : r.priority],
    [for r in var.rate_limit_rules : r.priority],
  )
}

# The custom-rule statement grammar, checked before the Web ACL is planned. Three levels:
#
#   level 0  a rule's `statement`: a match statement, `rate_based_statement`, or a logical statement
#   level 1  a member of a level-0 `and_statement`/`or_statement` (under `statements`), the
#            `statement` of a level-0 `not_statement`, or a `scope_down_statement`: a match
#            statement or a logical statement
#   level 2  a member of a level-1 logical statement: one of the four simple match statements
#
# Each statement object holds exactly one key. A key outside its level's set would render nothing,
# so it is refused here rather than at apply.
locals {
  match_statement_keys = [
    "byte_match_statement", "geo_match_statement", "ip_set_reference_statement", "label_match_statement",
    "regex_match_statement", "regex_pattern_set_reference_statement", "size_constraint_statement",
    "sqli_match_statement", "xss_match_statement",
  ]
  simple_match_statement_keys = ["byte_match_statement", "geo_match_statement", "ip_set_reference_statement", "label_match_statement"]
  logical_statement_keys      = ["and_statement", "or_statement", "not_statement"]

  level0_keys = concat(local.match_statement_keys, ["rate_based_statement"], local.logical_statement_keys)
  level1_keys = concat(local.match_statement_keys, local.logical_statement_keys)
  level2_keys = local.simple_match_statement_keys

  level0_statements = [for r in local.custom_rules : r.statement]
  level1_statements = flatten([
    for s in local.level0_statements : concat(
      try(s.and_statement.statements, []),
      try(s.or_statement.statements, []),
      [for v in [try(s.not_statement.statement, null)] : v if v != null],
      [for v in [try(s.rate_based_statement.scope_down_statement, null)] : v if v != null],
    )
  ])
  level2_statements = flatten([
    for s in local.level1_statements : concat(
      try(s.and_statement.statements, []),
      try(s.or_statement.statements, []),
      [for v in [try(s.not_statement.statement, null)] : v if v != null],
    )
  ])

  invalid_statements = concat(
    [for s in local.level0_statements : s if length(try(keys(s), [])) != 1 || length(setsubtract(try(keys(s), []), local.level0_keys)) > 0],
    [for s in local.level1_statements : s if length(try(keys(s), [])) != 1 || length(setsubtract(try(keys(s), []), local.level1_keys)) > 0],
    [for s in local.level2_statements : s if length(try(keys(s), [])) != 1 || length(setsubtract(try(keys(s), []), local.level2_keys)) > 0],
  )
}
