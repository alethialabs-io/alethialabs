# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# The observable contract of modules/wafv2: the Web ACL's name, scope and default action, every
# kind of rule it renders, its logging resources, and the one root output that reads it. The module
# has no other suite.
#
# The module is loaded on its own in most runs, so each assertion reads the planned
# `aws_wafv2_web_acl` rather than an input. Rules are a set on the provider, so a rule is found by
# name: `one([for r in ...rule : r if r.name == "..."])`.
#
# `custom_rules` takes a statement tree. One rule of each match statement the module documents is
# planned here, plus the three logical statements, a scope-down inside a rate-based statement, one
# statement nested two levels deep (the depth the module accepts), every `field_to_match` target,
# and the statement shapes the module refuses at plan time.
#
# `custom_managed_waf_rule_groups` is planned for both scopes: each Web ACL takes the groups whose
# ARN carries its own scope.
#
# What a mocked plan cannot show: the log resource policy's document comes from an
# `aws_iam_policy_document` data source, which returns the mock's JSON. The run that checks the
# policy's region reads the data source's inputs instead.

mock_provider "aws" {
  mock_data "aws_iam_policy_document" {
    defaults = {
      json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}"
    }
  }
  mock_data "aws_caller_identity" {
    defaults = {
      account_id = "270587882865"
    }
  }
  mock_data "aws_region" {
    defaults = {
      region = "us-east-1"
    }
  }

  # The provider parses these as ARNs at plan time.
  mock_resource "aws_wafv2_web_acl" {
    defaults = {
      arn = "arn:aws:wafv2:us-east-1:270587882865:regional/webacl/mock/00000000-0000-0000-0000-000000000000"
    }
  }
  mock_resource "aws_cloudwatch_log_group" {
    defaults = {
      arn = "arn:aws:logs:us-east-1:270587882865:log-group:mock"
    }
  }
}

mock_provider "aws" {
  alias = "virginia"

  mock_data "aws_iam_policy_document" {
    defaults = {
      json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}"
    }
  }
  mock_data "aws_caller_identity" {
    defaults = {
      account_id = "270587882865"
    }
  }
  mock_resource "aws_wafv2_web_acl" {
    defaults = {
      arn = "arn:aws:wafv2:us-east-1:270587882865:global/webacl/mock/00000000-0000-0000-0000-000000000000"
    }
  }
  mock_resource "aws_cloudwatch_log_group" {
    defaults = {
      arn = "arn:aws:logs:us-east-1:270587882865:log-group:mock"
    }
  }
}

mock_provider "random" {}

# Root inputs, used by the runs that plan the whole template. A file-level value also reaches a
# module-level run when the module declares a variable of the same name: `waf_log_retention_days`
# below is one, so the module's own default for it (365) is not reachable from this file.
variables {
  aws_account_id = "270587882865"
  region         = "us-east-1"
  vpc_cidr       = "10.0.0.0/16"
  environment    = "production"
  project_name   = "alethia-nl"

  provision_eks = false
  provision_ecr = false
  create_rds    = false

  sqs_queues                       = {}
  sns_topics                       = {}
  create_elasticache_redis         = false
  redis_cluster_size               = 1
  redis_cluster_mode_enabled       = false
  redis_instance_type              = "cache.t3.micro"
  redis_engine_version             = "7.1"
  redis_family                     = "redis7"
  redis_allowed_cidr_blocks        = []
  redis_allowed_security_group_ids = []
  redis_cloudwatch_logs_enabled    = false
  custom_secrets                   = []
  ddb_table_configuration          = []
  ddb_global_table_configuration   = []
  waf_logging_enabled              = false
  waf_log_retention_days           = 14
  waf_sampled_requests_enabled     = false
  waf_webacl_cloudwatch_enabled    = false
}

################################################################################
# The module on its own: the Web ACL
################################################################################

run "a_web_acl_with_no_rules" {
  command = plan

  module {
    source = "./modules/wafv2"
  }

  variables {
    pid                 = "alethia-nl"
    project             = "alethia-nl"
    env                 = "production"
    aws_region          = "us-east-1"
    waf_attachment_type = "application"
    waf_enabled         = true
    web_acl_scope       = "REGIONAL"
  }

  assert {
    condition     = length(aws_wafv2_web_acl.wafv2_web_acl) == 1
    error_message = "waf_enabled must create exactly one Web ACL."
  }

  assert {
    condition     = aws_wafv2_web_acl.wafv2_web_acl[0].name == "alethia-nl-production-application-security"
    error_message = "The Web ACL is named '<project>-<env>-<attachment type>-security'. Got ${aws_wafv2_web_acl.wafv2_web_acl[0].name}."
  }

  assert {
    condition     = aws_wafv2_web_acl.wafv2_web_acl[0].scope == "REGIONAL"
    error_message = "web_acl_scope must reach the Web ACL."
  }

  assert {
    condition     = length(aws_wafv2_web_acl.wafv2_web_acl[0].default_action[0].allow) == 1 && length(aws_wafv2_web_acl.wafv2_web_acl[0].default_action[0].block) == 0
    error_message = "The default action defaults to allow."
  }

  assert {
    condition = alltrue([
      aws_wafv2_web_acl.wafv2_web_acl[0].visibility_config[0].metric_name == "WAF-Main",
      aws_wafv2_web_acl.wafv2_web_acl[0].visibility_config[0].cloudwatch_metrics_enabled == true,
      aws_wafv2_web_acl.wafv2_web_acl[0].visibility_config[0].sampled_requests_enabled == true,
    ])
    error_message = "The Web ACL's own metric is 'WAF-Main', with metrics and sampling on by default."
  }

  assert {
    condition     = length(aws_wafv2_web_acl.wafv2_web_acl[0].rule) == 0
    error_message = "With no rule input the Web ACL holds no rule."
  }

  assert {
    condition     = output.webacl_arn == aws_wafv2_web_acl.wafv2_web_acl[0].arn && output.webacl_id == aws_wafv2_web_acl.wafv2_web_acl[0].id
    error_message = "The module reports the Web ACL's ARN and id."
  }
}

run "the_default_action_can_block_and_the_flags_reach_every_visibility_config" {
  command = plan

  module {
    source = "./modules/wafv2"
  }

  variables {
    pid                        = "alethia-nl"
    project                    = "alethia-nl"
    env                        = "production"
    aws_region                 = "us-east-1"
    waf_attachment_type        = "cloudfront"
    waf_enabled                = true
    web_acl_scope              = "CLOUDFRONT"
    waf_default_action         = "block"
    web_acl_cloudwatch_enabled = false
    sampled_requests_enabled   = false
    aws_managed_waf_rule_groups = [
      { name = "AWSManagedRulesCommonRuleSet", priority = 10, action = "none" },
    ]
    custom_rules = [
      { name = "geo-block", priority = 30, action = "block", statement = { geo_match_statement = { country_codes = ["KP"] } } },
    ]
    rate_limit_rules = [
      { name = "per-ip", priority = 40, limit = 2000 },
    ]
  }

  assert {
    condition     = aws_wafv2_web_acl.wafv2_web_acl[0].name == "alethia-nl-production-cloudfront-security" && aws_wafv2_web_acl.wafv2_web_acl[0].scope == "CLOUDFRONT"
    error_message = "The attachment type is part of the name and the scope is the caller's."
  }

  assert {
    condition     = length(aws_wafv2_web_acl.wafv2_web_acl[0].default_action[0].block) == 1 && length(aws_wafv2_web_acl.wafv2_web_acl[0].default_action[0].allow) == 0
    error_message = "waf_default_action = block must plan a blocking default action."
  }

  assert {
    condition     = aws_wafv2_web_acl.wafv2_web_acl[0].visibility_config[0].cloudwatch_metrics_enabled == false && aws_wafv2_web_acl.wafv2_web_acl[0].visibility_config[0].sampled_requests_enabled == false
    error_message = "The two visibility flags must reach the Web ACL."
  }

  assert {
    condition     = length(aws_wafv2_web_acl.wafv2_web_acl[0].rule) == 3
    error_message = "One managed group, one custom rule and one rate limit must plan three rules."
  }

  assert {
    condition = alltrue([
      for r in aws_wafv2_web_acl.wafv2_web_acl[0].rule :
      r.visibility_config[0].cloudwatch_metrics_enabled == false && r.visibility_config[0].sampled_requests_enabled == false && r.visibility_config[0].metric_name == r.name
    ])
    error_message = "Every rule, of every kind, carries the two visibility flags and a metric named after the rule."
  }
}

run "a_disabled_web_acl_creates_nothing" {
  command = plan

  module {
    source = "./modules/wafv2"
  }

  variables {
    pid                     = "alethia-nl"
    project                 = "alethia-nl"
    env                     = "production"
    aws_region              = "us-east-1"
    waf_attachment_type     = "application"
    waf_enabled             = false
    web_acl_scope           = "REGIONAL"
    aws_waf_logging_enabled = false
  }

  assert {
    condition = alltrue([
      length(aws_wafv2_web_acl.wafv2_web_acl) == 0,
      length(aws_cloudwatch_log_group.wafv2-cloudwatch-log-group) == 0,
      length(aws_wafv2_web_acl_logging_configuration.wafv2-logging-configs) == 0,
      length(aws_cloudwatch_log_resource_policy.wafv2-resource-policy) == 0,
    ])
    error_message = "A disabled Web ACL with logging off must create no resource."
  }

  assert {
    condition     = output.webacl_arn == null && output.webacl_id == null
    error_message = "A disabled Web ACL reports null, not an empty string."
  }
}

################################################################################
# The module on its own: rules
################################################################################

run "aws_managed_rule_groups" {
  command = plan

  module {
    source = "./modules/wafv2"
  }

  variables {
    pid                 = "alethia-nl"
    project             = "alethia-nl"
    env                 = "production"
    aws_region          = "us-east-1"
    waf_attachment_type = "application"
    waf_enabled         = true
    web_acl_scope       = "REGIONAL"
    aws_managed_waf_rule_groups = [
      { name = "AWSManagedRulesCommonRuleSet", priority = 10, action = "none", rules_override_to_count = ["SizeRestrictions_BODY", "NoUserAgent_HEADER"] },
      { name = "AWSManagedRulesKnownBadInputsRuleSet", priority = 11, action = "count" },
      { name = "AWSManagedRulesBotControlRuleSet", priority = 20, action = "none" },
    ]
  }

  assert {
    condition     = toset([for r in aws_wafv2_web_acl.wafv2_web_acl[0].rule : "${r.priority}:${r.name}"]) == toset(["10:AWSManagedRulesCommonRuleSet", "11:AWSManagedRulesKnownBadInputsRuleSet", "20:AWSManagedRulesBotControlRuleSet"])
    error_message = "Each managed group becomes one rule with the group's name and priority."
  }

  assert {
    condition = alltrue([
      for r in aws_wafv2_web_acl.wafv2_web_acl[0].rule :
      r.statement[0].managed_rule_group_statement[0].vendor_name == "AWS" && r.statement[0].managed_rule_group_statement[0].name == r.name && length(r.action) == 0
    ])
    error_message = "A managed group is referenced by name under vendor AWS, and uses an override action rather than an action."
  }

  assert {
    condition = alltrue([
      length(one([for r in aws_wafv2_web_acl.wafv2_web_acl[0].rule : r if r.name == "AWSManagedRulesCommonRuleSet"]).override_action[0].none) == 1,
      length(one([for r in aws_wafv2_web_acl.wafv2_web_acl[0].rule : r if r.name == "AWSManagedRulesCommonRuleSet"]).override_action[0].count) == 0,
    ])
    error_message = "action = none must leave the group's own actions in force."
  }

  assert {
    condition = alltrue([
      length(one([for r in aws_wafv2_web_acl.wafv2_web_acl[0].rule : r if r.name == "AWSManagedRulesKnownBadInputsRuleSet"]).override_action[0].count) == 1,
      length(one([for r in aws_wafv2_web_acl.wafv2_web_acl[0].rule : r if r.name == "AWSManagedRulesKnownBadInputsRuleSet"]).override_action[0].none) == 0,
    ])
    error_message = "action = count must override the whole group to count."
  }

  assert {
    condition = toset([
      for o in one([for r in aws_wafv2_web_acl.wafv2_web_acl[0].rule : r if r.name == "AWSManagedRulesCommonRuleSet"]).statement[0].managed_rule_group_statement[0].rule_action_override :
      o.name if length(o.action_to_use[0].count) == 1
    ]) == toset(["SizeRestrictions_BODY", "NoUserAgent_HEADER"])
    error_message = "Each name in rules_override_to_count becomes a rule action override to count."
  }

  assert {
    condition     = length(one([for r in aws_wafv2_web_acl.wafv2_web_acl[0].rule : r if r.name == "AWSManagedRulesKnownBadInputsRuleSet"]).statement[0].managed_rule_group_statement[0].rule_action_override) == 0
    error_message = "A group with no rules_override_to_count has no rule action override."
  }

  assert {
    condition = alltrue([
      one([for r in aws_wafv2_web_acl.wafv2_web_acl[0].rule : r if r.name == "AWSManagedRulesBotControlRuleSet"]).statement[0].managed_rule_group_statement[0].managed_rule_group_configs[0].aws_managed_rules_bot_control_rule_set[0].inspection_level == "COMMON",
      one([for r in aws_wafv2_web_acl.wafv2_web_acl[0].rule : r if r.name == "AWSManagedRulesBotControlRuleSet"]).statement[0].managed_rule_group_statement[0].managed_rule_group_configs[0].aws_managed_rules_bot_control_rule_set[0].enable_machine_learning == true,
    ])
    error_message = "The Bot Control group gets its required config: inspection level COMMON unless set, machine learning on."
  }

  assert {
    condition     = length(one([for r in aws_wafv2_web_acl.wafv2_web_acl[0].rule : r if r.name == "AWSManagedRulesCommonRuleSet"]).statement[0].managed_rule_group_statement[0].managed_rule_group_configs) == 0
    error_message = "Only the Bot Control group gets a managed rule group config."
  }
}

run "the_bot_control_inspection_level_can_be_set" {
  command = plan

  module {
    source = "./modules/wafv2"
  }

  variables {
    pid                 = "alethia-nl"
    project             = "alethia-nl"
    env                 = "production"
    aws_region          = "us-east-1"
    waf_attachment_type = "application"
    waf_enabled         = true
    web_acl_scope       = "REGIONAL"
    aws_managed_waf_rule_groups = [
      { name = "AWSManagedRulesBotControlRuleSet", priority = 20, action = "none", inspection_level = "TARGETED" },
    ]
  }

  assert {
    condition     = one(aws_wafv2_web_acl.wafv2_web_acl[0].rule).statement[0].managed_rule_group_statement[0].managed_rule_group_configs[0].aws_managed_rules_bot_control_rule_set[0].inspection_level == "TARGETED"
    error_message = "inspection_level on the group must reach the Bot Control config."
  }
}

run "rate_limit_rules_in_the_short_form" {
  command = plan

  module {
    source = "./modules/wafv2"
  }

  variables {
    pid                 = "alethia-nl"
    project             = "alethia-nl"
    env                 = "production"
    aws_region          = "us-east-1"
    waf_attachment_type = "application"
    waf_enabled         = true
    web_acl_scope       = "REGIONAL"
    rate_limit_rules = [
      { name = "per-ip", priority = 40, limit = 2000 },
      { name = "per-forwarded-ip", priority = 41, limit = 100, action = "count", aggregate_key_type = "FORWARDED_IP", evaluation_window_sec = 60 },
    ]
  }

  assert {
    condition     = toset([for r in aws_wafv2_web_acl.wafv2_web_acl[0].rule : "${r.priority}:${r.name}"]) == toset(["40:per-ip", "41:per-forwarded-ip"])
    error_message = "Each rate limit becomes one rule with its name and priority."
  }

  assert {
    condition = alltrue([
      length(one([for r in aws_wafv2_web_acl.wafv2_web_acl[0].rule : r if r.name == "per-ip"]).action[0].block) == 1,
      one([for r in aws_wafv2_web_acl.wafv2_web_acl[0].rule : r if r.name == "per-ip"]).statement[0].rate_based_statement[0].limit == 2000,
      one([for r in aws_wafv2_web_acl.wafv2_web_acl[0].rule : r if r.name == "per-ip"]).statement[0].rate_based_statement[0].aggregate_key_type == "IP",
      one([for r in aws_wafv2_web_acl.wafv2_web_acl[0].rule : r if r.name == "per-ip"]).statement[0].rate_based_statement[0].evaluation_window_sec == null,
    ])
    error_message = "A rate limit that sets only a limit blocks, aggregates by IP and leaves the evaluation window unset."
  }

  assert {
    condition = alltrue([
      length(one([for r in aws_wafv2_web_acl.wafv2_web_acl[0].rule : r if r.name == "per-forwarded-ip"]).action[0].count) == 1,
      length(one([for r in aws_wafv2_web_acl.wafv2_web_acl[0].rule : r if r.name == "per-forwarded-ip"]).action[0].block) == 0,
      one([for r in aws_wafv2_web_acl.wafv2_web_acl[0].rule : r if r.name == "per-forwarded-ip"]).statement[0].rate_based_statement[0].limit == 100,
      one([for r in aws_wafv2_web_acl.wafv2_web_acl[0].rule : r if r.name == "per-forwarded-ip"]).statement[0].rate_based_statement[0].aggregate_key_type == "FORWARDED_IP",
      one([for r in aws_wafv2_web_acl.wafv2_web_acl[0].rule : r if r.name == "per-forwarded-ip"]).statement[0].rate_based_statement[0].evaluation_window_sec == 60,
    ])
    error_message = "action, aggregate_key_type and evaluation_window_sec must each reach the rule."
  }
}

run "custom_rule_actions" {
  command = plan

  module {
    source = "./modules/wafv2"
  }

  variables {
    pid                 = "alethia-nl"
    project             = "alethia-nl"
    env                 = "production"
    aws_region          = "us-east-1"
    waf_attachment_type = "application"
    waf_enabled         = true
    web_acl_scope       = "REGIONAL"
    custom_rules = [
      { name = "a-allow", priority = 1, action = "allow", statement = { geo_match_statement = { country_codes = ["NL"] } } },
      { name = "a-block", priority = 2, action = "block", statement = { geo_match_statement = { country_codes = ["KP"] } } },
      { name = "a-count", priority = 3, action = "count", statement = { geo_match_statement = { country_codes = ["BG"] } } },
      { name = "a-captcha", priority = 4, action = "captcha", statement = { geo_match_statement = { country_codes = ["IT"] } } },
      { name = "a-challenge", priority = 5, action = "challenge", statement = { geo_match_statement = { country_codes = ["DE"] } } },
    ]
  }

  assert {
    condition = alltrue([
      length(one([for r in aws_wafv2_web_acl.wafv2_web_acl[0].rule : r if r.name == "a-allow"]).action[0].allow) == 1,
      length(one([for r in aws_wafv2_web_acl.wafv2_web_acl[0].rule : r if r.name == "a-block"]).action[0].block) == 1,
      length(one([for r in aws_wafv2_web_acl.wafv2_web_acl[0].rule : r if r.name == "a-count"]).action[0].count) == 1,
      length(one([for r in aws_wafv2_web_acl.wafv2_web_acl[0].rule : r if r.name == "a-captcha"]).action[0].captcha) == 1,
      length(one([for r in aws_wafv2_web_acl.wafv2_web_acl[0].rule : r if r.name == "a-challenge"]).action[0].challenge) == 1,
    ])
    error_message = "Each of the five actions must plan its own action block."
  }

  assert {
    condition = alltrue([
      for r in aws_wafv2_web_acl.wafv2_web_acl[0].rule :
      length(r.action[0].allow) + length(r.action[0].block) + length(r.action[0].count) + length(r.action[0].captcha) + length(r.action[0].challenge) == 1 && length(r.override_action) == 0
    ])
    error_message = "A custom rule carries exactly one action and no override action."
  }

  assert {
    condition     = toset([for r in aws_wafv2_web_acl.wafv2_web_acl[0].rule : "${r.priority}:${r.name}"]) == toset(["1:a-allow", "2:a-block", "3:a-count", "4:a-captcha", "5:a-challenge"])
    error_message = "Each custom rule keeps its own name and priority."
  }
}

run "custom_rule_match_statements" {
  command = plan

  module {
    source = "./modules/wafv2"
  }

  variables {
    pid                 = "alethia-nl"
    project             = "alethia-nl"
    env                 = "production"
    aws_region          = "us-east-1"
    waf_attachment_type = "application"
    waf_enabled         = true
    web_acl_scope       = "REGIONAL"
    custom_rules = [
      {
        name     = "byte"
        priority = 1
        action   = "block"
        statement = {
          byte_match_statement = {
            search_string         = "/admin"
            positional_constraint = "STARTS_WITH"
            field_to_match        = { uri_path = {} }
            text_transformation   = [{ priority = 0, type = "LOWERCASE" }, { priority = 1, type = "URL_DECODE" }]
          }
        }
      },
      {
        name     = "geo"
        priority = 2
        action   = "block"
        statement = {
          geo_match_statement = {
            country_codes       = ["KP", "IR"]
            forwarded_ip_config = { header_name = "X-Forwarded-For", fallback_behavior = "MATCH" }
          }
        }
      },
      {
        name     = "ipset"
        priority = 3
        action   = "allow"
        statement = {
          ip_set_reference_statement = {
            arn = "arn:aws:wafv2:us-east-1:270587882865:regional/ipset/office/11111111-1111-1111-1111-111111111111"
          }
        }
      },
      {
        name     = "label"
        priority = 4
        action   = "count"
        statement = {
          label_match_statement = { scope = "LABEL", key = "awswaf:managed:aws:bot-control:bot:verified" }
        }
      },
      {
        name     = "regex"
        priority = 5
        action   = "block"
        statement = {
          regex_match_statement = {
            regex_string        = "^/internal/.*"
            field_to_match      = { uri_path = {} }
            text_transformation = [{ priority = 0, type = "NONE" }]
          }
        }
      },
      {
        name     = "regexset"
        priority = 6
        action   = "block"
        statement = {
          regex_pattern_set_reference_statement = {
            arn                 = "arn:aws:wafv2:us-east-1:270587882865:regional/regexpatternset/paths/22222222-2222-2222-2222-222222222222"
            field_to_match      = { single_header = { name = "user-agent" } }
            text_transformation = [{ priority = 0, type = "NONE" }]
          }
        }
      },
      {
        name     = "size"
        priority = 7
        action   = "block"
        statement = {
          size_constraint_statement = {
            comparison_operator = "GT"
            size                = 8192
            field_to_match      = { body = {} }
            text_transformation = [{ priority = 0, type = "NONE" }]
          }
        }
      },
      {
        name     = "sqli"
        priority = 8
        action   = "block"
        statement = {
          sqli_match_statement = {
            field_to_match      = { query_string = {} }
            text_transformation = [{ priority = 0, type = "URL_DECODE" }]
          }
        }
      },
      {
        name     = "xss"
        priority = 9
        action   = "block"
        statement = {
          xss_match_statement = {
            field_to_match      = { single_query_argument = { name = "q" } }
            text_transformation = [{ priority = 0, type = "HTML_ENTITY_DECODE" }]
          }
        }
      },
    ]
  }

  assert {
    condition     = length(aws_wafv2_web_acl.wafv2_web_acl[0].rule) == 9
    error_message = "Nine custom rules must plan nine rules."
  }

  assert {
    condition = alltrue([
      one([for r in aws_wafv2_web_acl.wafv2_web_acl[0].rule : r if r.name == "byte"]).statement[0].byte_match_statement[0].search_string == "/admin",
      one([for r in aws_wafv2_web_acl.wafv2_web_acl[0].rule : r if r.name == "byte"]).statement[0].byte_match_statement[0].positional_constraint == "STARTS_WITH",
      length(one([for r in aws_wafv2_web_acl.wafv2_web_acl[0].rule : r if r.name == "byte"]).statement[0].byte_match_statement[0].field_to_match[0].uri_path) == 1,
      toset([for t in one([for r in aws_wafv2_web_acl.wafv2_web_acl[0].rule : r if r.name == "byte"]).statement[0].byte_match_statement[0].text_transformation : "${t.priority}:${t.type}"]) == toset(["0:LOWERCASE", "1:URL_DECODE"]),
    ])
    error_message = "A byte match must carry its search string, constraint, field and every text transformation."
  }

  assert {
    condition = alltrue([
      toset(one([for r in aws_wafv2_web_acl.wafv2_web_acl[0].rule : r if r.name == "geo"]).statement[0].geo_match_statement[0].country_codes) == toset(["KP", "IR"]),
      one([for r in aws_wafv2_web_acl.wafv2_web_acl[0].rule : r if r.name == "geo"]).statement[0].geo_match_statement[0].forwarded_ip_config[0].header_name == "X-Forwarded-For",
      one([for r in aws_wafv2_web_acl.wafv2_web_acl[0].rule : r if r.name == "geo"]).statement[0].geo_match_statement[0].forwarded_ip_config[0].fallback_behavior == "MATCH",
    ])
    error_message = "A geo match must carry its country codes and its forwarded-IP config."
  }

  assert {
    condition     = one([for r in aws_wafv2_web_acl.wafv2_web_acl[0].rule : r if r.name == "ipset"]).statement[0].ip_set_reference_statement[0].arn == "arn:aws:wafv2:us-east-1:270587882865:regional/ipset/office/11111111-1111-1111-1111-111111111111"
    error_message = "An IP set reference must carry the set's ARN."
  }

  assert {
    condition = alltrue([
      one([for r in aws_wafv2_web_acl.wafv2_web_acl[0].rule : r if r.name == "label"]).statement[0].label_match_statement[0].scope == "LABEL",
      one([for r in aws_wafv2_web_acl.wafv2_web_acl[0].rule : r if r.name == "label"]).statement[0].label_match_statement[0].key == "awswaf:managed:aws:bot-control:bot:verified",
    ])
    error_message = "A label match must carry its scope and key."
  }

  assert {
    condition = alltrue([
      one([for r in aws_wafv2_web_acl.wafv2_web_acl[0].rule : r if r.name == "regex"]).statement[0].regex_match_statement[0].regex_string == "^/internal/.*",
      length(one([for r in aws_wafv2_web_acl.wafv2_web_acl[0].rule : r if r.name == "regex"]).statement[0].regex_match_statement[0].field_to_match[0].uri_path) == 1,
    ])
    error_message = "A regex match must carry its pattern and field."
  }

  assert {
    condition = alltrue([
      one([for r in aws_wafv2_web_acl.wafv2_web_acl[0].rule : r if r.name == "regexset"]).statement[0].regex_pattern_set_reference_statement[0].arn == "arn:aws:wafv2:us-east-1:270587882865:regional/regexpatternset/paths/22222222-2222-2222-2222-222222222222",
      one([for r in aws_wafv2_web_acl.wafv2_web_acl[0].rule : r if r.name == "regexset"]).statement[0].regex_pattern_set_reference_statement[0].field_to_match[0].single_header[0].name == "user-agent",
    ])
    error_message = "A regex pattern set reference must carry the set's ARN and its field."
  }

  assert {
    condition = alltrue([
      one([for r in aws_wafv2_web_acl.wafv2_web_acl[0].rule : r if r.name == "size"]).statement[0].size_constraint_statement[0].comparison_operator == "GT",
      one([for r in aws_wafv2_web_acl.wafv2_web_acl[0].rule : r if r.name == "size"]).statement[0].size_constraint_statement[0].size == 8192,
      one([for r in aws_wafv2_web_acl.wafv2_web_acl[0].rule : r if r.name == "size"]).statement[0].size_constraint_statement[0].field_to_match[0].body[0].oversize_handling == "CONTINUE",
    ])
    error_message = "A size constraint must carry its operator, size and field; a body field defaults to oversize handling CONTINUE."
  }

  assert {
    condition = alltrue([
      length(one([for r in aws_wafv2_web_acl.wafv2_web_acl[0].rule : r if r.name == "sqli"]).statement[0].sqli_match_statement[0].field_to_match[0].query_string) == 1,
      one(one([for r in aws_wafv2_web_acl.wafv2_web_acl[0].rule : r if r.name == "sqli"]).statement[0].sqli_match_statement[0].text_transformation).type == "URL_DECODE",
    ])
    error_message = "An SQL injection match must carry its field and text transformation."
  }

  assert {
    condition = alltrue([
      one([for r in aws_wafv2_web_acl.wafv2_web_acl[0].rule : r if r.name == "xss"]).statement[0].xss_match_statement[0].field_to_match[0].single_query_argument[0].name == "q",
      one(one([for r in aws_wafv2_web_acl.wafv2_web_acl[0].rule : r if r.name == "xss"]).statement[0].xss_match_statement[0].text_transformation).type == "HTML_ENTITY_DECODE",
    ])
    error_message = "A cross-site scripting match must carry its field and text transformation."
  }

  # Each rule holds the one statement type it asked for and no other.
  assert {
    condition = alltrue([
      for r in aws_wafv2_web_acl.wafv2_web_acl[0].rule : sum([
        length(r.statement[0].byte_match_statement),
        length(r.statement[0].geo_match_statement),
        length(r.statement[0].ip_set_reference_statement),
        length(r.statement[0].label_match_statement),
        length(r.statement[0].regex_match_statement),
        length(r.statement[0].regex_pattern_set_reference_statement),
        length(r.statement[0].size_constraint_statement),
        length(r.statement[0].sqli_match_statement),
        length(r.statement[0].xss_match_statement),
        length(r.statement[0].rate_based_statement),
        length(r.statement[0].and_statement),
        length(r.statement[0].or_statement),
        length(r.statement[0].not_statement),
        length(r.statement[0].managed_rule_group_statement),
        length(r.statement[0].rule_group_reference_statement),
      ]) == 1
    ])
    error_message = "A custom rule must render exactly the one statement it was given."
  }
}

run "custom_rule_rate_based_and_logical_statements" {
  command = plan

  module {
    source = "./modules/wafv2"
  }

  variables {
    pid                 = "alethia-nl"
    project             = "alethia-nl"
    env                 = "production"
    aws_region          = "us-east-1"
    waf_attachment_type = "application"
    waf_enabled         = true
    web_acl_scope       = "REGIONAL"
    custom_rules = [
      {
        name     = "rate-plain"
        priority = 1
        action   = "block"
        statement = {
          rate_based_statement = { limit = 500 }
        }
      },
      {
        name     = "rate-scoped"
        priority = 2
        action   = "block"
        statement = {
          rate_based_statement = {
            limit                 = 300
            aggregate_key_type    = "FORWARDED_IP"
            evaluation_window_sec = 120
            forwarded_ip_config   = { header_name = "X-Forwarded-For", fallback_behavior = "NO_MATCH" }
            scope_down_statement = {
              byte_match_statement = {
                search_string         = "/login"
                positional_constraint = "STARTS_WITH"
                field_to_match        = { uri_path = {} }
                text_transformation   = [{ priority = 0, type = "NONE" }]
              }
            }
          }
        }
      },
      {
        name     = "and"
        priority = 3
        action   = "block"
        statement = {
          and_statement = {
            statements = [
              { geo_match_statement = { country_codes = ["KP"] } },
              { label_match_statement = { scope = "LABEL", key = "site:suspect" } },
            ]
          }
        }
      },
      {
        name     = "or"
        priority = 4
        action   = "block"
        statement = {
          or_statement = {
            statements = [
              { geo_match_statement = { country_codes = ["KP"] } },
              { geo_match_statement = { country_codes = ["IR"] } },
            ]
          }
        }
      },
      {
        name     = "not"
        priority = 5
        action   = "block"
        statement = {
          not_statement = {
            statement = { geo_match_statement = { country_codes = ["NL", "BG"] } }
          }
        }
      },
      {
        name     = "nested"
        priority = 6
        action   = "block"
        statement = {
          and_statement = {
            statements = [
              { label_match_statement = { scope = "LABEL", key = "site:api" } },
              { not_statement = { statement = { geo_match_statement = { country_codes = ["NL"] } } } },
            ]
          }
        }
      },
    ]
  }

  assert {
    condition = alltrue([
      one([for r in aws_wafv2_web_acl.wafv2_web_acl[0].rule : r if r.name == "rate-plain"]).statement[0].rate_based_statement[0].limit == 500,
      one([for r in aws_wafv2_web_acl.wafv2_web_acl[0].rule : r if r.name == "rate-plain"]).statement[0].rate_based_statement[0].aggregate_key_type == "IP",
      one([for r in aws_wafv2_web_acl.wafv2_web_acl[0].rule : r if r.name == "rate-plain"]).statement[0].rate_based_statement[0].evaluation_window_sec == 300,
      length(one([for r in aws_wafv2_web_acl.wafv2_web_acl[0].rule : r if r.name == "rate-plain"]).statement[0].rate_based_statement[0].scope_down_statement) == 0,
    ])
    error_message = "A rate-based statement in the full form defaults to aggregating by IP over a 300-second window, with no scope-down."
  }

  assert {
    condition = alltrue([
      one([for r in aws_wafv2_web_acl.wafv2_web_acl[0].rule : r if r.name == "rate-scoped"]).statement[0].rate_based_statement[0].limit == 300,
      one([for r in aws_wafv2_web_acl.wafv2_web_acl[0].rule : r if r.name == "rate-scoped"]).statement[0].rate_based_statement[0].aggregate_key_type == "FORWARDED_IP",
      one([for r in aws_wafv2_web_acl.wafv2_web_acl[0].rule : r if r.name == "rate-scoped"]).statement[0].rate_based_statement[0].evaluation_window_sec == 120,
      one([for r in aws_wafv2_web_acl.wafv2_web_acl[0].rule : r if r.name == "rate-scoped"]).statement[0].rate_based_statement[0].forwarded_ip_config[0].header_name == "X-Forwarded-For",
      one([for r in aws_wafv2_web_acl.wafv2_web_acl[0].rule : r if r.name == "rate-scoped"]).statement[0].rate_based_statement[0].forwarded_ip_config[0].fallback_behavior == "NO_MATCH",
      one([for r in aws_wafv2_web_acl.wafv2_web_acl[0].rule : r if r.name == "rate-scoped"]).statement[0].rate_based_statement[0].scope_down_statement[0].byte_match_statement[0].search_string == "/login",
    ])
    error_message = "A rate-based statement must carry its key type, window, forwarded-IP config and scope-down statement."
  }

  assert {
    condition = alltrue([
      length(one([for r in aws_wafv2_web_acl.wafv2_web_acl[0].rule : r if r.name == "and"]).statement[0].and_statement[0].statement) == 2,
      toset(one([for r in aws_wafv2_web_acl.wafv2_web_acl[0].rule : r if r.name == "and"]).statement[0].and_statement[0].statement[0].geo_match_statement[0].country_codes) == toset(["KP"]),
      one([for r in aws_wafv2_web_acl.wafv2_web_acl[0].rule : r if r.name == "and"]).statement[0].and_statement[0].statement[1].label_match_statement[0].key == "site:suspect",
    ])
    error_message = "An and-statement must carry both of its statements, in order."
  }

  assert {
    condition = alltrue([
      length(one([for r in aws_wafv2_web_acl.wafv2_web_acl[0].rule : r if r.name == "or"]).statement[0].or_statement[0].statement) == 2,
      toset(one([for r in aws_wafv2_web_acl.wafv2_web_acl[0].rule : r if r.name == "or"]).statement[0].or_statement[0].statement[0].geo_match_statement[0].country_codes) == toset(["KP"]),
      toset(one([for r in aws_wafv2_web_acl.wafv2_web_acl[0].rule : r if r.name == "or"]).statement[0].or_statement[0].statement[1].geo_match_statement[0].country_codes) == toset(["IR"]),
    ])
    error_message = "An or-statement must carry both of its statements, in order."
  }

  assert {
    condition     = toset(one([for r in aws_wafv2_web_acl.wafv2_web_acl[0].rule : r if r.name == "not"]).statement[0].not_statement[0].statement[0].geo_match_statement[0].country_codes) == toset(["NL", "BG"])
    error_message = "A not-statement must carry its one statement."
  }

  assert {
    condition = alltrue([
      one([for r in aws_wafv2_web_acl.wafv2_web_acl[0].rule : r if r.name == "nested"]).statement[0].and_statement[0].statement[0].label_match_statement[0].key == "site:api",
      toset(one([for r in aws_wafv2_web_acl.wafv2_web_acl[0].rule : r if r.name == "nested"]).statement[0].and_statement[0].statement[1].not_statement[0].statement[0].geo_match_statement[0].country_codes) == toset(["NL"]),
    ])
    error_message = "A logical statement nested inside another must be rendered, not dropped."
  }
}

run "every_field_to_match_target" {
  command = plan

  module {
    source = "./modules/wafv2"
  }

  variables {
    pid                 = "alethia-nl"
    project             = "alethia-nl"
    env                 = "production"
    aws_region          = "us-east-1"
    waf_attachment_type = "application"
    waf_enabled         = true
    web_acl_scope       = "REGIONAL"
    custom_rules = [
      for i, f in [
        { uri_path = {} },
        { query_string = {} },
        { method = {} },
        { all_query_arguments = {} },
        { single_header = { name = "x-api-key" } },
        { single_query_argument = { name = "id" } },
        { body = {} },
        { json_body = { match_scope = "VALUE", match_pattern = { included_paths = ["/user"] } } },
        { cookies = { match_scope = "KEY", match_pattern = { all = {} } } },
        { headers = { match_scope = "ALL", match_pattern = { included_headers = ["host"] } } },
        { ja3_fingerprint = { fallback_behavior = "NO_MATCH" } },
        { header_order = {} },
        ] : {
        name     = "ftm-${i}"
        priority = 100 + i
        action   = "count"
        statement = {
          byte_match_statement = {
            search_string         = "x"
            positional_constraint = "CONTAINS"
            field_to_match        = f
            text_transformation   = [{ priority = 0, type = "NONE" }]
          }
        }
      }
    ]
  }

  assert {
    condition = alltrue([
      for r in aws_wafv2_web_acl.wafv2_web_acl[0].rule : sum([
        for k in ["uri_path", "query_string", "method", "all_query_arguments", "single_header", "single_query_argument", "body", "json_body", "cookies", "headers", "ja3_fingerprint", "header_order"] :
        length(r.statement[0].byte_match_statement[0].field_to_match[0][k])
      ]) == 1
    ])
    error_message = "Each field_to_match key renders exactly one match target."
  }

  assert {
    condition = alltrue([
      one([for r in aws_wafv2_web_acl.wafv2_web_acl[0].rule : r if r.name == "ftm-4"]).statement[0].byte_match_statement[0].field_to_match[0].single_header[0].name == "x-api-key",
      one([for r in aws_wafv2_web_acl.wafv2_web_acl[0].rule : r if r.name == "ftm-5"]).statement[0].byte_match_statement[0].field_to_match[0].single_query_argument[0].name == "id",
      one([for r in aws_wafv2_web_acl.wafv2_web_acl[0].rule : r if r.name == "ftm-6"]).statement[0].byte_match_statement[0].field_to_match[0].body[0].oversize_handling == "CONTINUE",
      one([for r in aws_wafv2_web_acl.wafv2_web_acl[0].rule : r if r.name == "ftm-10"]).statement[0].byte_match_statement[0].field_to_match[0].ja3_fingerprint[0].fallback_behavior == "NO_MATCH",
      one([for r in aws_wafv2_web_acl.wafv2_web_acl[0].rule : r if r.name == "ftm-11"]).statement[0].byte_match_statement[0].field_to_match[0].header_order[0].oversize_handling == "CONTINUE",
    ])
    error_message = "Named targets carry their name or fallback; body and header order default oversize handling to CONTINUE."
  }

  assert {
    condition = alltrue([
      one([for r in aws_wafv2_web_acl.wafv2_web_acl[0].rule : r if r.name == "ftm-7"]).statement[0].byte_match_statement[0].field_to_match[0].json_body[0].match_scope == "VALUE",
      one([for r in aws_wafv2_web_acl.wafv2_web_acl[0].rule : r if r.name == "ftm-7"]).statement[0].byte_match_statement[0].field_to_match[0].json_body[0].invalid_fallback_behavior == "EVALUATE_AS_STRING",
      one([for r in aws_wafv2_web_acl.wafv2_web_acl[0].rule : r if r.name == "ftm-7"]).statement[0].byte_match_statement[0].field_to_match[0].json_body[0].oversize_handling == "CONTINUE",
      one([for r in aws_wafv2_web_acl.wafv2_web_acl[0].rule : r if r.name == "ftm-7"]).statement[0].byte_match_statement[0].field_to_match[0].json_body[0].match_pattern[0].included_paths == tolist(["/user"]),
      one([for r in aws_wafv2_web_acl.wafv2_web_acl[0].rule : r if r.name == "ftm-8"]).statement[0].byte_match_statement[0].field_to_match[0].cookies[0].oversize_handling == "CONTINUE",
      length(one([for r in aws_wafv2_web_acl.wafv2_web_acl[0].rule : r if r.name == "ftm-8"]).statement[0].byte_match_statement[0].field_to_match[0].cookies[0].match_pattern[0].all) == 1,
      one([for r in aws_wafv2_web_acl.wafv2_web_acl[0].rule : r if r.name == "ftm-9"]).statement[0].byte_match_statement[0].field_to_match[0].headers[0].oversize_handling == "CONTINUE",
      one([for r in aws_wafv2_web_acl.wafv2_web_acl[0].rule : r if r.name == "ftm-9"]).statement[0].byte_match_statement[0].field_to_match[0].headers[0].match_pattern[0].included_headers == tolist(["host"]),
    ])
    error_message = "JSON body, cookies and headers carry their match scope and pattern, with the documented defaults."
  }
}

run "custom_managed_rule_groups_follow_the_web_acl_scope" {
  command = plan

  module {
    source = "./modules/wafv2"
  }

  variables {
    pid                 = "alethia-nl"
    project             = "alethia-nl"
    env                 = "production"
    aws_region          = "us-east-1"
    waf_attachment_type = "application"
    waf_enabled         = true
    web_acl_scope       = "REGIONAL"
    custom_managed_waf_rule_groups = [
      { name = "own-regional", priority = 50, action = "none", rule_group_arn = "arn:aws:wafv2:us-east-1:270587882865:regional/rulegroup/own/33333333-3333-3333-3333-333333333333", rules_override_to_count = ["noisy"] },
      { name = "own-global", priority = 51, action = "count", rule_group_arn = "arn:aws:wafv2:us-east-1:270587882865:global/rulegroup/own/44444444-4444-4444-4444-444444444444" },
    ]
  }

  assert {
    condition     = length(aws_wafv2_web_acl.wafv2_web_acl[0].rule) == 1 && one(aws_wafv2_web_acl.wafv2_web_acl[0].rule).name == "own-regional" && one(aws_wafv2_web_acl.wafv2_web_acl[0].rule).priority == 50
    error_message = "A REGIONAL Web ACL takes only the rule groups whose ARN is regional."
  }

  assert {
    condition = alltrue([
      one(aws_wafv2_web_acl.wafv2_web_acl[0].rule).statement[0].rule_group_reference_statement[0].arn == "arn:aws:wafv2:us-east-1:270587882865:regional/rulegroup/own/33333333-3333-3333-3333-333333333333",
      length(one(aws_wafv2_web_acl.wafv2_web_acl[0].rule).override_action[0].none) == 1,
      length(one(aws_wafv2_web_acl.wafv2_web_acl[0].rule).action) == 0,
      one(one(aws_wafv2_web_acl.wafv2_web_acl[0].rule).statement[0].rule_group_reference_statement[0].rule_action_override).name == "noisy",
      length(one(one(aws_wafv2_web_acl.wafv2_web_acl[0].rule).statement[0].rule_group_reference_statement[0].rule_action_override).action_to_use[0].count) == 1,
      one(aws_wafv2_web_acl.wafv2_web_acl[0].rule).visibility_config[0].metric_name == "own-regional",
    ])
    error_message = "A rule group is referenced by its ARN with an override action, and rules_override_to_count overrides those rules to count."
  }
}

run "custom_managed_rule_groups_for_cloudfront" {
  command = plan

  module {
    source = "./modules/wafv2"
  }

  variables {
    pid                 = "alethia-nl"
    project             = "alethia-nl"
    env                 = "production"
    aws_region          = "us-east-1"
    waf_attachment_type = "cloudfront"
    waf_enabled         = true
    web_acl_scope       = "CLOUDFRONT"
    custom_managed_waf_rule_groups = [
      { name = "own-regional", priority = 50, action = "none", rule_group_arn = "arn:aws:wafv2:us-east-1:270587882865:regional/rulegroup/own/33333333-3333-3333-3333-333333333333" },
      { name = "own-global", priority = 51, action = "count", rule_group_arn = "arn:aws:wafv2:us-east-1:270587882865:global/rulegroup/own/44444444-4444-4444-4444-444444444444" },
    ]
  }

  assert {
    condition = alltrue([
      length(aws_wafv2_web_acl.wafv2_web_acl[0].rule) == 1,
      one(aws_wafv2_web_acl.wafv2_web_acl[0].rule).name == "own-global",
      one(aws_wafv2_web_acl.wafv2_web_acl[0].rule).statement[0].rule_group_reference_statement[0].arn == "arn:aws:wafv2:us-east-1:270587882865:global/rulegroup/own/44444444-4444-4444-4444-444444444444",
      length(one(aws_wafv2_web_acl.wafv2_web_acl[0].rule).override_action[0].count) == 1,
      length(one(aws_wafv2_web_acl.wafv2_web_acl[0].rule).statement[0].rule_group_reference_statement[0].rule_action_override) == 0,
    ])
    error_message = "A CLOUDFRONT Web ACL takes only the rule groups whose ARN is global."
  }
}

run "a_rule_group_arn_without_a_scope_is_refused" {
  command = plan

  module {
    source = "./modules/wafv2"
  }

  variables {
    pid                 = "alethia-nl"
    project             = "alethia-nl"
    env                 = "production"
    aws_region          = "us-east-1"
    waf_attachment_type = "application"
    waf_enabled         = true
    web_acl_scope       = "REGIONAL"
    custom_managed_waf_rule_groups = [
      { name = "own", priority = 50, action = "none", rule_group_arn = "own-rule-group" },
    ]
  }

  expect_failures = [var.custom_managed_waf_rule_groups]
}

run "unknown_actions_are_refused" {
  command = plan

  module {
    source = "./modules/wafv2"
  }

  variables {
    pid                 = "alethia-nl"
    project             = "alethia-nl"
    env                 = "production"
    aws_region          = "us-east-1"
    waf_attachment_type = "application"
    waf_enabled         = true
    web_acl_scope       = "REGIONAL"
    waf_default_action  = "deny"
    aws_managed_waf_rule_groups = [
      { name = "AWSManagedRulesCommonRuleSet", priority = 10, action = "block" },
    ]
    custom_rules = [
      { name = "geo", priority = 30, action = "deny", statement = { geo_match_statement = { country_codes = ["KP"] } } },
    ]
    rate_limit_rules = [
      { name = "per-ip", priority = 40, limit = 2000, action = "deny" },
    ]
  }

  expect_failures = [
    var.waf_default_action,
    var.aws_managed_waf_rule_groups,
    var.custom_rules,
    var.rate_limit_rules,
  ]
}

run "duplicate_rule_names_across_kinds_are_refused" {
  command = plan

  module {
    source = "./modules/wafv2"
  }

  variables {
    pid                 = "alethia-nl"
    project             = "alethia-nl"
    env                 = "production"
    aws_region          = "us-east-1"
    waf_attachment_type = "application"
    waf_enabled         = true
    web_acl_scope       = "REGIONAL"
    custom_rules = [
      { name = "limit", priority = 30, action = "block", statement = { geo_match_statement = { country_codes = ["KP"] } } },
    ]
    rate_limit_rules = [
      { name = "limit", priority = 40, limit = 2000 },
    ]
  }

  expect_failures = [aws_wafv2_web_acl.wafv2_web_acl]
}

run "duplicate_rule_priorities_across_kinds_are_refused" {
  command = plan

  module {
    source = "./modules/wafv2"
  }

  variables {
    pid                 = "alethia-nl"
    project             = "alethia-nl"
    env                 = "production"
    aws_region          = "us-east-1"
    waf_attachment_type = "application"
    waf_enabled         = true
    web_acl_scope       = "REGIONAL"
    aws_managed_waf_rule_groups = [
      { name = "AWSManagedRulesCommonRuleSet", priority = 10, action = "none" },
    ]
    rate_limit_rules = [
      { name = "per-ip", priority = 10, limit = 2000 },
    ]
  }

  expect_failures = [aws_wafv2_web_acl.wafv2_web_acl]
}

run "a_statement_with_two_keys_is_refused" {
  command = plan

  module {
    source = "./modules/wafv2"
  }

  variables {
    pid                 = "alethia-nl"
    project             = "alethia-nl"
    env                 = "production"
    aws_region          = "us-east-1"
    waf_attachment_type = "application"
    waf_enabled         = true
    web_acl_scope       = "REGIONAL"
    custom_rules = [
      {
        name     = "two"
        priority = 1
        action   = "block"
        statement = {
          geo_match_statement   = { country_codes = ["KP"] }
          label_match_statement = { scope = "LABEL", key = "site:suspect" }
        }
      },
    ]
  }

  expect_failures = [aws_wafv2_web_acl.wafv2_web_acl]
}

run "a_second_level_statement_outside_the_simple_four_is_refused" {
  command = plan

  module {
    source = "./modules/wafv2"
  }

  variables {
    pid                 = "alethia-nl"
    project             = "alethia-nl"
    env                 = "production"
    aws_region          = "us-east-1"
    waf_attachment_type = "application"
    waf_enabled         = true
    web_acl_scope       = "REGIONAL"
    custom_rules = [
      {
        name     = "deep"
        priority = 1
        action   = "block"
        statement = {
          and_statement = {
            statements = [
              { geo_match_statement = { country_codes = ["KP"] } },
              {
                or_statement = {
                  statements = [
                    { label_match_statement = { scope = "LABEL", key = "site:a" } },
                    { sqli_match_statement = { field_to_match = { query_string = {} }, text_transformation = [{ priority = 0, type = "URL_DECODE" }] } },
                  ]
                }
              },
            ]
          }
        }
      },
    ]
  }

  expect_failures = [aws_wafv2_web_acl.wafv2_web_acl]
}

################################################################################
# The module on its own: logging
################################################################################

run "logging_creates_a_log_group_a_configuration_and_a_resource_policy" {
  command = plan

  module {
    source = "./modules/wafv2"
  }

  variables {
    pid                    = "alethia-nl"
    project                = "alethia-nl"
    env                    = "production"
    aws_region             = "us-east-1"
    waf_attachment_type    = "application"
    waf_enabled            = true
    web_acl_scope          = "REGIONAL"
    waf_log_retention_days = 30
  }

  assert {
    condition     = length(aws_cloudwatch_log_group.wafv2-cloudwatch-log-group) == 1 && aws_cloudwatch_log_group.wafv2-cloudwatch-log-group[0].name == "aws-waf-logs-alethia-nl-production-application-security"
    error_message = "Logging is on unless switched off, and the log group is named 'aws-waf-logs-<project>-<env>-<attachment type>-security'. WAF requires the 'aws-waf-logs-' prefix."
  }

  assert {
    condition     = aws_cloudwatch_log_group.wafv2-cloudwatch-log-group[0].retention_in_days == 30
    error_message = "waf_log_retention_days must reach the log group."
  }

  assert {
    condition = alltrue([
      length(aws_wafv2_web_acl_logging_configuration.wafv2-logging-configs) == 1,
      aws_wafv2_web_acl_logging_configuration.wafv2-logging-configs[0].resource_arn == aws_wafv2_web_acl.wafv2_web_acl[0].arn,
      aws_wafv2_web_acl_logging_configuration.wafv2-logging-configs[0].log_destination_configs == toset([aws_cloudwatch_log_group.wafv2-cloudwatch-log-group[0].arn]),
    ])
    error_message = "The logging configuration joins this Web ACL to this log group and nothing else."
  }

  assert {
    condition     = length(aws_wafv2_web_acl_logging_configuration.wafv2-logging-configs[0].redacted_fields) == 0 && length(aws_wafv2_web_acl_logging_configuration.wafv2-logging-configs[0].logging_filter) == 0
    error_message = "The logging configuration redacts nothing and filters nothing."
  }

  assert {
    condition     = length(aws_cloudwatch_log_resource_policy.wafv2-resource-policy) == 1 && aws_cloudwatch_log_resource_policy.wafv2-resource-policy[0].policy_name == "alethia-nl-production-application-security-cloudwatch-policy"
    error_message = "The log resource policy is named '<project>-<env>-<attachment type>-security-cloudwatch-policy'."
  }
}

run "the_log_policy_names_the_providers_region" {
  command = plan

  module {
    source = "./modules/wafv2"
  }

  override_data {
    target = data.aws_region.current
    values = {
      region = "us-east-1"
    }
  }

  variables {
    pid                 = "alethia-nl"
    project             = "alethia-nl"
    env                 = "production"
    aws_region          = "eu-central-1"
    waf_attachment_type = "cloudfront"
    waf_enabled         = true
    web_acl_scope       = "CLOUDFRONT"
  }

  assert {
    condition = one([
      for c in data.aws_iam_policy_document.wafv2-cloudwatch-iam-policy[0].statement[0].condition : c.values if c.variable == "aws:SourceArn"
    ]) == tolist(["arn:aws:logs:us-east-1:270587882865:*"])
    error_message = "The log delivery source ARN names the region the log group lives in (the provider's), not the caller's aws_region."
  }

  assert {
    condition = one([
      for c in data.aws_iam_policy_document.wafv2-cloudwatch-iam-policy[0].statement[0].condition : c.values if c.variable == "aws:SourceAccount"
    ]) == tolist(["270587882865"])
    error_message = "Log delivery is limited to the caller's own account."
  }
}

run "logging_without_a_web_acl_creates_nothing" {
  command = plan

  module {
    source = "./modules/wafv2"
  }

  variables {
    pid                     = "alethia-nl"
    project                 = "alethia-nl"
    env                     = "production"
    aws_region              = "us-east-1"
    waf_attachment_type     = "application"
    waf_enabled             = false
    web_acl_scope           = "REGIONAL"
    aws_waf_logging_enabled = true
  }

  assert {
    condition = alltrue([
      length(aws_wafv2_web_acl.wafv2_web_acl) == 0,
      length(aws_cloudwatch_log_group.wafv2-cloudwatch-log-group) == 0,
      length(aws_wafv2_web_acl_logging_configuration.wafv2-logging-configs) == 0,
      length(aws_cloudwatch_log_resource_policy.wafv2-resource-policy) == 0,
    ])
    error_message = "Logging has nothing to log without a Web ACL, so it creates nothing."
  }
}

run "logging_off_creates_the_web_acl_alone" {
  command = plan

  module {
    source = "./modules/wafv2"
  }

  variables {
    pid                     = "alethia-nl"
    project                 = "alethia-nl"
    env                     = "production"
    aws_region              = "us-east-1"
    waf_attachment_type     = "application"
    waf_enabled             = true
    web_acl_scope           = "REGIONAL"
    aws_waf_logging_enabled = false
  }

  assert {
    condition = alltrue([
      length(aws_wafv2_web_acl.wafv2_web_acl) == 1,
      length(aws_cloudwatch_log_group.wafv2-cloudwatch-log-group) == 0,
      length(aws_wafv2_web_acl_logging_configuration.wafv2-logging-configs) == 0,
      length(aws_cloudwatch_log_resource_policy.wafv2-resource-policy) == 0,
    ])
    error_message = "With logging off the Web ACL is created with no log group, logging configuration or resource policy."
  }
}

################################################################################
# Through the root
################################################################################

run "the_root_builds_no_web_acl_by_default" {
  command = plan

  assert {
    condition     = output.waf_webacl_arn == null
    error_message = "application_waf_enabled defaults to false: the root output is null."
  }

  assert {
    condition     = module.wafv2_application.webacl_arn == null && module.wafv2_cloudfront.webacl_arn == null
    error_message = "Neither Web ACL is built unless asked for."
  }
}

run "the_root_exports_the_regional_web_acl_only" {
  command = plan

  variables {
    application_waf_enabled = true
    cloudfront_waf_enabled  = true
    waf_logging_enabled     = true
  }

  assert {
    condition     = output.waf_webacl_arn == "arn:aws:wafv2:us-east-1:270587882865:regional/webacl/mock/00000000-0000-0000-0000-000000000000"
    error_message = "waf_webacl_arn is the REGIONAL Web ACL's ARN, the only scope a load balancer can associate with."
  }

  assert {
    condition     = module.wafv2_cloudfront.webacl_arn == "arn:aws:wafv2:us-east-1:270587882865:global/webacl/mock/00000000-0000-0000-0000-000000000000"
    error_message = "The CloudFront Web ACL is built through the us-east-1 provider alias."
  }
}

run "the_root_builds_each_web_acl_from_its_own_switch" {
  command = plan

  variables {
    application_waf_enabled = false
    cloudfront_waf_enabled  = true
  }

  assert {
    condition     = output.waf_webacl_arn == null && module.wafv2_application.webacl_arn == null
    error_message = "The CloudFront switch must not build or export the regional Web ACL."
  }

  assert {
    condition     = module.wafv2_cloudfront.webacl_arn != null
    error_message = "cloudfront_waf_enabled must build the CloudFront Web ACL."
  }
}

run "the_root_passes_its_rule_inputs_to_both_web_acls" {
  command = plan

  variables {
    application_waf_enabled = true
    cloudfront_waf_enabled  = true
    waf_default_action      = "block"
    aws_managed_waf_rule_groups = [
      { name = "AWSManagedRulesCommonRuleSet", priority = 10, action = "none" },
    ]
    waf_custom_rules = [
      { name = "geo-block", priority = 30, action = "block", statement = { geo_match_statement = { country_codes = ["KP"] } } },
    ]
    waf_rate_limit_rules = [
      { name = "per-ip", priority = 40, limit = 2000 },
    ]
  }

  # The module exports no view of its rules, so from the root this run can show only that the
  # root's rule variables are accepted by both module calls and the plan holds.
  assert {
    condition     = output.waf_webacl_arn != null && module.wafv2_cloudfront.webacl_arn != null
    error_message = "Both Web ACLs must plan with managed groups, custom rules and rate limits set at the root."
  }
}

run "the_root_plans_custom_managed_rule_groups" {
  command = plan

  variables {
    application_waf_enabled = true
    cloudfront_waf_enabled  = true
    custom_managed_waf_rule_groups = [
      { name = "own-regional", priority = 50, action = "none", rule_group_arn = "arn:aws:wafv2:us-east-1:270587882865:regional/rulegroup/own/33333333-3333-3333-3333-333333333333", rules_override_to_count = [] },
    ]
  }

  # The CloudFront Web ACL takes no regional group, so it plans with no rule; the regional one
  # plans the group. Both module calls accept the same list.
  assert {
    condition     = output.waf_webacl_arn != null && module.wafv2_cloudfront.webacl_arn != null
    error_message = "Both Web ACLs must plan with a custom managed rule group set at the root."
  }
}

# The root list carries the module's element type, so entries may differ in their optional fields:
# one names rule overrides and one leaves them out. An untyped list could not unify the two.
run "the_root_accepts_custom_managed_rule_groups_with_and_without_overrides" {
  command = plan

  variables {
    application_waf_enabled = true
    custom_managed_waf_rule_groups = [
      { name = "own-regional", priority = 50, action = "none", rule_group_arn = "arn:aws:wafv2:us-east-1:270587882865:regional/rulegroup/own/33333333-3333-3333-3333-333333333333", rules_override_to_count = ["NoUserAgent_HEADER"] },
      { name = "own-regional-2", priority = 51, action = "count", rule_group_arn = "arn:aws:wafv2:us-east-1:270587882865:regional/rulegroup/own2/44444444-4444-4444-4444-444444444444" },
    ]
  }

  assert {
    condition     = output.waf_webacl_arn != null
    error_message = "Two custom managed rule groups, one without overrides, must plan through the root."
  }
}
