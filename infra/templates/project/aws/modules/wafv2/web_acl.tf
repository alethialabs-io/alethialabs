# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only

# The Web ACL and its rules. Every rule is a nested block of this one resource, of four kinds:
# AWS managed rule groups, rule groups referenced by ARN, short-form rate limits and custom rules.
# The provider holds rules as a set, so the order of the blocks below carries no meaning.
#
# A custom rule's statement tree is written out once per nesting level (see the grammar in
# locals.tf): HCL has no recursive blocks, so each level that the grammar allows is spelled out
# below, and the levels differ only in which statements they accept.
resource "aws_wafv2_web_acl" "wafv2_web_acl" {
  count = var.waf_enabled ? 1 : 0

  name        = local.web_acl_name
  description = "Web Application Firewall"
  scope       = var.web_acl_scope

  default_action {
    dynamic "allow" {
      for_each = var.waf_default_action == "allow" ? [1] : []
      content {}
    }
    dynamic "block" {
      for_each = var.waf_default_action == "block" ? [1] : []
      content {}
    }
  }

  visibility_config {
    cloudwatch_metrics_enabled = var.web_acl_cloudwatch_enabled
    metric_name                = "WAF-Main"
    sampled_requests_enabled   = var.sampled_requests_enabled
  }

  # AWS managed rule groups.
  dynamic "rule" {
    for_each = var.aws_managed_waf_rule_groups
    content {
      name     = rule.value.name
      priority = rule.value.priority

      override_action {
        dynamic "none" {
          for_each = rule.value.action == "none" ? [1] : []
          content {}
        }
        dynamic "count" {
          for_each = rule.value.action == "count" ? [1] : []
          content {}
        }
      }

      statement {
        managed_rule_group_statement {
          name        = rule.value.name
          vendor_name = "AWS"

          dynamic "rule_action_override" {
            for_each = rule.value.rules_override_to_count
            content {
              name = rule_action_override.value
              action_to_use {
                count {}
              }
            }
          }

          # Bot Control needs its own configuration. Machine-learning detection is set on
          # explicitly: the provider's default for it is off.
          dynamic "managed_rule_group_configs" {
            for_each = rule.value.name == local.bot_control_group ? [rule.value.inspection_level] : []
            content {
              aws_managed_rules_bot_control_rule_set {
                inspection_level        = managed_rule_group_configs.value
                enable_machine_learning = true
              }
            }
          }
        }
      }

      visibility_config {
        cloudwatch_metrics_enabled = var.web_acl_cloudwatch_enabled
        metric_name                = rule.value.name
        sampled_requests_enabled   = var.sampled_requests_enabled
      }
    }
  }

  # Rule groups referenced by ARN, only those of this Web ACL's scope.
  dynamic "rule" {
    for_each = local.custom_managed_groups
    content {
      name     = rule.value.name
      priority = rule.value.priority

      override_action {
        dynamic "none" {
          for_each = rule.value.action == "none" ? [1] : []
          content {}
        }
        dynamic "count" {
          for_each = rule.value.action == "count" ? [1] : []
          content {}
        }
      }

      statement {
        rule_group_reference_statement {
          arn = rule.value.rule_group_arn

          dynamic "rule_action_override" {
            for_each = rule.value.rules_override_to_count
            content {
              name = rule_action_override.value
              action_to_use {
                count {}
              }
            }
          }
        }
      }

      visibility_config {
        cloudwatch_metrics_enabled = var.web_acl_cloudwatch_enabled
        metric_name                = rule.value.name
        sampled_requests_enabled   = var.sampled_requests_enabled
      }
    }
  }

  # Short-form rate limits. An unset evaluation window is left unset, so WAF applies its own.
  dynamic "rule" {
    for_each = var.rate_limit_rules
    content {
      name     = rule.value.name
      priority = rule.value.priority

      action {
        dynamic "allow" {
          for_each = rule.value.action == "allow" ? [1] : []
          content {}
        }
        dynamic "block" {
          for_each = rule.value.action == "block" ? [1] : []
          content {}
        }
        dynamic "count" {
          for_each = rule.value.action == "count" ? [1] : []
          content {}
        }
        dynamic "captcha" {
          for_each = rule.value.action == "captcha" ? [1] : []
          content {}
        }
        dynamic "challenge" {
          for_each = rule.value.action == "challenge" ? [1] : []
          content {}
        }
      }

      statement {
        rate_based_statement {
          limit                 = rule.value.limit
          aggregate_key_type    = rule.value.aggregate_key_type
          evaluation_window_sec = rule.value.evaluation_window_sec
        }
      }

      visibility_config {
        cloudwatch_metrics_enabled = var.web_acl_cloudwatch_enabled
        metric_name                = rule.value.name
        sampled_requests_enabled   = var.sampled_requests_enabled
      }
    }
  }

  # Custom rules with a statement tree.
  dynamic "rule" {
    for_each = local.custom_rules
    content {
      name     = rule.value.name
      priority = rule.value.priority

      action {
        dynamic "allow" {
          for_each = rule.value.action == "allow" ? [1] : []
          content {}
        }
        dynamic "block" {
          for_each = rule.value.action == "block" ? [1] : []
          content {}
        }
        dynamic "count" {
          for_each = rule.value.action == "count" ? [1] : []
          content {}
        }
        dynamic "captcha" {
          for_each = rule.value.action == "captcha" ? [1] : []
          content {}
        }
        dynamic "challenge" {
          for_each = rule.value.action == "challenge" ? [1] : []
          content {}
        }
      }

      visibility_config {
        cloudwatch_metrics_enabled = rule.value.metrics
        metric_name                = rule.value.metric
        sampled_requests_enabled   = rule.value.sampled
      }

      statement {
        dynamic "byte_match_statement" {
          for_each = [for v in [try(rule.value.statement.byte_match_statement, null)] : v if v != null]
          content {
            search_string         = byte_match_statement.value.search_string
            positional_constraint = byte_match_statement.value.positional_constraint
            field_to_match {
              dynamic "uri_path" {
                for_each = [for v in [try(byte_match_statement.value.field_to_match.uri_path, null)] : v if v != null]
                content {}
              }
              dynamic "query_string" {
                for_each = [for v in [try(byte_match_statement.value.field_to_match.query_string, null)] : v if v != null]
                content {}
              }
              dynamic "method" {
                for_each = [for v in [try(byte_match_statement.value.field_to_match.method, null)] : v if v != null]
                content {}
              }
              dynamic "all_query_arguments" {
                for_each = [for v in [try(byte_match_statement.value.field_to_match.all_query_arguments, null)] : v if v != null]
                content {}
              }
              dynamic "single_header" {
                for_each = [for v in [try(byte_match_statement.value.field_to_match.single_header, null)] : v if v != null]
                content {
                  name = single_header.value.name
                }
              }
              dynamic "single_query_argument" {
                for_each = [for v in [try(byte_match_statement.value.field_to_match.single_query_argument, null)] : v if v != null]
                content {
                  name = single_query_argument.value.name
                }
              }
              dynamic "body" {
                for_each = [for v in [try(byte_match_statement.value.field_to_match.body, null)] : v if v != null]
                content {
                  oversize_handling = try(body.value.oversize_handling, "CONTINUE")
                }
              }
              dynamic "json_body" {
                for_each = [for v in [try(byte_match_statement.value.field_to_match.json_body, null)] : v if v != null]
                content {
                  match_scope               = json_body.value.match_scope
                  invalid_fallback_behavior = try(json_body.value.invalid_fallback_behavior, "EVALUATE_AS_STRING")
                  oversize_handling         = try(json_body.value.oversize_handling, "CONTINUE")
                  match_pattern {
                    dynamic "all" {
                      for_each = [for v in [try(json_body.value.match_pattern.all, null)] : v if v != null]
                      content {}
                    }
                    included_paths = try(json_body.value.match_pattern.included_paths, null)
                  }
                }
              }
              dynamic "cookies" {
                for_each = [for v in [try(byte_match_statement.value.field_to_match.cookies, null)] : v if v != null]
                content {
                  match_scope       = cookies.value.match_scope
                  oversize_handling = try(cookies.value.oversize_handling, "CONTINUE")
                  match_pattern {
                    dynamic "all" {
                      for_each = [for v in [try(cookies.value.match_pattern.all, null)] : v if v != null]
                      content {}
                    }
                    included_cookies = try(cookies.value.match_pattern.included_cookies, null)
                    excluded_cookies = try(cookies.value.match_pattern.excluded_cookies, null)
                  }
                }
              }
              dynamic "headers" {
                for_each = [for v in [try(byte_match_statement.value.field_to_match.headers, null)] : v if v != null]
                content {
                  match_scope       = headers.value.match_scope
                  oversize_handling = try(headers.value.oversize_handling, "CONTINUE")
                  match_pattern {
                    dynamic "all" {
                      for_each = [for v in [try(headers.value.match_pattern.all, null)] : v if v != null]
                      content {}
                    }
                    included_headers = try(headers.value.match_pattern.included_headers, null)
                    excluded_headers = try(headers.value.match_pattern.excluded_headers, null)
                  }
                }
              }
              dynamic "ja3_fingerprint" {
                for_each = [for v in [try(byte_match_statement.value.field_to_match.ja3_fingerprint, null)] : v if v != null]
                content {
                  fallback_behavior = ja3_fingerprint.value.fallback_behavior
                }
              }
              dynamic "header_order" {
                for_each = [for v in [try(byte_match_statement.value.field_to_match.header_order, null)] : v if v != null]
                content {
                  oversize_handling = try(header_order.value.oversize_handling, "CONTINUE")
                }
              }
            }
            dynamic "text_transformation" {
              for_each = try(byte_match_statement.value.text_transformation, [])
              content {
                priority = text_transformation.value.priority
                type     = text_transformation.value.type
              }
            }
          }
        }
        dynamic "geo_match_statement" {
          for_each = [for v in [try(rule.value.statement.geo_match_statement, null)] : v if v != null]
          content {
            country_codes = geo_match_statement.value.country_codes
            dynamic "forwarded_ip_config" {
              for_each = [for v in [try(geo_match_statement.value.forwarded_ip_config, null)] : v if v != null]
              content {
                header_name       = forwarded_ip_config.value.header_name
                fallback_behavior = forwarded_ip_config.value.fallback_behavior
              }
            }
          }
        }
        dynamic "ip_set_reference_statement" {
          for_each = [for v in [try(rule.value.statement.ip_set_reference_statement, null)] : v if v != null]
          content {
            arn = ip_set_reference_statement.value.arn
            dynamic "ip_set_forwarded_ip_config" {
              for_each = [for v in [try(ip_set_reference_statement.value.ip_set_forwarded_ip_config, null)] : v if v != null]
              content {
                header_name       = ip_set_forwarded_ip_config.value.header_name
                fallback_behavior = ip_set_forwarded_ip_config.value.fallback_behavior
                position          = ip_set_forwarded_ip_config.value.position
              }
            }
          }
        }
        dynamic "label_match_statement" {
          for_each = [for v in [try(rule.value.statement.label_match_statement, null)] : v if v != null]
          content {
            scope = label_match_statement.value.scope
            key   = label_match_statement.value.key
          }
        }
        dynamic "regex_match_statement" {
          for_each = [for v in [try(rule.value.statement.regex_match_statement, null)] : v if v != null]
          content {
            regex_string = regex_match_statement.value.regex_string
            field_to_match {
              dynamic "uri_path" {
                for_each = [for v in [try(regex_match_statement.value.field_to_match.uri_path, null)] : v if v != null]
                content {}
              }
              dynamic "query_string" {
                for_each = [for v in [try(regex_match_statement.value.field_to_match.query_string, null)] : v if v != null]
                content {}
              }
              dynamic "method" {
                for_each = [for v in [try(regex_match_statement.value.field_to_match.method, null)] : v if v != null]
                content {}
              }
              dynamic "all_query_arguments" {
                for_each = [for v in [try(regex_match_statement.value.field_to_match.all_query_arguments, null)] : v if v != null]
                content {}
              }
              dynamic "single_header" {
                for_each = [for v in [try(regex_match_statement.value.field_to_match.single_header, null)] : v if v != null]
                content {
                  name = single_header.value.name
                }
              }
              dynamic "single_query_argument" {
                for_each = [for v in [try(regex_match_statement.value.field_to_match.single_query_argument, null)] : v if v != null]
                content {
                  name = single_query_argument.value.name
                }
              }
              dynamic "body" {
                for_each = [for v in [try(regex_match_statement.value.field_to_match.body, null)] : v if v != null]
                content {
                  oversize_handling = try(body.value.oversize_handling, "CONTINUE")
                }
              }
              dynamic "json_body" {
                for_each = [for v in [try(regex_match_statement.value.field_to_match.json_body, null)] : v if v != null]
                content {
                  match_scope               = json_body.value.match_scope
                  invalid_fallback_behavior = try(json_body.value.invalid_fallback_behavior, "EVALUATE_AS_STRING")
                  oversize_handling         = try(json_body.value.oversize_handling, "CONTINUE")
                  match_pattern {
                    dynamic "all" {
                      for_each = [for v in [try(json_body.value.match_pattern.all, null)] : v if v != null]
                      content {}
                    }
                    included_paths = try(json_body.value.match_pattern.included_paths, null)
                  }
                }
              }
              dynamic "cookies" {
                for_each = [for v in [try(regex_match_statement.value.field_to_match.cookies, null)] : v if v != null]
                content {
                  match_scope       = cookies.value.match_scope
                  oversize_handling = try(cookies.value.oversize_handling, "CONTINUE")
                  match_pattern {
                    dynamic "all" {
                      for_each = [for v in [try(cookies.value.match_pattern.all, null)] : v if v != null]
                      content {}
                    }
                    included_cookies = try(cookies.value.match_pattern.included_cookies, null)
                    excluded_cookies = try(cookies.value.match_pattern.excluded_cookies, null)
                  }
                }
              }
              dynamic "headers" {
                for_each = [for v in [try(regex_match_statement.value.field_to_match.headers, null)] : v if v != null]
                content {
                  match_scope       = headers.value.match_scope
                  oversize_handling = try(headers.value.oversize_handling, "CONTINUE")
                  match_pattern {
                    dynamic "all" {
                      for_each = [for v in [try(headers.value.match_pattern.all, null)] : v if v != null]
                      content {}
                    }
                    included_headers = try(headers.value.match_pattern.included_headers, null)
                    excluded_headers = try(headers.value.match_pattern.excluded_headers, null)
                  }
                }
              }
              dynamic "ja3_fingerprint" {
                for_each = [for v in [try(regex_match_statement.value.field_to_match.ja3_fingerprint, null)] : v if v != null]
                content {
                  fallback_behavior = ja3_fingerprint.value.fallback_behavior
                }
              }
              dynamic "header_order" {
                for_each = [for v in [try(regex_match_statement.value.field_to_match.header_order, null)] : v if v != null]
                content {
                  oversize_handling = try(header_order.value.oversize_handling, "CONTINUE")
                }
              }
            }
            dynamic "text_transformation" {
              for_each = try(regex_match_statement.value.text_transformation, [])
              content {
                priority = text_transformation.value.priority
                type     = text_transformation.value.type
              }
            }
          }
        }
        dynamic "regex_pattern_set_reference_statement" {
          for_each = [for v in [try(rule.value.statement.regex_pattern_set_reference_statement, null)] : v if v != null]
          content {
            arn = regex_pattern_set_reference_statement.value.arn
            field_to_match {
              dynamic "uri_path" {
                for_each = [for v in [try(regex_pattern_set_reference_statement.value.field_to_match.uri_path, null)] : v if v != null]
                content {}
              }
              dynamic "query_string" {
                for_each = [for v in [try(regex_pattern_set_reference_statement.value.field_to_match.query_string, null)] : v if v != null]
                content {}
              }
              dynamic "method" {
                for_each = [for v in [try(regex_pattern_set_reference_statement.value.field_to_match.method, null)] : v if v != null]
                content {}
              }
              dynamic "all_query_arguments" {
                for_each = [for v in [try(regex_pattern_set_reference_statement.value.field_to_match.all_query_arguments, null)] : v if v != null]
                content {}
              }
              dynamic "single_header" {
                for_each = [for v in [try(regex_pattern_set_reference_statement.value.field_to_match.single_header, null)] : v if v != null]
                content {
                  name = single_header.value.name
                }
              }
              dynamic "single_query_argument" {
                for_each = [for v in [try(regex_pattern_set_reference_statement.value.field_to_match.single_query_argument, null)] : v if v != null]
                content {
                  name = single_query_argument.value.name
                }
              }
              dynamic "body" {
                for_each = [for v in [try(regex_pattern_set_reference_statement.value.field_to_match.body, null)] : v if v != null]
                content {
                  oversize_handling = try(body.value.oversize_handling, "CONTINUE")
                }
              }
              dynamic "json_body" {
                for_each = [for v in [try(regex_pattern_set_reference_statement.value.field_to_match.json_body, null)] : v if v != null]
                content {
                  match_scope               = json_body.value.match_scope
                  invalid_fallback_behavior = try(json_body.value.invalid_fallback_behavior, "EVALUATE_AS_STRING")
                  oversize_handling         = try(json_body.value.oversize_handling, "CONTINUE")
                  match_pattern {
                    dynamic "all" {
                      for_each = [for v in [try(json_body.value.match_pattern.all, null)] : v if v != null]
                      content {}
                    }
                    included_paths = try(json_body.value.match_pattern.included_paths, null)
                  }
                }
              }
              dynamic "cookies" {
                for_each = [for v in [try(regex_pattern_set_reference_statement.value.field_to_match.cookies, null)] : v if v != null]
                content {
                  match_scope       = cookies.value.match_scope
                  oversize_handling = try(cookies.value.oversize_handling, "CONTINUE")
                  match_pattern {
                    dynamic "all" {
                      for_each = [for v in [try(cookies.value.match_pattern.all, null)] : v if v != null]
                      content {}
                    }
                    included_cookies = try(cookies.value.match_pattern.included_cookies, null)
                    excluded_cookies = try(cookies.value.match_pattern.excluded_cookies, null)
                  }
                }
              }
              dynamic "headers" {
                for_each = [for v in [try(regex_pattern_set_reference_statement.value.field_to_match.headers, null)] : v if v != null]
                content {
                  match_scope       = headers.value.match_scope
                  oversize_handling = try(headers.value.oversize_handling, "CONTINUE")
                  match_pattern {
                    dynamic "all" {
                      for_each = [for v in [try(headers.value.match_pattern.all, null)] : v if v != null]
                      content {}
                    }
                    included_headers = try(headers.value.match_pattern.included_headers, null)
                    excluded_headers = try(headers.value.match_pattern.excluded_headers, null)
                  }
                }
              }
              dynamic "ja3_fingerprint" {
                for_each = [for v in [try(regex_pattern_set_reference_statement.value.field_to_match.ja3_fingerprint, null)] : v if v != null]
                content {
                  fallback_behavior = ja3_fingerprint.value.fallback_behavior
                }
              }
              dynamic "header_order" {
                for_each = [for v in [try(regex_pattern_set_reference_statement.value.field_to_match.header_order, null)] : v if v != null]
                content {
                  oversize_handling = try(header_order.value.oversize_handling, "CONTINUE")
                }
              }
            }
            dynamic "text_transformation" {
              for_each = try(regex_pattern_set_reference_statement.value.text_transformation, [])
              content {
                priority = text_transformation.value.priority
                type     = text_transformation.value.type
              }
            }
          }
        }
        dynamic "size_constraint_statement" {
          for_each = [for v in [try(rule.value.statement.size_constraint_statement, null)] : v if v != null]
          content {
            comparison_operator = size_constraint_statement.value.comparison_operator
            size                = size_constraint_statement.value.size
            field_to_match {
              dynamic "uri_path" {
                for_each = [for v in [try(size_constraint_statement.value.field_to_match.uri_path, null)] : v if v != null]
                content {}
              }
              dynamic "query_string" {
                for_each = [for v in [try(size_constraint_statement.value.field_to_match.query_string, null)] : v if v != null]
                content {}
              }
              dynamic "method" {
                for_each = [for v in [try(size_constraint_statement.value.field_to_match.method, null)] : v if v != null]
                content {}
              }
              dynamic "all_query_arguments" {
                for_each = [for v in [try(size_constraint_statement.value.field_to_match.all_query_arguments, null)] : v if v != null]
                content {}
              }
              dynamic "single_header" {
                for_each = [for v in [try(size_constraint_statement.value.field_to_match.single_header, null)] : v if v != null]
                content {
                  name = single_header.value.name
                }
              }
              dynamic "single_query_argument" {
                for_each = [for v in [try(size_constraint_statement.value.field_to_match.single_query_argument, null)] : v if v != null]
                content {
                  name = single_query_argument.value.name
                }
              }
              dynamic "body" {
                for_each = [for v in [try(size_constraint_statement.value.field_to_match.body, null)] : v if v != null]
                content {
                  oversize_handling = try(body.value.oversize_handling, "CONTINUE")
                }
              }
              dynamic "json_body" {
                for_each = [for v in [try(size_constraint_statement.value.field_to_match.json_body, null)] : v if v != null]
                content {
                  match_scope               = json_body.value.match_scope
                  invalid_fallback_behavior = try(json_body.value.invalid_fallback_behavior, "EVALUATE_AS_STRING")
                  oversize_handling         = try(json_body.value.oversize_handling, "CONTINUE")
                  match_pattern {
                    dynamic "all" {
                      for_each = [for v in [try(json_body.value.match_pattern.all, null)] : v if v != null]
                      content {}
                    }
                    included_paths = try(json_body.value.match_pattern.included_paths, null)
                  }
                }
              }
              dynamic "cookies" {
                for_each = [for v in [try(size_constraint_statement.value.field_to_match.cookies, null)] : v if v != null]
                content {
                  match_scope       = cookies.value.match_scope
                  oversize_handling = try(cookies.value.oversize_handling, "CONTINUE")
                  match_pattern {
                    dynamic "all" {
                      for_each = [for v in [try(cookies.value.match_pattern.all, null)] : v if v != null]
                      content {}
                    }
                    included_cookies = try(cookies.value.match_pattern.included_cookies, null)
                    excluded_cookies = try(cookies.value.match_pattern.excluded_cookies, null)
                  }
                }
              }
              dynamic "headers" {
                for_each = [for v in [try(size_constraint_statement.value.field_to_match.headers, null)] : v if v != null]
                content {
                  match_scope       = headers.value.match_scope
                  oversize_handling = try(headers.value.oversize_handling, "CONTINUE")
                  match_pattern {
                    dynamic "all" {
                      for_each = [for v in [try(headers.value.match_pattern.all, null)] : v if v != null]
                      content {}
                    }
                    included_headers = try(headers.value.match_pattern.included_headers, null)
                    excluded_headers = try(headers.value.match_pattern.excluded_headers, null)
                  }
                }
              }
              dynamic "ja3_fingerprint" {
                for_each = [for v in [try(size_constraint_statement.value.field_to_match.ja3_fingerprint, null)] : v if v != null]
                content {
                  fallback_behavior = ja3_fingerprint.value.fallback_behavior
                }
              }
              dynamic "header_order" {
                for_each = [for v in [try(size_constraint_statement.value.field_to_match.header_order, null)] : v if v != null]
                content {
                  oversize_handling = try(header_order.value.oversize_handling, "CONTINUE")
                }
              }
            }
            dynamic "text_transformation" {
              for_each = try(size_constraint_statement.value.text_transformation, [])
              content {
                priority = text_transformation.value.priority
                type     = text_transformation.value.type
              }
            }
          }
        }
        dynamic "sqli_match_statement" {
          for_each = [for v in [try(rule.value.statement.sqli_match_statement, null)] : v if v != null]
          content {
            field_to_match {
              dynamic "uri_path" {
                for_each = [for v in [try(sqli_match_statement.value.field_to_match.uri_path, null)] : v if v != null]
                content {}
              }
              dynamic "query_string" {
                for_each = [for v in [try(sqli_match_statement.value.field_to_match.query_string, null)] : v if v != null]
                content {}
              }
              dynamic "method" {
                for_each = [for v in [try(sqli_match_statement.value.field_to_match.method, null)] : v if v != null]
                content {}
              }
              dynamic "all_query_arguments" {
                for_each = [for v in [try(sqli_match_statement.value.field_to_match.all_query_arguments, null)] : v if v != null]
                content {}
              }
              dynamic "single_header" {
                for_each = [for v in [try(sqli_match_statement.value.field_to_match.single_header, null)] : v if v != null]
                content {
                  name = single_header.value.name
                }
              }
              dynamic "single_query_argument" {
                for_each = [for v in [try(sqli_match_statement.value.field_to_match.single_query_argument, null)] : v if v != null]
                content {
                  name = single_query_argument.value.name
                }
              }
              dynamic "body" {
                for_each = [for v in [try(sqli_match_statement.value.field_to_match.body, null)] : v if v != null]
                content {
                  oversize_handling = try(body.value.oversize_handling, "CONTINUE")
                }
              }
              dynamic "json_body" {
                for_each = [for v in [try(sqli_match_statement.value.field_to_match.json_body, null)] : v if v != null]
                content {
                  match_scope               = json_body.value.match_scope
                  invalid_fallback_behavior = try(json_body.value.invalid_fallback_behavior, "EVALUATE_AS_STRING")
                  oversize_handling         = try(json_body.value.oversize_handling, "CONTINUE")
                  match_pattern {
                    dynamic "all" {
                      for_each = [for v in [try(json_body.value.match_pattern.all, null)] : v if v != null]
                      content {}
                    }
                    included_paths = try(json_body.value.match_pattern.included_paths, null)
                  }
                }
              }
              dynamic "cookies" {
                for_each = [for v in [try(sqli_match_statement.value.field_to_match.cookies, null)] : v if v != null]
                content {
                  match_scope       = cookies.value.match_scope
                  oversize_handling = try(cookies.value.oversize_handling, "CONTINUE")
                  match_pattern {
                    dynamic "all" {
                      for_each = [for v in [try(cookies.value.match_pattern.all, null)] : v if v != null]
                      content {}
                    }
                    included_cookies = try(cookies.value.match_pattern.included_cookies, null)
                    excluded_cookies = try(cookies.value.match_pattern.excluded_cookies, null)
                  }
                }
              }
              dynamic "headers" {
                for_each = [for v in [try(sqli_match_statement.value.field_to_match.headers, null)] : v if v != null]
                content {
                  match_scope       = headers.value.match_scope
                  oversize_handling = try(headers.value.oversize_handling, "CONTINUE")
                  match_pattern {
                    dynamic "all" {
                      for_each = [for v in [try(headers.value.match_pattern.all, null)] : v if v != null]
                      content {}
                    }
                    included_headers = try(headers.value.match_pattern.included_headers, null)
                    excluded_headers = try(headers.value.match_pattern.excluded_headers, null)
                  }
                }
              }
              dynamic "ja3_fingerprint" {
                for_each = [for v in [try(sqli_match_statement.value.field_to_match.ja3_fingerprint, null)] : v if v != null]
                content {
                  fallback_behavior = ja3_fingerprint.value.fallback_behavior
                }
              }
              dynamic "header_order" {
                for_each = [for v in [try(sqli_match_statement.value.field_to_match.header_order, null)] : v if v != null]
                content {
                  oversize_handling = try(header_order.value.oversize_handling, "CONTINUE")
                }
              }
            }
            dynamic "text_transformation" {
              for_each = try(sqli_match_statement.value.text_transformation, [])
              content {
                priority = text_transformation.value.priority
                type     = text_transformation.value.type
              }
            }
          }
        }
        dynamic "xss_match_statement" {
          for_each = [for v in [try(rule.value.statement.xss_match_statement, null)] : v if v != null]
          content {
            field_to_match {
              dynamic "uri_path" {
                for_each = [for v in [try(xss_match_statement.value.field_to_match.uri_path, null)] : v if v != null]
                content {}
              }
              dynamic "query_string" {
                for_each = [for v in [try(xss_match_statement.value.field_to_match.query_string, null)] : v if v != null]
                content {}
              }
              dynamic "method" {
                for_each = [for v in [try(xss_match_statement.value.field_to_match.method, null)] : v if v != null]
                content {}
              }
              dynamic "all_query_arguments" {
                for_each = [for v in [try(xss_match_statement.value.field_to_match.all_query_arguments, null)] : v if v != null]
                content {}
              }
              dynamic "single_header" {
                for_each = [for v in [try(xss_match_statement.value.field_to_match.single_header, null)] : v if v != null]
                content {
                  name = single_header.value.name
                }
              }
              dynamic "single_query_argument" {
                for_each = [for v in [try(xss_match_statement.value.field_to_match.single_query_argument, null)] : v if v != null]
                content {
                  name = single_query_argument.value.name
                }
              }
              dynamic "body" {
                for_each = [for v in [try(xss_match_statement.value.field_to_match.body, null)] : v if v != null]
                content {
                  oversize_handling = try(body.value.oversize_handling, "CONTINUE")
                }
              }
              dynamic "json_body" {
                for_each = [for v in [try(xss_match_statement.value.field_to_match.json_body, null)] : v if v != null]
                content {
                  match_scope               = json_body.value.match_scope
                  invalid_fallback_behavior = try(json_body.value.invalid_fallback_behavior, "EVALUATE_AS_STRING")
                  oversize_handling         = try(json_body.value.oversize_handling, "CONTINUE")
                  match_pattern {
                    dynamic "all" {
                      for_each = [for v in [try(json_body.value.match_pattern.all, null)] : v if v != null]
                      content {}
                    }
                    included_paths = try(json_body.value.match_pattern.included_paths, null)
                  }
                }
              }
              dynamic "cookies" {
                for_each = [for v in [try(xss_match_statement.value.field_to_match.cookies, null)] : v if v != null]
                content {
                  match_scope       = cookies.value.match_scope
                  oversize_handling = try(cookies.value.oversize_handling, "CONTINUE")
                  match_pattern {
                    dynamic "all" {
                      for_each = [for v in [try(cookies.value.match_pattern.all, null)] : v if v != null]
                      content {}
                    }
                    included_cookies = try(cookies.value.match_pattern.included_cookies, null)
                    excluded_cookies = try(cookies.value.match_pattern.excluded_cookies, null)
                  }
                }
              }
              dynamic "headers" {
                for_each = [for v in [try(xss_match_statement.value.field_to_match.headers, null)] : v if v != null]
                content {
                  match_scope       = headers.value.match_scope
                  oversize_handling = try(headers.value.oversize_handling, "CONTINUE")
                  match_pattern {
                    dynamic "all" {
                      for_each = [for v in [try(headers.value.match_pattern.all, null)] : v if v != null]
                      content {}
                    }
                    included_headers = try(headers.value.match_pattern.included_headers, null)
                    excluded_headers = try(headers.value.match_pattern.excluded_headers, null)
                  }
                }
              }
              dynamic "ja3_fingerprint" {
                for_each = [for v in [try(xss_match_statement.value.field_to_match.ja3_fingerprint, null)] : v if v != null]
                content {
                  fallback_behavior = ja3_fingerprint.value.fallback_behavior
                }
              }
              dynamic "header_order" {
                for_each = [for v in [try(xss_match_statement.value.field_to_match.header_order, null)] : v if v != null]
                content {
                  oversize_handling = try(header_order.value.oversize_handling, "CONTINUE")
                }
              }
            }
            dynamic "text_transformation" {
              for_each = try(xss_match_statement.value.text_transformation, [])
              content {
                priority = text_transformation.value.priority
                type     = text_transformation.value.type
              }
            }
          }
        }
        dynamic "rate_based_statement" {
          for_each = [for v in [try(rule.value.statement.rate_based_statement, null)] : v if v != null]
          content {
            limit                 = rate_based_statement.value.limit
            aggregate_key_type    = try(rate_based_statement.value.aggregate_key_type, "IP")
            evaluation_window_sec = try(rate_based_statement.value.evaluation_window_sec, 300)
            dynamic "forwarded_ip_config" {
              for_each = [for v in [try(rate_based_statement.value.forwarded_ip_config, null)] : v if v != null]
              content {
                header_name       = forwarded_ip_config.value.header_name
                fallback_behavior = forwarded_ip_config.value.fallback_behavior
              }
            }
            dynamic "scope_down_statement" {
              for_each = [for v in [try(rate_based_statement.value.scope_down_statement, null)] : v if v != null]
              content {
                dynamic "byte_match_statement" {
                  for_each = [for v in [try(scope_down_statement.value.byte_match_statement, null)] : v if v != null]
                  content {
                    search_string         = byte_match_statement.value.search_string
                    positional_constraint = byte_match_statement.value.positional_constraint
                    field_to_match {
                      dynamic "uri_path" {
                        for_each = [for v in [try(byte_match_statement.value.field_to_match.uri_path, null)] : v if v != null]
                        content {}
                      }
                      dynamic "query_string" {
                        for_each = [for v in [try(byte_match_statement.value.field_to_match.query_string, null)] : v if v != null]
                        content {}
                      }
                      dynamic "method" {
                        for_each = [for v in [try(byte_match_statement.value.field_to_match.method, null)] : v if v != null]
                        content {}
                      }
                      dynamic "all_query_arguments" {
                        for_each = [for v in [try(byte_match_statement.value.field_to_match.all_query_arguments, null)] : v if v != null]
                        content {}
                      }
                      dynamic "single_header" {
                        for_each = [for v in [try(byte_match_statement.value.field_to_match.single_header, null)] : v if v != null]
                        content {
                          name = single_header.value.name
                        }
                      }
                      dynamic "single_query_argument" {
                        for_each = [for v in [try(byte_match_statement.value.field_to_match.single_query_argument, null)] : v if v != null]
                        content {
                          name = single_query_argument.value.name
                        }
                      }
                      dynamic "body" {
                        for_each = [for v in [try(byte_match_statement.value.field_to_match.body, null)] : v if v != null]
                        content {
                          oversize_handling = try(body.value.oversize_handling, "CONTINUE")
                        }
                      }
                      dynamic "json_body" {
                        for_each = [for v in [try(byte_match_statement.value.field_to_match.json_body, null)] : v if v != null]
                        content {
                          match_scope               = json_body.value.match_scope
                          invalid_fallback_behavior = try(json_body.value.invalid_fallback_behavior, "EVALUATE_AS_STRING")
                          oversize_handling         = try(json_body.value.oversize_handling, "CONTINUE")
                          match_pattern {
                            dynamic "all" {
                              for_each = [for v in [try(json_body.value.match_pattern.all, null)] : v if v != null]
                              content {}
                            }
                            included_paths = try(json_body.value.match_pattern.included_paths, null)
                          }
                        }
                      }
                      dynamic "cookies" {
                        for_each = [for v in [try(byte_match_statement.value.field_to_match.cookies, null)] : v if v != null]
                        content {
                          match_scope       = cookies.value.match_scope
                          oversize_handling = try(cookies.value.oversize_handling, "CONTINUE")
                          match_pattern {
                            dynamic "all" {
                              for_each = [for v in [try(cookies.value.match_pattern.all, null)] : v if v != null]
                              content {}
                            }
                            included_cookies = try(cookies.value.match_pattern.included_cookies, null)
                            excluded_cookies = try(cookies.value.match_pattern.excluded_cookies, null)
                          }
                        }
                      }
                      dynamic "headers" {
                        for_each = [for v in [try(byte_match_statement.value.field_to_match.headers, null)] : v if v != null]
                        content {
                          match_scope       = headers.value.match_scope
                          oversize_handling = try(headers.value.oversize_handling, "CONTINUE")
                          match_pattern {
                            dynamic "all" {
                              for_each = [for v in [try(headers.value.match_pattern.all, null)] : v if v != null]
                              content {}
                            }
                            included_headers = try(headers.value.match_pattern.included_headers, null)
                            excluded_headers = try(headers.value.match_pattern.excluded_headers, null)
                          }
                        }
                      }
                      dynamic "ja3_fingerprint" {
                        for_each = [for v in [try(byte_match_statement.value.field_to_match.ja3_fingerprint, null)] : v if v != null]
                        content {
                          fallback_behavior = ja3_fingerprint.value.fallback_behavior
                        }
                      }
                      dynamic "header_order" {
                        for_each = [for v in [try(byte_match_statement.value.field_to_match.header_order, null)] : v if v != null]
                        content {
                          oversize_handling = try(header_order.value.oversize_handling, "CONTINUE")
                        }
                      }
                    }
                    dynamic "text_transformation" {
                      for_each = try(byte_match_statement.value.text_transformation, [])
                      content {
                        priority = text_transformation.value.priority
                        type     = text_transformation.value.type
                      }
                    }
                  }
                }
                dynamic "geo_match_statement" {
                  for_each = [for v in [try(scope_down_statement.value.geo_match_statement, null)] : v if v != null]
                  content {
                    country_codes = geo_match_statement.value.country_codes
                    dynamic "forwarded_ip_config" {
                      for_each = [for v in [try(geo_match_statement.value.forwarded_ip_config, null)] : v if v != null]
                      content {
                        header_name       = forwarded_ip_config.value.header_name
                        fallback_behavior = forwarded_ip_config.value.fallback_behavior
                      }
                    }
                  }
                }
                dynamic "ip_set_reference_statement" {
                  for_each = [for v in [try(scope_down_statement.value.ip_set_reference_statement, null)] : v if v != null]
                  content {
                    arn = ip_set_reference_statement.value.arn
                    dynamic "ip_set_forwarded_ip_config" {
                      for_each = [for v in [try(ip_set_reference_statement.value.ip_set_forwarded_ip_config, null)] : v if v != null]
                      content {
                        header_name       = ip_set_forwarded_ip_config.value.header_name
                        fallback_behavior = ip_set_forwarded_ip_config.value.fallback_behavior
                        position          = ip_set_forwarded_ip_config.value.position
                      }
                    }
                  }
                }
                dynamic "label_match_statement" {
                  for_each = [for v in [try(scope_down_statement.value.label_match_statement, null)] : v if v != null]
                  content {
                    scope = label_match_statement.value.scope
                    key   = label_match_statement.value.key
                  }
                }
                dynamic "regex_match_statement" {
                  for_each = [for v in [try(scope_down_statement.value.regex_match_statement, null)] : v if v != null]
                  content {
                    regex_string = regex_match_statement.value.regex_string
                    field_to_match {
                      dynamic "uri_path" {
                        for_each = [for v in [try(regex_match_statement.value.field_to_match.uri_path, null)] : v if v != null]
                        content {}
                      }
                      dynamic "query_string" {
                        for_each = [for v in [try(regex_match_statement.value.field_to_match.query_string, null)] : v if v != null]
                        content {}
                      }
                      dynamic "method" {
                        for_each = [for v in [try(regex_match_statement.value.field_to_match.method, null)] : v if v != null]
                        content {}
                      }
                      dynamic "all_query_arguments" {
                        for_each = [for v in [try(regex_match_statement.value.field_to_match.all_query_arguments, null)] : v if v != null]
                        content {}
                      }
                      dynamic "single_header" {
                        for_each = [for v in [try(regex_match_statement.value.field_to_match.single_header, null)] : v if v != null]
                        content {
                          name = single_header.value.name
                        }
                      }
                      dynamic "single_query_argument" {
                        for_each = [for v in [try(regex_match_statement.value.field_to_match.single_query_argument, null)] : v if v != null]
                        content {
                          name = single_query_argument.value.name
                        }
                      }
                      dynamic "body" {
                        for_each = [for v in [try(regex_match_statement.value.field_to_match.body, null)] : v if v != null]
                        content {
                          oversize_handling = try(body.value.oversize_handling, "CONTINUE")
                        }
                      }
                      dynamic "json_body" {
                        for_each = [for v in [try(regex_match_statement.value.field_to_match.json_body, null)] : v if v != null]
                        content {
                          match_scope               = json_body.value.match_scope
                          invalid_fallback_behavior = try(json_body.value.invalid_fallback_behavior, "EVALUATE_AS_STRING")
                          oversize_handling         = try(json_body.value.oversize_handling, "CONTINUE")
                          match_pattern {
                            dynamic "all" {
                              for_each = [for v in [try(json_body.value.match_pattern.all, null)] : v if v != null]
                              content {}
                            }
                            included_paths = try(json_body.value.match_pattern.included_paths, null)
                          }
                        }
                      }
                      dynamic "cookies" {
                        for_each = [for v in [try(regex_match_statement.value.field_to_match.cookies, null)] : v if v != null]
                        content {
                          match_scope       = cookies.value.match_scope
                          oversize_handling = try(cookies.value.oversize_handling, "CONTINUE")
                          match_pattern {
                            dynamic "all" {
                              for_each = [for v in [try(cookies.value.match_pattern.all, null)] : v if v != null]
                              content {}
                            }
                            included_cookies = try(cookies.value.match_pattern.included_cookies, null)
                            excluded_cookies = try(cookies.value.match_pattern.excluded_cookies, null)
                          }
                        }
                      }
                      dynamic "headers" {
                        for_each = [for v in [try(regex_match_statement.value.field_to_match.headers, null)] : v if v != null]
                        content {
                          match_scope       = headers.value.match_scope
                          oversize_handling = try(headers.value.oversize_handling, "CONTINUE")
                          match_pattern {
                            dynamic "all" {
                              for_each = [for v in [try(headers.value.match_pattern.all, null)] : v if v != null]
                              content {}
                            }
                            included_headers = try(headers.value.match_pattern.included_headers, null)
                            excluded_headers = try(headers.value.match_pattern.excluded_headers, null)
                          }
                        }
                      }
                      dynamic "ja3_fingerprint" {
                        for_each = [for v in [try(regex_match_statement.value.field_to_match.ja3_fingerprint, null)] : v if v != null]
                        content {
                          fallback_behavior = ja3_fingerprint.value.fallback_behavior
                        }
                      }
                      dynamic "header_order" {
                        for_each = [for v in [try(regex_match_statement.value.field_to_match.header_order, null)] : v if v != null]
                        content {
                          oversize_handling = try(header_order.value.oversize_handling, "CONTINUE")
                        }
                      }
                    }
                    dynamic "text_transformation" {
                      for_each = try(regex_match_statement.value.text_transformation, [])
                      content {
                        priority = text_transformation.value.priority
                        type     = text_transformation.value.type
                      }
                    }
                  }
                }
                dynamic "regex_pattern_set_reference_statement" {
                  for_each = [for v in [try(scope_down_statement.value.regex_pattern_set_reference_statement, null)] : v if v != null]
                  content {
                    arn = regex_pattern_set_reference_statement.value.arn
                    field_to_match {
                      dynamic "uri_path" {
                        for_each = [for v in [try(regex_pattern_set_reference_statement.value.field_to_match.uri_path, null)] : v if v != null]
                        content {}
                      }
                      dynamic "query_string" {
                        for_each = [for v in [try(regex_pattern_set_reference_statement.value.field_to_match.query_string, null)] : v if v != null]
                        content {}
                      }
                      dynamic "method" {
                        for_each = [for v in [try(regex_pattern_set_reference_statement.value.field_to_match.method, null)] : v if v != null]
                        content {}
                      }
                      dynamic "all_query_arguments" {
                        for_each = [for v in [try(regex_pattern_set_reference_statement.value.field_to_match.all_query_arguments, null)] : v if v != null]
                        content {}
                      }
                      dynamic "single_header" {
                        for_each = [for v in [try(regex_pattern_set_reference_statement.value.field_to_match.single_header, null)] : v if v != null]
                        content {
                          name = single_header.value.name
                        }
                      }
                      dynamic "single_query_argument" {
                        for_each = [for v in [try(regex_pattern_set_reference_statement.value.field_to_match.single_query_argument, null)] : v if v != null]
                        content {
                          name = single_query_argument.value.name
                        }
                      }
                      dynamic "body" {
                        for_each = [for v in [try(regex_pattern_set_reference_statement.value.field_to_match.body, null)] : v if v != null]
                        content {
                          oversize_handling = try(body.value.oversize_handling, "CONTINUE")
                        }
                      }
                      dynamic "json_body" {
                        for_each = [for v in [try(regex_pattern_set_reference_statement.value.field_to_match.json_body, null)] : v if v != null]
                        content {
                          match_scope               = json_body.value.match_scope
                          invalid_fallback_behavior = try(json_body.value.invalid_fallback_behavior, "EVALUATE_AS_STRING")
                          oversize_handling         = try(json_body.value.oversize_handling, "CONTINUE")
                          match_pattern {
                            dynamic "all" {
                              for_each = [for v in [try(json_body.value.match_pattern.all, null)] : v if v != null]
                              content {}
                            }
                            included_paths = try(json_body.value.match_pattern.included_paths, null)
                          }
                        }
                      }
                      dynamic "cookies" {
                        for_each = [for v in [try(regex_pattern_set_reference_statement.value.field_to_match.cookies, null)] : v if v != null]
                        content {
                          match_scope       = cookies.value.match_scope
                          oversize_handling = try(cookies.value.oversize_handling, "CONTINUE")
                          match_pattern {
                            dynamic "all" {
                              for_each = [for v in [try(cookies.value.match_pattern.all, null)] : v if v != null]
                              content {}
                            }
                            included_cookies = try(cookies.value.match_pattern.included_cookies, null)
                            excluded_cookies = try(cookies.value.match_pattern.excluded_cookies, null)
                          }
                        }
                      }
                      dynamic "headers" {
                        for_each = [for v in [try(regex_pattern_set_reference_statement.value.field_to_match.headers, null)] : v if v != null]
                        content {
                          match_scope       = headers.value.match_scope
                          oversize_handling = try(headers.value.oversize_handling, "CONTINUE")
                          match_pattern {
                            dynamic "all" {
                              for_each = [for v in [try(headers.value.match_pattern.all, null)] : v if v != null]
                              content {}
                            }
                            included_headers = try(headers.value.match_pattern.included_headers, null)
                            excluded_headers = try(headers.value.match_pattern.excluded_headers, null)
                          }
                        }
                      }
                      dynamic "ja3_fingerprint" {
                        for_each = [for v in [try(regex_pattern_set_reference_statement.value.field_to_match.ja3_fingerprint, null)] : v if v != null]
                        content {
                          fallback_behavior = ja3_fingerprint.value.fallback_behavior
                        }
                      }
                      dynamic "header_order" {
                        for_each = [for v in [try(regex_pattern_set_reference_statement.value.field_to_match.header_order, null)] : v if v != null]
                        content {
                          oversize_handling = try(header_order.value.oversize_handling, "CONTINUE")
                        }
                      }
                    }
                    dynamic "text_transformation" {
                      for_each = try(regex_pattern_set_reference_statement.value.text_transformation, [])
                      content {
                        priority = text_transformation.value.priority
                        type     = text_transformation.value.type
                      }
                    }
                  }
                }
                dynamic "size_constraint_statement" {
                  for_each = [for v in [try(scope_down_statement.value.size_constraint_statement, null)] : v if v != null]
                  content {
                    comparison_operator = size_constraint_statement.value.comparison_operator
                    size                = size_constraint_statement.value.size
                    field_to_match {
                      dynamic "uri_path" {
                        for_each = [for v in [try(size_constraint_statement.value.field_to_match.uri_path, null)] : v if v != null]
                        content {}
                      }
                      dynamic "query_string" {
                        for_each = [for v in [try(size_constraint_statement.value.field_to_match.query_string, null)] : v if v != null]
                        content {}
                      }
                      dynamic "method" {
                        for_each = [for v in [try(size_constraint_statement.value.field_to_match.method, null)] : v if v != null]
                        content {}
                      }
                      dynamic "all_query_arguments" {
                        for_each = [for v in [try(size_constraint_statement.value.field_to_match.all_query_arguments, null)] : v if v != null]
                        content {}
                      }
                      dynamic "single_header" {
                        for_each = [for v in [try(size_constraint_statement.value.field_to_match.single_header, null)] : v if v != null]
                        content {
                          name = single_header.value.name
                        }
                      }
                      dynamic "single_query_argument" {
                        for_each = [for v in [try(size_constraint_statement.value.field_to_match.single_query_argument, null)] : v if v != null]
                        content {
                          name = single_query_argument.value.name
                        }
                      }
                      dynamic "body" {
                        for_each = [for v in [try(size_constraint_statement.value.field_to_match.body, null)] : v if v != null]
                        content {
                          oversize_handling = try(body.value.oversize_handling, "CONTINUE")
                        }
                      }
                      dynamic "json_body" {
                        for_each = [for v in [try(size_constraint_statement.value.field_to_match.json_body, null)] : v if v != null]
                        content {
                          match_scope               = json_body.value.match_scope
                          invalid_fallback_behavior = try(json_body.value.invalid_fallback_behavior, "EVALUATE_AS_STRING")
                          oversize_handling         = try(json_body.value.oversize_handling, "CONTINUE")
                          match_pattern {
                            dynamic "all" {
                              for_each = [for v in [try(json_body.value.match_pattern.all, null)] : v if v != null]
                              content {}
                            }
                            included_paths = try(json_body.value.match_pattern.included_paths, null)
                          }
                        }
                      }
                      dynamic "cookies" {
                        for_each = [for v in [try(size_constraint_statement.value.field_to_match.cookies, null)] : v if v != null]
                        content {
                          match_scope       = cookies.value.match_scope
                          oversize_handling = try(cookies.value.oversize_handling, "CONTINUE")
                          match_pattern {
                            dynamic "all" {
                              for_each = [for v in [try(cookies.value.match_pattern.all, null)] : v if v != null]
                              content {}
                            }
                            included_cookies = try(cookies.value.match_pattern.included_cookies, null)
                            excluded_cookies = try(cookies.value.match_pattern.excluded_cookies, null)
                          }
                        }
                      }
                      dynamic "headers" {
                        for_each = [for v in [try(size_constraint_statement.value.field_to_match.headers, null)] : v if v != null]
                        content {
                          match_scope       = headers.value.match_scope
                          oversize_handling = try(headers.value.oversize_handling, "CONTINUE")
                          match_pattern {
                            dynamic "all" {
                              for_each = [for v in [try(headers.value.match_pattern.all, null)] : v if v != null]
                              content {}
                            }
                            included_headers = try(headers.value.match_pattern.included_headers, null)
                            excluded_headers = try(headers.value.match_pattern.excluded_headers, null)
                          }
                        }
                      }
                      dynamic "ja3_fingerprint" {
                        for_each = [for v in [try(size_constraint_statement.value.field_to_match.ja3_fingerprint, null)] : v if v != null]
                        content {
                          fallback_behavior = ja3_fingerprint.value.fallback_behavior
                        }
                      }
                      dynamic "header_order" {
                        for_each = [for v in [try(size_constraint_statement.value.field_to_match.header_order, null)] : v if v != null]
                        content {
                          oversize_handling = try(header_order.value.oversize_handling, "CONTINUE")
                        }
                      }
                    }
                    dynamic "text_transformation" {
                      for_each = try(size_constraint_statement.value.text_transformation, [])
                      content {
                        priority = text_transformation.value.priority
                        type     = text_transformation.value.type
                      }
                    }
                  }
                }
                dynamic "sqli_match_statement" {
                  for_each = [for v in [try(scope_down_statement.value.sqli_match_statement, null)] : v if v != null]
                  content {
                    field_to_match {
                      dynamic "uri_path" {
                        for_each = [for v in [try(sqli_match_statement.value.field_to_match.uri_path, null)] : v if v != null]
                        content {}
                      }
                      dynamic "query_string" {
                        for_each = [for v in [try(sqli_match_statement.value.field_to_match.query_string, null)] : v if v != null]
                        content {}
                      }
                      dynamic "method" {
                        for_each = [for v in [try(sqli_match_statement.value.field_to_match.method, null)] : v if v != null]
                        content {}
                      }
                      dynamic "all_query_arguments" {
                        for_each = [for v in [try(sqli_match_statement.value.field_to_match.all_query_arguments, null)] : v if v != null]
                        content {}
                      }
                      dynamic "single_header" {
                        for_each = [for v in [try(sqli_match_statement.value.field_to_match.single_header, null)] : v if v != null]
                        content {
                          name = single_header.value.name
                        }
                      }
                      dynamic "single_query_argument" {
                        for_each = [for v in [try(sqli_match_statement.value.field_to_match.single_query_argument, null)] : v if v != null]
                        content {
                          name = single_query_argument.value.name
                        }
                      }
                      dynamic "body" {
                        for_each = [for v in [try(sqli_match_statement.value.field_to_match.body, null)] : v if v != null]
                        content {
                          oversize_handling = try(body.value.oversize_handling, "CONTINUE")
                        }
                      }
                      dynamic "json_body" {
                        for_each = [for v in [try(sqli_match_statement.value.field_to_match.json_body, null)] : v if v != null]
                        content {
                          match_scope               = json_body.value.match_scope
                          invalid_fallback_behavior = try(json_body.value.invalid_fallback_behavior, "EVALUATE_AS_STRING")
                          oversize_handling         = try(json_body.value.oversize_handling, "CONTINUE")
                          match_pattern {
                            dynamic "all" {
                              for_each = [for v in [try(json_body.value.match_pattern.all, null)] : v if v != null]
                              content {}
                            }
                            included_paths = try(json_body.value.match_pattern.included_paths, null)
                          }
                        }
                      }
                      dynamic "cookies" {
                        for_each = [for v in [try(sqli_match_statement.value.field_to_match.cookies, null)] : v if v != null]
                        content {
                          match_scope       = cookies.value.match_scope
                          oversize_handling = try(cookies.value.oversize_handling, "CONTINUE")
                          match_pattern {
                            dynamic "all" {
                              for_each = [for v in [try(cookies.value.match_pattern.all, null)] : v if v != null]
                              content {}
                            }
                            included_cookies = try(cookies.value.match_pattern.included_cookies, null)
                            excluded_cookies = try(cookies.value.match_pattern.excluded_cookies, null)
                          }
                        }
                      }
                      dynamic "headers" {
                        for_each = [for v in [try(sqli_match_statement.value.field_to_match.headers, null)] : v if v != null]
                        content {
                          match_scope       = headers.value.match_scope
                          oversize_handling = try(headers.value.oversize_handling, "CONTINUE")
                          match_pattern {
                            dynamic "all" {
                              for_each = [for v in [try(headers.value.match_pattern.all, null)] : v if v != null]
                              content {}
                            }
                            included_headers = try(headers.value.match_pattern.included_headers, null)
                            excluded_headers = try(headers.value.match_pattern.excluded_headers, null)
                          }
                        }
                      }
                      dynamic "ja3_fingerprint" {
                        for_each = [for v in [try(sqli_match_statement.value.field_to_match.ja3_fingerprint, null)] : v if v != null]
                        content {
                          fallback_behavior = ja3_fingerprint.value.fallback_behavior
                        }
                      }
                      dynamic "header_order" {
                        for_each = [for v in [try(sqli_match_statement.value.field_to_match.header_order, null)] : v if v != null]
                        content {
                          oversize_handling = try(header_order.value.oversize_handling, "CONTINUE")
                        }
                      }
                    }
                    dynamic "text_transformation" {
                      for_each = try(sqli_match_statement.value.text_transformation, [])
                      content {
                        priority = text_transformation.value.priority
                        type     = text_transformation.value.type
                      }
                    }
                  }
                }
                dynamic "xss_match_statement" {
                  for_each = [for v in [try(scope_down_statement.value.xss_match_statement, null)] : v if v != null]
                  content {
                    field_to_match {
                      dynamic "uri_path" {
                        for_each = [for v in [try(xss_match_statement.value.field_to_match.uri_path, null)] : v if v != null]
                        content {}
                      }
                      dynamic "query_string" {
                        for_each = [for v in [try(xss_match_statement.value.field_to_match.query_string, null)] : v if v != null]
                        content {}
                      }
                      dynamic "method" {
                        for_each = [for v in [try(xss_match_statement.value.field_to_match.method, null)] : v if v != null]
                        content {}
                      }
                      dynamic "all_query_arguments" {
                        for_each = [for v in [try(xss_match_statement.value.field_to_match.all_query_arguments, null)] : v if v != null]
                        content {}
                      }
                      dynamic "single_header" {
                        for_each = [for v in [try(xss_match_statement.value.field_to_match.single_header, null)] : v if v != null]
                        content {
                          name = single_header.value.name
                        }
                      }
                      dynamic "single_query_argument" {
                        for_each = [for v in [try(xss_match_statement.value.field_to_match.single_query_argument, null)] : v if v != null]
                        content {
                          name = single_query_argument.value.name
                        }
                      }
                      dynamic "body" {
                        for_each = [for v in [try(xss_match_statement.value.field_to_match.body, null)] : v if v != null]
                        content {
                          oversize_handling = try(body.value.oversize_handling, "CONTINUE")
                        }
                      }
                      dynamic "json_body" {
                        for_each = [for v in [try(xss_match_statement.value.field_to_match.json_body, null)] : v if v != null]
                        content {
                          match_scope               = json_body.value.match_scope
                          invalid_fallback_behavior = try(json_body.value.invalid_fallback_behavior, "EVALUATE_AS_STRING")
                          oversize_handling         = try(json_body.value.oversize_handling, "CONTINUE")
                          match_pattern {
                            dynamic "all" {
                              for_each = [for v in [try(json_body.value.match_pattern.all, null)] : v if v != null]
                              content {}
                            }
                            included_paths = try(json_body.value.match_pattern.included_paths, null)
                          }
                        }
                      }
                      dynamic "cookies" {
                        for_each = [for v in [try(xss_match_statement.value.field_to_match.cookies, null)] : v if v != null]
                        content {
                          match_scope       = cookies.value.match_scope
                          oversize_handling = try(cookies.value.oversize_handling, "CONTINUE")
                          match_pattern {
                            dynamic "all" {
                              for_each = [for v in [try(cookies.value.match_pattern.all, null)] : v if v != null]
                              content {}
                            }
                            included_cookies = try(cookies.value.match_pattern.included_cookies, null)
                            excluded_cookies = try(cookies.value.match_pattern.excluded_cookies, null)
                          }
                        }
                      }
                      dynamic "headers" {
                        for_each = [for v in [try(xss_match_statement.value.field_to_match.headers, null)] : v if v != null]
                        content {
                          match_scope       = headers.value.match_scope
                          oversize_handling = try(headers.value.oversize_handling, "CONTINUE")
                          match_pattern {
                            dynamic "all" {
                              for_each = [for v in [try(headers.value.match_pattern.all, null)] : v if v != null]
                              content {}
                            }
                            included_headers = try(headers.value.match_pattern.included_headers, null)
                            excluded_headers = try(headers.value.match_pattern.excluded_headers, null)
                          }
                        }
                      }
                      dynamic "ja3_fingerprint" {
                        for_each = [for v in [try(xss_match_statement.value.field_to_match.ja3_fingerprint, null)] : v if v != null]
                        content {
                          fallback_behavior = ja3_fingerprint.value.fallback_behavior
                        }
                      }
                      dynamic "header_order" {
                        for_each = [for v in [try(xss_match_statement.value.field_to_match.header_order, null)] : v if v != null]
                        content {
                          oversize_handling = try(header_order.value.oversize_handling, "CONTINUE")
                        }
                      }
                    }
                    dynamic "text_transformation" {
                      for_each = try(xss_match_statement.value.text_transformation, [])
                      content {
                        priority = text_transformation.value.priority
                        type     = text_transformation.value.type
                      }
                    }
                  }
                }
                dynamic "and_statement" {
                  for_each = [for v in [try(scope_down_statement.value.and_statement, null)] : v if v != null]
                  content {
                    dynamic "statement" {
                      for_each = and_statement.value.statements
                      content {
                        dynamic "byte_match_statement" {
                          for_each = [for v in [try(statement.value.byte_match_statement, null)] : v if v != null]
                          content {
                            search_string         = byte_match_statement.value.search_string
                            positional_constraint = byte_match_statement.value.positional_constraint
                            field_to_match {
                              dynamic "uri_path" {
                                for_each = [for v in [try(byte_match_statement.value.field_to_match.uri_path, null)] : v if v != null]
                                content {}
                              }
                              dynamic "query_string" {
                                for_each = [for v in [try(byte_match_statement.value.field_to_match.query_string, null)] : v if v != null]
                                content {}
                              }
                              dynamic "method" {
                                for_each = [for v in [try(byte_match_statement.value.field_to_match.method, null)] : v if v != null]
                                content {}
                              }
                              dynamic "all_query_arguments" {
                                for_each = [for v in [try(byte_match_statement.value.field_to_match.all_query_arguments, null)] : v if v != null]
                                content {}
                              }
                              dynamic "single_header" {
                                for_each = [for v in [try(byte_match_statement.value.field_to_match.single_header, null)] : v if v != null]
                                content {
                                  name = single_header.value.name
                                }
                              }
                              dynamic "single_query_argument" {
                                for_each = [for v in [try(byte_match_statement.value.field_to_match.single_query_argument, null)] : v if v != null]
                                content {
                                  name = single_query_argument.value.name
                                }
                              }
                              dynamic "body" {
                                for_each = [for v in [try(byte_match_statement.value.field_to_match.body, null)] : v if v != null]
                                content {
                                  oversize_handling = try(body.value.oversize_handling, "CONTINUE")
                                }
                              }
                              dynamic "json_body" {
                                for_each = [for v in [try(byte_match_statement.value.field_to_match.json_body, null)] : v if v != null]
                                content {
                                  match_scope               = json_body.value.match_scope
                                  invalid_fallback_behavior = try(json_body.value.invalid_fallback_behavior, "EVALUATE_AS_STRING")
                                  oversize_handling         = try(json_body.value.oversize_handling, "CONTINUE")
                                  match_pattern {
                                    dynamic "all" {
                                      for_each = [for v in [try(json_body.value.match_pattern.all, null)] : v if v != null]
                                      content {}
                                    }
                                    included_paths = try(json_body.value.match_pattern.included_paths, null)
                                  }
                                }
                              }
                              dynamic "cookies" {
                                for_each = [for v in [try(byte_match_statement.value.field_to_match.cookies, null)] : v if v != null]
                                content {
                                  match_scope       = cookies.value.match_scope
                                  oversize_handling = try(cookies.value.oversize_handling, "CONTINUE")
                                  match_pattern {
                                    dynamic "all" {
                                      for_each = [for v in [try(cookies.value.match_pattern.all, null)] : v if v != null]
                                      content {}
                                    }
                                    included_cookies = try(cookies.value.match_pattern.included_cookies, null)
                                    excluded_cookies = try(cookies.value.match_pattern.excluded_cookies, null)
                                  }
                                }
                              }
                              dynamic "headers" {
                                for_each = [for v in [try(byte_match_statement.value.field_to_match.headers, null)] : v if v != null]
                                content {
                                  match_scope       = headers.value.match_scope
                                  oversize_handling = try(headers.value.oversize_handling, "CONTINUE")
                                  match_pattern {
                                    dynamic "all" {
                                      for_each = [for v in [try(headers.value.match_pattern.all, null)] : v if v != null]
                                      content {}
                                    }
                                    included_headers = try(headers.value.match_pattern.included_headers, null)
                                    excluded_headers = try(headers.value.match_pattern.excluded_headers, null)
                                  }
                                }
                              }
                              dynamic "ja3_fingerprint" {
                                for_each = [for v in [try(byte_match_statement.value.field_to_match.ja3_fingerprint, null)] : v if v != null]
                                content {
                                  fallback_behavior = ja3_fingerprint.value.fallback_behavior
                                }
                              }
                              dynamic "header_order" {
                                for_each = [for v in [try(byte_match_statement.value.field_to_match.header_order, null)] : v if v != null]
                                content {
                                  oversize_handling = try(header_order.value.oversize_handling, "CONTINUE")
                                }
                              }
                            }
                            dynamic "text_transformation" {
                              for_each = try(byte_match_statement.value.text_transformation, [])
                              content {
                                priority = text_transformation.value.priority
                                type     = text_transformation.value.type
                              }
                            }
                          }
                        }
                        dynamic "geo_match_statement" {
                          for_each = [for v in [try(statement.value.geo_match_statement, null)] : v if v != null]
                          content {
                            country_codes = geo_match_statement.value.country_codes
                            dynamic "forwarded_ip_config" {
                              for_each = [for v in [try(geo_match_statement.value.forwarded_ip_config, null)] : v if v != null]
                              content {
                                header_name       = forwarded_ip_config.value.header_name
                                fallback_behavior = forwarded_ip_config.value.fallback_behavior
                              }
                            }
                          }
                        }
                        dynamic "ip_set_reference_statement" {
                          for_each = [for v in [try(statement.value.ip_set_reference_statement, null)] : v if v != null]
                          content {
                            arn = ip_set_reference_statement.value.arn
                            dynamic "ip_set_forwarded_ip_config" {
                              for_each = [for v in [try(ip_set_reference_statement.value.ip_set_forwarded_ip_config, null)] : v if v != null]
                              content {
                                header_name       = ip_set_forwarded_ip_config.value.header_name
                                fallback_behavior = ip_set_forwarded_ip_config.value.fallback_behavior
                                position          = ip_set_forwarded_ip_config.value.position
                              }
                            }
                          }
                        }
                        dynamic "label_match_statement" {
                          for_each = [for v in [try(statement.value.label_match_statement, null)] : v if v != null]
                          content {
                            scope = label_match_statement.value.scope
                            key   = label_match_statement.value.key
                          }
                        }
                      }
                    }
                  }
                }
                dynamic "or_statement" {
                  for_each = [for v in [try(scope_down_statement.value.or_statement, null)] : v if v != null]
                  content {
                    dynamic "statement" {
                      for_each = or_statement.value.statements
                      content {
                        dynamic "byte_match_statement" {
                          for_each = [for v in [try(statement.value.byte_match_statement, null)] : v if v != null]
                          content {
                            search_string         = byte_match_statement.value.search_string
                            positional_constraint = byte_match_statement.value.positional_constraint
                            field_to_match {
                              dynamic "uri_path" {
                                for_each = [for v in [try(byte_match_statement.value.field_to_match.uri_path, null)] : v if v != null]
                                content {}
                              }
                              dynamic "query_string" {
                                for_each = [for v in [try(byte_match_statement.value.field_to_match.query_string, null)] : v if v != null]
                                content {}
                              }
                              dynamic "method" {
                                for_each = [for v in [try(byte_match_statement.value.field_to_match.method, null)] : v if v != null]
                                content {}
                              }
                              dynamic "all_query_arguments" {
                                for_each = [for v in [try(byte_match_statement.value.field_to_match.all_query_arguments, null)] : v if v != null]
                                content {}
                              }
                              dynamic "single_header" {
                                for_each = [for v in [try(byte_match_statement.value.field_to_match.single_header, null)] : v if v != null]
                                content {
                                  name = single_header.value.name
                                }
                              }
                              dynamic "single_query_argument" {
                                for_each = [for v in [try(byte_match_statement.value.field_to_match.single_query_argument, null)] : v if v != null]
                                content {
                                  name = single_query_argument.value.name
                                }
                              }
                              dynamic "body" {
                                for_each = [for v in [try(byte_match_statement.value.field_to_match.body, null)] : v if v != null]
                                content {
                                  oversize_handling = try(body.value.oversize_handling, "CONTINUE")
                                }
                              }
                              dynamic "json_body" {
                                for_each = [for v in [try(byte_match_statement.value.field_to_match.json_body, null)] : v if v != null]
                                content {
                                  match_scope               = json_body.value.match_scope
                                  invalid_fallback_behavior = try(json_body.value.invalid_fallback_behavior, "EVALUATE_AS_STRING")
                                  oversize_handling         = try(json_body.value.oversize_handling, "CONTINUE")
                                  match_pattern {
                                    dynamic "all" {
                                      for_each = [for v in [try(json_body.value.match_pattern.all, null)] : v if v != null]
                                      content {}
                                    }
                                    included_paths = try(json_body.value.match_pattern.included_paths, null)
                                  }
                                }
                              }
                              dynamic "cookies" {
                                for_each = [for v in [try(byte_match_statement.value.field_to_match.cookies, null)] : v if v != null]
                                content {
                                  match_scope       = cookies.value.match_scope
                                  oversize_handling = try(cookies.value.oversize_handling, "CONTINUE")
                                  match_pattern {
                                    dynamic "all" {
                                      for_each = [for v in [try(cookies.value.match_pattern.all, null)] : v if v != null]
                                      content {}
                                    }
                                    included_cookies = try(cookies.value.match_pattern.included_cookies, null)
                                    excluded_cookies = try(cookies.value.match_pattern.excluded_cookies, null)
                                  }
                                }
                              }
                              dynamic "headers" {
                                for_each = [for v in [try(byte_match_statement.value.field_to_match.headers, null)] : v if v != null]
                                content {
                                  match_scope       = headers.value.match_scope
                                  oversize_handling = try(headers.value.oversize_handling, "CONTINUE")
                                  match_pattern {
                                    dynamic "all" {
                                      for_each = [for v in [try(headers.value.match_pattern.all, null)] : v if v != null]
                                      content {}
                                    }
                                    included_headers = try(headers.value.match_pattern.included_headers, null)
                                    excluded_headers = try(headers.value.match_pattern.excluded_headers, null)
                                  }
                                }
                              }
                              dynamic "ja3_fingerprint" {
                                for_each = [for v in [try(byte_match_statement.value.field_to_match.ja3_fingerprint, null)] : v if v != null]
                                content {
                                  fallback_behavior = ja3_fingerprint.value.fallback_behavior
                                }
                              }
                              dynamic "header_order" {
                                for_each = [for v in [try(byte_match_statement.value.field_to_match.header_order, null)] : v if v != null]
                                content {
                                  oversize_handling = try(header_order.value.oversize_handling, "CONTINUE")
                                }
                              }
                            }
                            dynamic "text_transformation" {
                              for_each = try(byte_match_statement.value.text_transformation, [])
                              content {
                                priority = text_transformation.value.priority
                                type     = text_transformation.value.type
                              }
                            }
                          }
                        }
                        dynamic "geo_match_statement" {
                          for_each = [for v in [try(statement.value.geo_match_statement, null)] : v if v != null]
                          content {
                            country_codes = geo_match_statement.value.country_codes
                            dynamic "forwarded_ip_config" {
                              for_each = [for v in [try(geo_match_statement.value.forwarded_ip_config, null)] : v if v != null]
                              content {
                                header_name       = forwarded_ip_config.value.header_name
                                fallback_behavior = forwarded_ip_config.value.fallback_behavior
                              }
                            }
                          }
                        }
                        dynamic "ip_set_reference_statement" {
                          for_each = [for v in [try(statement.value.ip_set_reference_statement, null)] : v if v != null]
                          content {
                            arn = ip_set_reference_statement.value.arn
                            dynamic "ip_set_forwarded_ip_config" {
                              for_each = [for v in [try(ip_set_reference_statement.value.ip_set_forwarded_ip_config, null)] : v if v != null]
                              content {
                                header_name       = ip_set_forwarded_ip_config.value.header_name
                                fallback_behavior = ip_set_forwarded_ip_config.value.fallback_behavior
                                position          = ip_set_forwarded_ip_config.value.position
                              }
                            }
                          }
                        }
                        dynamic "label_match_statement" {
                          for_each = [for v in [try(statement.value.label_match_statement, null)] : v if v != null]
                          content {
                            scope = label_match_statement.value.scope
                            key   = label_match_statement.value.key
                          }
                        }
                      }
                    }
                  }
                }
                dynamic "not_statement" {
                  for_each = [for v in [try(scope_down_statement.value.not_statement, null)] : v if v != null]
                  content {
                    statement {
                      dynamic "byte_match_statement" {
                        for_each = [for v in [try(not_statement.value.statement.byte_match_statement, null)] : v if v != null]
                        content {
                          search_string         = byte_match_statement.value.search_string
                          positional_constraint = byte_match_statement.value.positional_constraint
                          field_to_match {
                            dynamic "uri_path" {
                              for_each = [for v in [try(byte_match_statement.value.field_to_match.uri_path, null)] : v if v != null]
                              content {}
                            }
                            dynamic "query_string" {
                              for_each = [for v in [try(byte_match_statement.value.field_to_match.query_string, null)] : v if v != null]
                              content {}
                            }
                            dynamic "method" {
                              for_each = [for v in [try(byte_match_statement.value.field_to_match.method, null)] : v if v != null]
                              content {}
                            }
                            dynamic "all_query_arguments" {
                              for_each = [for v in [try(byte_match_statement.value.field_to_match.all_query_arguments, null)] : v if v != null]
                              content {}
                            }
                            dynamic "single_header" {
                              for_each = [for v in [try(byte_match_statement.value.field_to_match.single_header, null)] : v if v != null]
                              content {
                                name = single_header.value.name
                              }
                            }
                            dynamic "single_query_argument" {
                              for_each = [for v in [try(byte_match_statement.value.field_to_match.single_query_argument, null)] : v if v != null]
                              content {
                                name = single_query_argument.value.name
                              }
                            }
                            dynamic "body" {
                              for_each = [for v in [try(byte_match_statement.value.field_to_match.body, null)] : v if v != null]
                              content {
                                oversize_handling = try(body.value.oversize_handling, "CONTINUE")
                              }
                            }
                            dynamic "json_body" {
                              for_each = [for v in [try(byte_match_statement.value.field_to_match.json_body, null)] : v if v != null]
                              content {
                                match_scope               = json_body.value.match_scope
                                invalid_fallback_behavior = try(json_body.value.invalid_fallback_behavior, "EVALUATE_AS_STRING")
                                oversize_handling         = try(json_body.value.oversize_handling, "CONTINUE")
                                match_pattern {
                                  dynamic "all" {
                                    for_each = [for v in [try(json_body.value.match_pattern.all, null)] : v if v != null]
                                    content {}
                                  }
                                  included_paths = try(json_body.value.match_pattern.included_paths, null)
                                }
                              }
                            }
                            dynamic "cookies" {
                              for_each = [for v in [try(byte_match_statement.value.field_to_match.cookies, null)] : v if v != null]
                              content {
                                match_scope       = cookies.value.match_scope
                                oversize_handling = try(cookies.value.oversize_handling, "CONTINUE")
                                match_pattern {
                                  dynamic "all" {
                                    for_each = [for v in [try(cookies.value.match_pattern.all, null)] : v if v != null]
                                    content {}
                                  }
                                  included_cookies = try(cookies.value.match_pattern.included_cookies, null)
                                  excluded_cookies = try(cookies.value.match_pattern.excluded_cookies, null)
                                }
                              }
                            }
                            dynamic "headers" {
                              for_each = [for v in [try(byte_match_statement.value.field_to_match.headers, null)] : v if v != null]
                              content {
                                match_scope       = headers.value.match_scope
                                oversize_handling = try(headers.value.oversize_handling, "CONTINUE")
                                match_pattern {
                                  dynamic "all" {
                                    for_each = [for v in [try(headers.value.match_pattern.all, null)] : v if v != null]
                                    content {}
                                  }
                                  included_headers = try(headers.value.match_pattern.included_headers, null)
                                  excluded_headers = try(headers.value.match_pattern.excluded_headers, null)
                                }
                              }
                            }
                            dynamic "ja3_fingerprint" {
                              for_each = [for v in [try(byte_match_statement.value.field_to_match.ja3_fingerprint, null)] : v if v != null]
                              content {
                                fallback_behavior = ja3_fingerprint.value.fallback_behavior
                              }
                            }
                            dynamic "header_order" {
                              for_each = [for v in [try(byte_match_statement.value.field_to_match.header_order, null)] : v if v != null]
                              content {
                                oversize_handling = try(header_order.value.oversize_handling, "CONTINUE")
                              }
                            }
                          }
                          dynamic "text_transformation" {
                            for_each = try(byte_match_statement.value.text_transformation, [])
                            content {
                              priority = text_transformation.value.priority
                              type     = text_transformation.value.type
                            }
                          }
                        }
                      }
                      dynamic "geo_match_statement" {
                        for_each = [for v in [try(not_statement.value.statement.geo_match_statement, null)] : v if v != null]
                        content {
                          country_codes = geo_match_statement.value.country_codes
                          dynamic "forwarded_ip_config" {
                            for_each = [for v in [try(geo_match_statement.value.forwarded_ip_config, null)] : v if v != null]
                            content {
                              header_name       = forwarded_ip_config.value.header_name
                              fallback_behavior = forwarded_ip_config.value.fallback_behavior
                            }
                          }
                        }
                      }
                      dynamic "ip_set_reference_statement" {
                        for_each = [for v in [try(not_statement.value.statement.ip_set_reference_statement, null)] : v if v != null]
                        content {
                          arn = ip_set_reference_statement.value.arn
                          dynamic "ip_set_forwarded_ip_config" {
                            for_each = [for v in [try(ip_set_reference_statement.value.ip_set_forwarded_ip_config, null)] : v if v != null]
                            content {
                              header_name       = ip_set_forwarded_ip_config.value.header_name
                              fallback_behavior = ip_set_forwarded_ip_config.value.fallback_behavior
                              position          = ip_set_forwarded_ip_config.value.position
                            }
                          }
                        }
                      }
                      dynamic "label_match_statement" {
                        for_each = [for v in [try(not_statement.value.statement.label_match_statement, null)] : v if v != null]
                        content {
                          scope = label_match_statement.value.scope
                          key   = label_match_statement.value.key
                        }
                      }
                    }
                  }
                }
              }
            }
          }
        }
        dynamic "and_statement" {
          for_each = [for v in [try(rule.value.statement.and_statement, null)] : v if v != null]
          content {
            dynamic "statement" {
              for_each = and_statement.value.statements
              content {
                dynamic "byte_match_statement" {
                  for_each = [for v in [try(statement.value.byte_match_statement, null)] : v if v != null]
                  content {
                    search_string         = byte_match_statement.value.search_string
                    positional_constraint = byte_match_statement.value.positional_constraint
                    field_to_match {
                      dynamic "uri_path" {
                        for_each = [for v in [try(byte_match_statement.value.field_to_match.uri_path, null)] : v if v != null]
                        content {}
                      }
                      dynamic "query_string" {
                        for_each = [for v in [try(byte_match_statement.value.field_to_match.query_string, null)] : v if v != null]
                        content {}
                      }
                      dynamic "method" {
                        for_each = [for v in [try(byte_match_statement.value.field_to_match.method, null)] : v if v != null]
                        content {}
                      }
                      dynamic "all_query_arguments" {
                        for_each = [for v in [try(byte_match_statement.value.field_to_match.all_query_arguments, null)] : v if v != null]
                        content {}
                      }
                      dynamic "single_header" {
                        for_each = [for v in [try(byte_match_statement.value.field_to_match.single_header, null)] : v if v != null]
                        content {
                          name = single_header.value.name
                        }
                      }
                      dynamic "single_query_argument" {
                        for_each = [for v in [try(byte_match_statement.value.field_to_match.single_query_argument, null)] : v if v != null]
                        content {
                          name = single_query_argument.value.name
                        }
                      }
                      dynamic "body" {
                        for_each = [for v in [try(byte_match_statement.value.field_to_match.body, null)] : v if v != null]
                        content {
                          oversize_handling = try(body.value.oversize_handling, "CONTINUE")
                        }
                      }
                      dynamic "json_body" {
                        for_each = [for v in [try(byte_match_statement.value.field_to_match.json_body, null)] : v if v != null]
                        content {
                          match_scope               = json_body.value.match_scope
                          invalid_fallback_behavior = try(json_body.value.invalid_fallback_behavior, "EVALUATE_AS_STRING")
                          oversize_handling         = try(json_body.value.oversize_handling, "CONTINUE")
                          match_pattern {
                            dynamic "all" {
                              for_each = [for v in [try(json_body.value.match_pattern.all, null)] : v if v != null]
                              content {}
                            }
                            included_paths = try(json_body.value.match_pattern.included_paths, null)
                          }
                        }
                      }
                      dynamic "cookies" {
                        for_each = [for v in [try(byte_match_statement.value.field_to_match.cookies, null)] : v if v != null]
                        content {
                          match_scope       = cookies.value.match_scope
                          oversize_handling = try(cookies.value.oversize_handling, "CONTINUE")
                          match_pattern {
                            dynamic "all" {
                              for_each = [for v in [try(cookies.value.match_pattern.all, null)] : v if v != null]
                              content {}
                            }
                            included_cookies = try(cookies.value.match_pattern.included_cookies, null)
                            excluded_cookies = try(cookies.value.match_pattern.excluded_cookies, null)
                          }
                        }
                      }
                      dynamic "headers" {
                        for_each = [for v in [try(byte_match_statement.value.field_to_match.headers, null)] : v if v != null]
                        content {
                          match_scope       = headers.value.match_scope
                          oversize_handling = try(headers.value.oversize_handling, "CONTINUE")
                          match_pattern {
                            dynamic "all" {
                              for_each = [for v in [try(headers.value.match_pattern.all, null)] : v if v != null]
                              content {}
                            }
                            included_headers = try(headers.value.match_pattern.included_headers, null)
                            excluded_headers = try(headers.value.match_pattern.excluded_headers, null)
                          }
                        }
                      }
                      dynamic "ja3_fingerprint" {
                        for_each = [for v in [try(byte_match_statement.value.field_to_match.ja3_fingerprint, null)] : v if v != null]
                        content {
                          fallback_behavior = ja3_fingerprint.value.fallback_behavior
                        }
                      }
                      dynamic "header_order" {
                        for_each = [for v in [try(byte_match_statement.value.field_to_match.header_order, null)] : v if v != null]
                        content {
                          oversize_handling = try(header_order.value.oversize_handling, "CONTINUE")
                        }
                      }
                    }
                    dynamic "text_transformation" {
                      for_each = try(byte_match_statement.value.text_transformation, [])
                      content {
                        priority = text_transformation.value.priority
                        type     = text_transformation.value.type
                      }
                    }
                  }
                }
                dynamic "geo_match_statement" {
                  for_each = [for v in [try(statement.value.geo_match_statement, null)] : v if v != null]
                  content {
                    country_codes = geo_match_statement.value.country_codes
                    dynamic "forwarded_ip_config" {
                      for_each = [for v in [try(geo_match_statement.value.forwarded_ip_config, null)] : v if v != null]
                      content {
                        header_name       = forwarded_ip_config.value.header_name
                        fallback_behavior = forwarded_ip_config.value.fallback_behavior
                      }
                    }
                  }
                }
                dynamic "ip_set_reference_statement" {
                  for_each = [for v in [try(statement.value.ip_set_reference_statement, null)] : v if v != null]
                  content {
                    arn = ip_set_reference_statement.value.arn
                    dynamic "ip_set_forwarded_ip_config" {
                      for_each = [for v in [try(ip_set_reference_statement.value.ip_set_forwarded_ip_config, null)] : v if v != null]
                      content {
                        header_name       = ip_set_forwarded_ip_config.value.header_name
                        fallback_behavior = ip_set_forwarded_ip_config.value.fallback_behavior
                        position          = ip_set_forwarded_ip_config.value.position
                      }
                    }
                  }
                }
                dynamic "label_match_statement" {
                  for_each = [for v in [try(statement.value.label_match_statement, null)] : v if v != null]
                  content {
                    scope = label_match_statement.value.scope
                    key   = label_match_statement.value.key
                  }
                }
                dynamic "regex_match_statement" {
                  for_each = [for v in [try(statement.value.regex_match_statement, null)] : v if v != null]
                  content {
                    regex_string = regex_match_statement.value.regex_string
                    field_to_match {
                      dynamic "uri_path" {
                        for_each = [for v in [try(regex_match_statement.value.field_to_match.uri_path, null)] : v if v != null]
                        content {}
                      }
                      dynamic "query_string" {
                        for_each = [for v in [try(regex_match_statement.value.field_to_match.query_string, null)] : v if v != null]
                        content {}
                      }
                      dynamic "method" {
                        for_each = [for v in [try(regex_match_statement.value.field_to_match.method, null)] : v if v != null]
                        content {}
                      }
                      dynamic "all_query_arguments" {
                        for_each = [for v in [try(regex_match_statement.value.field_to_match.all_query_arguments, null)] : v if v != null]
                        content {}
                      }
                      dynamic "single_header" {
                        for_each = [for v in [try(regex_match_statement.value.field_to_match.single_header, null)] : v if v != null]
                        content {
                          name = single_header.value.name
                        }
                      }
                      dynamic "single_query_argument" {
                        for_each = [for v in [try(regex_match_statement.value.field_to_match.single_query_argument, null)] : v if v != null]
                        content {
                          name = single_query_argument.value.name
                        }
                      }
                      dynamic "body" {
                        for_each = [for v in [try(regex_match_statement.value.field_to_match.body, null)] : v if v != null]
                        content {
                          oversize_handling = try(body.value.oversize_handling, "CONTINUE")
                        }
                      }
                      dynamic "json_body" {
                        for_each = [for v in [try(regex_match_statement.value.field_to_match.json_body, null)] : v if v != null]
                        content {
                          match_scope               = json_body.value.match_scope
                          invalid_fallback_behavior = try(json_body.value.invalid_fallback_behavior, "EVALUATE_AS_STRING")
                          oversize_handling         = try(json_body.value.oversize_handling, "CONTINUE")
                          match_pattern {
                            dynamic "all" {
                              for_each = [for v in [try(json_body.value.match_pattern.all, null)] : v if v != null]
                              content {}
                            }
                            included_paths = try(json_body.value.match_pattern.included_paths, null)
                          }
                        }
                      }
                      dynamic "cookies" {
                        for_each = [for v in [try(regex_match_statement.value.field_to_match.cookies, null)] : v if v != null]
                        content {
                          match_scope       = cookies.value.match_scope
                          oversize_handling = try(cookies.value.oversize_handling, "CONTINUE")
                          match_pattern {
                            dynamic "all" {
                              for_each = [for v in [try(cookies.value.match_pattern.all, null)] : v if v != null]
                              content {}
                            }
                            included_cookies = try(cookies.value.match_pattern.included_cookies, null)
                            excluded_cookies = try(cookies.value.match_pattern.excluded_cookies, null)
                          }
                        }
                      }
                      dynamic "headers" {
                        for_each = [for v in [try(regex_match_statement.value.field_to_match.headers, null)] : v if v != null]
                        content {
                          match_scope       = headers.value.match_scope
                          oversize_handling = try(headers.value.oversize_handling, "CONTINUE")
                          match_pattern {
                            dynamic "all" {
                              for_each = [for v in [try(headers.value.match_pattern.all, null)] : v if v != null]
                              content {}
                            }
                            included_headers = try(headers.value.match_pattern.included_headers, null)
                            excluded_headers = try(headers.value.match_pattern.excluded_headers, null)
                          }
                        }
                      }
                      dynamic "ja3_fingerprint" {
                        for_each = [for v in [try(regex_match_statement.value.field_to_match.ja3_fingerprint, null)] : v if v != null]
                        content {
                          fallback_behavior = ja3_fingerprint.value.fallback_behavior
                        }
                      }
                      dynamic "header_order" {
                        for_each = [for v in [try(regex_match_statement.value.field_to_match.header_order, null)] : v if v != null]
                        content {
                          oversize_handling = try(header_order.value.oversize_handling, "CONTINUE")
                        }
                      }
                    }
                    dynamic "text_transformation" {
                      for_each = try(regex_match_statement.value.text_transformation, [])
                      content {
                        priority = text_transformation.value.priority
                        type     = text_transformation.value.type
                      }
                    }
                  }
                }
                dynamic "regex_pattern_set_reference_statement" {
                  for_each = [for v in [try(statement.value.regex_pattern_set_reference_statement, null)] : v if v != null]
                  content {
                    arn = regex_pattern_set_reference_statement.value.arn
                    field_to_match {
                      dynamic "uri_path" {
                        for_each = [for v in [try(regex_pattern_set_reference_statement.value.field_to_match.uri_path, null)] : v if v != null]
                        content {}
                      }
                      dynamic "query_string" {
                        for_each = [for v in [try(regex_pattern_set_reference_statement.value.field_to_match.query_string, null)] : v if v != null]
                        content {}
                      }
                      dynamic "method" {
                        for_each = [for v in [try(regex_pattern_set_reference_statement.value.field_to_match.method, null)] : v if v != null]
                        content {}
                      }
                      dynamic "all_query_arguments" {
                        for_each = [for v in [try(regex_pattern_set_reference_statement.value.field_to_match.all_query_arguments, null)] : v if v != null]
                        content {}
                      }
                      dynamic "single_header" {
                        for_each = [for v in [try(regex_pattern_set_reference_statement.value.field_to_match.single_header, null)] : v if v != null]
                        content {
                          name = single_header.value.name
                        }
                      }
                      dynamic "single_query_argument" {
                        for_each = [for v in [try(regex_pattern_set_reference_statement.value.field_to_match.single_query_argument, null)] : v if v != null]
                        content {
                          name = single_query_argument.value.name
                        }
                      }
                      dynamic "body" {
                        for_each = [for v in [try(regex_pattern_set_reference_statement.value.field_to_match.body, null)] : v if v != null]
                        content {
                          oversize_handling = try(body.value.oversize_handling, "CONTINUE")
                        }
                      }
                      dynamic "json_body" {
                        for_each = [for v in [try(regex_pattern_set_reference_statement.value.field_to_match.json_body, null)] : v if v != null]
                        content {
                          match_scope               = json_body.value.match_scope
                          invalid_fallback_behavior = try(json_body.value.invalid_fallback_behavior, "EVALUATE_AS_STRING")
                          oversize_handling         = try(json_body.value.oversize_handling, "CONTINUE")
                          match_pattern {
                            dynamic "all" {
                              for_each = [for v in [try(json_body.value.match_pattern.all, null)] : v if v != null]
                              content {}
                            }
                            included_paths = try(json_body.value.match_pattern.included_paths, null)
                          }
                        }
                      }
                      dynamic "cookies" {
                        for_each = [for v in [try(regex_pattern_set_reference_statement.value.field_to_match.cookies, null)] : v if v != null]
                        content {
                          match_scope       = cookies.value.match_scope
                          oversize_handling = try(cookies.value.oversize_handling, "CONTINUE")
                          match_pattern {
                            dynamic "all" {
                              for_each = [for v in [try(cookies.value.match_pattern.all, null)] : v if v != null]
                              content {}
                            }
                            included_cookies = try(cookies.value.match_pattern.included_cookies, null)
                            excluded_cookies = try(cookies.value.match_pattern.excluded_cookies, null)
                          }
                        }
                      }
                      dynamic "headers" {
                        for_each = [for v in [try(regex_pattern_set_reference_statement.value.field_to_match.headers, null)] : v if v != null]
                        content {
                          match_scope       = headers.value.match_scope
                          oversize_handling = try(headers.value.oversize_handling, "CONTINUE")
                          match_pattern {
                            dynamic "all" {
                              for_each = [for v in [try(headers.value.match_pattern.all, null)] : v if v != null]
                              content {}
                            }
                            included_headers = try(headers.value.match_pattern.included_headers, null)
                            excluded_headers = try(headers.value.match_pattern.excluded_headers, null)
                          }
                        }
                      }
                      dynamic "ja3_fingerprint" {
                        for_each = [for v in [try(regex_pattern_set_reference_statement.value.field_to_match.ja3_fingerprint, null)] : v if v != null]
                        content {
                          fallback_behavior = ja3_fingerprint.value.fallback_behavior
                        }
                      }
                      dynamic "header_order" {
                        for_each = [for v in [try(regex_pattern_set_reference_statement.value.field_to_match.header_order, null)] : v if v != null]
                        content {
                          oversize_handling = try(header_order.value.oversize_handling, "CONTINUE")
                        }
                      }
                    }
                    dynamic "text_transformation" {
                      for_each = try(regex_pattern_set_reference_statement.value.text_transformation, [])
                      content {
                        priority = text_transformation.value.priority
                        type     = text_transformation.value.type
                      }
                    }
                  }
                }
                dynamic "size_constraint_statement" {
                  for_each = [for v in [try(statement.value.size_constraint_statement, null)] : v if v != null]
                  content {
                    comparison_operator = size_constraint_statement.value.comparison_operator
                    size                = size_constraint_statement.value.size
                    field_to_match {
                      dynamic "uri_path" {
                        for_each = [for v in [try(size_constraint_statement.value.field_to_match.uri_path, null)] : v if v != null]
                        content {}
                      }
                      dynamic "query_string" {
                        for_each = [for v in [try(size_constraint_statement.value.field_to_match.query_string, null)] : v if v != null]
                        content {}
                      }
                      dynamic "method" {
                        for_each = [for v in [try(size_constraint_statement.value.field_to_match.method, null)] : v if v != null]
                        content {}
                      }
                      dynamic "all_query_arguments" {
                        for_each = [for v in [try(size_constraint_statement.value.field_to_match.all_query_arguments, null)] : v if v != null]
                        content {}
                      }
                      dynamic "single_header" {
                        for_each = [for v in [try(size_constraint_statement.value.field_to_match.single_header, null)] : v if v != null]
                        content {
                          name = single_header.value.name
                        }
                      }
                      dynamic "single_query_argument" {
                        for_each = [for v in [try(size_constraint_statement.value.field_to_match.single_query_argument, null)] : v if v != null]
                        content {
                          name = single_query_argument.value.name
                        }
                      }
                      dynamic "body" {
                        for_each = [for v in [try(size_constraint_statement.value.field_to_match.body, null)] : v if v != null]
                        content {
                          oversize_handling = try(body.value.oversize_handling, "CONTINUE")
                        }
                      }
                      dynamic "json_body" {
                        for_each = [for v in [try(size_constraint_statement.value.field_to_match.json_body, null)] : v if v != null]
                        content {
                          match_scope               = json_body.value.match_scope
                          invalid_fallback_behavior = try(json_body.value.invalid_fallback_behavior, "EVALUATE_AS_STRING")
                          oversize_handling         = try(json_body.value.oversize_handling, "CONTINUE")
                          match_pattern {
                            dynamic "all" {
                              for_each = [for v in [try(json_body.value.match_pattern.all, null)] : v if v != null]
                              content {}
                            }
                            included_paths = try(json_body.value.match_pattern.included_paths, null)
                          }
                        }
                      }
                      dynamic "cookies" {
                        for_each = [for v in [try(size_constraint_statement.value.field_to_match.cookies, null)] : v if v != null]
                        content {
                          match_scope       = cookies.value.match_scope
                          oversize_handling = try(cookies.value.oversize_handling, "CONTINUE")
                          match_pattern {
                            dynamic "all" {
                              for_each = [for v in [try(cookies.value.match_pattern.all, null)] : v if v != null]
                              content {}
                            }
                            included_cookies = try(cookies.value.match_pattern.included_cookies, null)
                            excluded_cookies = try(cookies.value.match_pattern.excluded_cookies, null)
                          }
                        }
                      }
                      dynamic "headers" {
                        for_each = [for v in [try(size_constraint_statement.value.field_to_match.headers, null)] : v if v != null]
                        content {
                          match_scope       = headers.value.match_scope
                          oversize_handling = try(headers.value.oversize_handling, "CONTINUE")
                          match_pattern {
                            dynamic "all" {
                              for_each = [for v in [try(headers.value.match_pattern.all, null)] : v if v != null]
                              content {}
                            }
                            included_headers = try(headers.value.match_pattern.included_headers, null)
                            excluded_headers = try(headers.value.match_pattern.excluded_headers, null)
                          }
                        }
                      }
                      dynamic "ja3_fingerprint" {
                        for_each = [for v in [try(size_constraint_statement.value.field_to_match.ja3_fingerprint, null)] : v if v != null]
                        content {
                          fallback_behavior = ja3_fingerprint.value.fallback_behavior
                        }
                      }
                      dynamic "header_order" {
                        for_each = [for v in [try(size_constraint_statement.value.field_to_match.header_order, null)] : v if v != null]
                        content {
                          oversize_handling = try(header_order.value.oversize_handling, "CONTINUE")
                        }
                      }
                    }
                    dynamic "text_transformation" {
                      for_each = try(size_constraint_statement.value.text_transformation, [])
                      content {
                        priority = text_transformation.value.priority
                        type     = text_transformation.value.type
                      }
                    }
                  }
                }
                dynamic "sqli_match_statement" {
                  for_each = [for v in [try(statement.value.sqli_match_statement, null)] : v if v != null]
                  content {
                    field_to_match {
                      dynamic "uri_path" {
                        for_each = [for v in [try(sqli_match_statement.value.field_to_match.uri_path, null)] : v if v != null]
                        content {}
                      }
                      dynamic "query_string" {
                        for_each = [for v in [try(sqli_match_statement.value.field_to_match.query_string, null)] : v if v != null]
                        content {}
                      }
                      dynamic "method" {
                        for_each = [for v in [try(sqli_match_statement.value.field_to_match.method, null)] : v if v != null]
                        content {}
                      }
                      dynamic "all_query_arguments" {
                        for_each = [for v in [try(sqli_match_statement.value.field_to_match.all_query_arguments, null)] : v if v != null]
                        content {}
                      }
                      dynamic "single_header" {
                        for_each = [for v in [try(sqli_match_statement.value.field_to_match.single_header, null)] : v if v != null]
                        content {
                          name = single_header.value.name
                        }
                      }
                      dynamic "single_query_argument" {
                        for_each = [for v in [try(sqli_match_statement.value.field_to_match.single_query_argument, null)] : v if v != null]
                        content {
                          name = single_query_argument.value.name
                        }
                      }
                      dynamic "body" {
                        for_each = [for v in [try(sqli_match_statement.value.field_to_match.body, null)] : v if v != null]
                        content {
                          oversize_handling = try(body.value.oversize_handling, "CONTINUE")
                        }
                      }
                      dynamic "json_body" {
                        for_each = [for v in [try(sqli_match_statement.value.field_to_match.json_body, null)] : v if v != null]
                        content {
                          match_scope               = json_body.value.match_scope
                          invalid_fallback_behavior = try(json_body.value.invalid_fallback_behavior, "EVALUATE_AS_STRING")
                          oversize_handling         = try(json_body.value.oversize_handling, "CONTINUE")
                          match_pattern {
                            dynamic "all" {
                              for_each = [for v in [try(json_body.value.match_pattern.all, null)] : v if v != null]
                              content {}
                            }
                            included_paths = try(json_body.value.match_pattern.included_paths, null)
                          }
                        }
                      }
                      dynamic "cookies" {
                        for_each = [for v in [try(sqli_match_statement.value.field_to_match.cookies, null)] : v if v != null]
                        content {
                          match_scope       = cookies.value.match_scope
                          oversize_handling = try(cookies.value.oversize_handling, "CONTINUE")
                          match_pattern {
                            dynamic "all" {
                              for_each = [for v in [try(cookies.value.match_pattern.all, null)] : v if v != null]
                              content {}
                            }
                            included_cookies = try(cookies.value.match_pattern.included_cookies, null)
                            excluded_cookies = try(cookies.value.match_pattern.excluded_cookies, null)
                          }
                        }
                      }
                      dynamic "headers" {
                        for_each = [for v in [try(sqli_match_statement.value.field_to_match.headers, null)] : v if v != null]
                        content {
                          match_scope       = headers.value.match_scope
                          oversize_handling = try(headers.value.oversize_handling, "CONTINUE")
                          match_pattern {
                            dynamic "all" {
                              for_each = [for v in [try(headers.value.match_pattern.all, null)] : v if v != null]
                              content {}
                            }
                            included_headers = try(headers.value.match_pattern.included_headers, null)
                            excluded_headers = try(headers.value.match_pattern.excluded_headers, null)
                          }
                        }
                      }
                      dynamic "ja3_fingerprint" {
                        for_each = [for v in [try(sqli_match_statement.value.field_to_match.ja3_fingerprint, null)] : v if v != null]
                        content {
                          fallback_behavior = ja3_fingerprint.value.fallback_behavior
                        }
                      }
                      dynamic "header_order" {
                        for_each = [for v in [try(sqli_match_statement.value.field_to_match.header_order, null)] : v if v != null]
                        content {
                          oversize_handling = try(header_order.value.oversize_handling, "CONTINUE")
                        }
                      }
                    }
                    dynamic "text_transformation" {
                      for_each = try(sqli_match_statement.value.text_transformation, [])
                      content {
                        priority = text_transformation.value.priority
                        type     = text_transformation.value.type
                      }
                    }
                  }
                }
                dynamic "xss_match_statement" {
                  for_each = [for v in [try(statement.value.xss_match_statement, null)] : v if v != null]
                  content {
                    field_to_match {
                      dynamic "uri_path" {
                        for_each = [for v in [try(xss_match_statement.value.field_to_match.uri_path, null)] : v if v != null]
                        content {}
                      }
                      dynamic "query_string" {
                        for_each = [for v in [try(xss_match_statement.value.field_to_match.query_string, null)] : v if v != null]
                        content {}
                      }
                      dynamic "method" {
                        for_each = [for v in [try(xss_match_statement.value.field_to_match.method, null)] : v if v != null]
                        content {}
                      }
                      dynamic "all_query_arguments" {
                        for_each = [for v in [try(xss_match_statement.value.field_to_match.all_query_arguments, null)] : v if v != null]
                        content {}
                      }
                      dynamic "single_header" {
                        for_each = [for v in [try(xss_match_statement.value.field_to_match.single_header, null)] : v if v != null]
                        content {
                          name = single_header.value.name
                        }
                      }
                      dynamic "single_query_argument" {
                        for_each = [for v in [try(xss_match_statement.value.field_to_match.single_query_argument, null)] : v if v != null]
                        content {
                          name = single_query_argument.value.name
                        }
                      }
                      dynamic "body" {
                        for_each = [for v in [try(xss_match_statement.value.field_to_match.body, null)] : v if v != null]
                        content {
                          oversize_handling = try(body.value.oversize_handling, "CONTINUE")
                        }
                      }
                      dynamic "json_body" {
                        for_each = [for v in [try(xss_match_statement.value.field_to_match.json_body, null)] : v if v != null]
                        content {
                          match_scope               = json_body.value.match_scope
                          invalid_fallback_behavior = try(json_body.value.invalid_fallback_behavior, "EVALUATE_AS_STRING")
                          oversize_handling         = try(json_body.value.oversize_handling, "CONTINUE")
                          match_pattern {
                            dynamic "all" {
                              for_each = [for v in [try(json_body.value.match_pattern.all, null)] : v if v != null]
                              content {}
                            }
                            included_paths = try(json_body.value.match_pattern.included_paths, null)
                          }
                        }
                      }
                      dynamic "cookies" {
                        for_each = [for v in [try(xss_match_statement.value.field_to_match.cookies, null)] : v if v != null]
                        content {
                          match_scope       = cookies.value.match_scope
                          oversize_handling = try(cookies.value.oversize_handling, "CONTINUE")
                          match_pattern {
                            dynamic "all" {
                              for_each = [for v in [try(cookies.value.match_pattern.all, null)] : v if v != null]
                              content {}
                            }
                            included_cookies = try(cookies.value.match_pattern.included_cookies, null)
                            excluded_cookies = try(cookies.value.match_pattern.excluded_cookies, null)
                          }
                        }
                      }
                      dynamic "headers" {
                        for_each = [for v in [try(xss_match_statement.value.field_to_match.headers, null)] : v if v != null]
                        content {
                          match_scope       = headers.value.match_scope
                          oversize_handling = try(headers.value.oversize_handling, "CONTINUE")
                          match_pattern {
                            dynamic "all" {
                              for_each = [for v in [try(headers.value.match_pattern.all, null)] : v if v != null]
                              content {}
                            }
                            included_headers = try(headers.value.match_pattern.included_headers, null)
                            excluded_headers = try(headers.value.match_pattern.excluded_headers, null)
                          }
                        }
                      }
                      dynamic "ja3_fingerprint" {
                        for_each = [for v in [try(xss_match_statement.value.field_to_match.ja3_fingerprint, null)] : v if v != null]
                        content {
                          fallback_behavior = ja3_fingerprint.value.fallback_behavior
                        }
                      }
                      dynamic "header_order" {
                        for_each = [for v in [try(xss_match_statement.value.field_to_match.header_order, null)] : v if v != null]
                        content {
                          oversize_handling = try(header_order.value.oversize_handling, "CONTINUE")
                        }
                      }
                    }
                    dynamic "text_transformation" {
                      for_each = try(xss_match_statement.value.text_transformation, [])
                      content {
                        priority = text_transformation.value.priority
                        type     = text_transformation.value.type
                      }
                    }
                  }
                }
                dynamic "and_statement" {
                  for_each = [for v in [try(statement.value.and_statement, null)] : v if v != null]
                  content {
                    dynamic "statement" {
                      for_each = and_statement.value.statements
                      content {
                        dynamic "byte_match_statement" {
                          for_each = [for v in [try(statement.value.byte_match_statement, null)] : v if v != null]
                          content {
                            search_string         = byte_match_statement.value.search_string
                            positional_constraint = byte_match_statement.value.positional_constraint
                            field_to_match {
                              dynamic "uri_path" {
                                for_each = [for v in [try(byte_match_statement.value.field_to_match.uri_path, null)] : v if v != null]
                                content {}
                              }
                              dynamic "query_string" {
                                for_each = [for v in [try(byte_match_statement.value.field_to_match.query_string, null)] : v if v != null]
                                content {}
                              }
                              dynamic "method" {
                                for_each = [for v in [try(byte_match_statement.value.field_to_match.method, null)] : v if v != null]
                                content {}
                              }
                              dynamic "all_query_arguments" {
                                for_each = [for v in [try(byte_match_statement.value.field_to_match.all_query_arguments, null)] : v if v != null]
                                content {}
                              }
                              dynamic "single_header" {
                                for_each = [for v in [try(byte_match_statement.value.field_to_match.single_header, null)] : v if v != null]
                                content {
                                  name = single_header.value.name
                                }
                              }
                              dynamic "single_query_argument" {
                                for_each = [for v in [try(byte_match_statement.value.field_to_match.single_query_argument, null)] : v if v != null]
                                content {
                                  name = single_query_argument.value.name
                                }
                              }
                              dynamic "body" {
                                for_each = [for v in [try(byte_match_statement.value.field_to_match.body, null)] : v if v != null]
                                content {
                                  oversize_handling = try(body.value.oversize_handling, "CONTINUE")
                                }
                              }
                              dynamic "json_body" {
                                for_each = [for v in [try(byte_match_statement.value.field_to_match.json_body, null)] : v if v != null]
                                content {
                                  match_scope               = json_body.value.match_scope
                                  invalid_fallback_behavior = try(json_body.value.invalid_fallback_behavior, "EVALUATE_AS_STRING")
                                  oversize_handling         = try(json_body.value.oversize_handling, "CONTINUE")
                                  match_pattern {
                                    dynamic "all" {
                                      for_each = [for v in [try(json_body.value.match_pattern.all, null)] : v if v != null]
                                      content {}
                                    }
                                    included_paths = try(json_body.value.match_pattern.included_paths, null)
                                  }
                                }
                              }
                              dynamic "cookies" {
                                for_each = [for v in [try(byte_match_statement.value.field_to_match.cookies, null)] : v if v != null]
                                content {
                                  match_scope       = cookies.value.match_scope
                                  oversize_handling = try(cookies.value.oversize_handling, "CONTINUE")
                                  match_pattern {
                                    dynamic "all" {
                                      for_each = [for v in [try(cookies.value.match_pattern.all, null)] : v if v != null]
                                      content {}
                                    }
                                    included_cookies = try(cookies.value.match_pattern.included_cookies, null)
                                    excluded_cookies = try(cookies.value.match_pattern.excluded_cookies, null)
                                  }
                                }
                              }
                              dynamic "headers" {
                                for_each = [for v in [try(byte_match_statement.value.field_to_match.headers, null)] : v if v != null]
                                content {
                                  match_scope       = headers.value.match_scope
                                  oversize_handling = try(headers.value.oversize_handling, "CONTINUE")
                                  match_pattern {
                                    dynamic "all" {
                                      for_each = [for v in [try(headers.value.match_pattern.all, null)] : v if v != null]
                                      content {}
                                    }
                                    included_headers = try(headers.value.match_pattern.included_headers, null)
                                    excluded_headers = try(headers.value.match_pattern.excluded_headers, null)
                                  }
                                }
                              }
                              dynamic "ja3_fingerprint" {
                                for_each = [for v in [try(byte_match_statement.value.field_to_match.ja3_fingerprint, null)] : v if v != null]
                                content {
                                  fallback_behavior = ja3_fingerprint.value.fallback_behavior
                                }
                              }
                              dynamic "header_order" {
                                for_each = [for v in [try(byte_match_statement.value.field_to_match.header_order, null)] : v if v != null]
                                content {
                                  oversize_handling = try(header_order.value.oversize_handling, "CONTINUE")
                                }
                              }
                            }
                            dynamic "text_transformation" {
                              for_each = try(byte_match_statement.value.text_transformation, [])
                              content {
                                priority = text_transformation.value.priority
                                type     = text_transformation.value.type
                              }
                            }
                          }
                        }
                        dynamic "geo_match_statement" {
                          for_each = [for v in [try(statement.value.geo_match_statement, null)] : v if v != null]
                          content {
                            country_codes = geo_match_statement.value.country_codes
                            dynamic "forwarded_ip_config" {
                              for_each = [for v in [try(geo_match_statement.value.forwarded_ip_config, null)] : v if v != null]
                              content {
                                header_name       = forwarded_ip_config.value.header_name
                                fallback_behavior = forwarded_ip_config.value.fallback_behavior
                              }
                            }
                          }
                        }
                        dynamic "ip_set_reference_statement" {
                          for_each = [for v in [try(statement.value.ip_set_reference_statement, null)] : v if v != null]
                          content {
                            arn = ip_set_reference_statement.value.arn
                            dynamic "ip_set_forwarded_ip_config" {
                              for_each = [for v in [try(ip_set_reference_statement.value.ip_set_forwarded_ip_config, null)] : v if v != null]
                              content {
                                header_name       = ip_set_forwarded_ip_config.value.header_name
                                fallback_behavior = ip_set_forwarded_ip_config.value.fallback_behavior
                                position          = ip_set_forwarded_ip_config.value.position
                              }
                            }
                          }
                        }
                        dynamic "label_match_statement" {
                          for_each = [for v in [try(statement.value.label_match_statement, null)] : v if v != null]
                          content {
                            scope = label_match_statement.value.scope
                            key   = label_match_statement.value.key
                          }
                        }
                      }
                    }
                  }
                }
                dynamic "or_statement" {
                  for_each = [for v in [try(statement.value.or_statement, null)] : v if v != null]
                  content {
                    dynamic "statement" {
                      for_each = or_statement.value.statements
                      content {
                        dynamic "byte_match_statement" {
                          for_each = [for v in [try(statement.value.byte_match_statement, null)] : v if v != null]
                          content {
                            search_string         = byte_match_statement.value.search_string
                            positional_constraint = byte_match_statement.value.positional_constraint
                            field_to_match {
                              dynamic "uri_path" {
                                for_each = [for v in [try(byte_match_statement.value.field_to_match.uri_path, null)] : v if v != null]
                                content {}
                              }
                              dynamic "query_string" {
                                for_each = [for v in [try(byte_match_statement.value.field_to_match.query_string, null)] : v if v != null]
                                content {}
                              }
                              dynamic "method" {
                                for_each = [for v in [try(byte_match_statement.value.field_to_match.method, null)] : v if v != null]
                                content {}
                              }
                              dynamic "all_query_arguments" {
                                for_each = [for v in [try(byte_match_statement.value.field_to_match.all_query_arguments, null)] : v if v != null]
                                content {}
                              }
                              dynamic "single_header" {
                                for_each = [for v in [try(byte_match_statement.value.field_to_match.single_header, null)] : v if v != null]
                                content {
                                  name = single_header.value.name
                                }
                              }
                              dynamic "single_query_argument" {
                                for_each = [for v in [try(byte_match_statement.value.field_to_match.single_query_argument, null)] : v if v != null]
                                content {
                                  name = single_query_argument.value.name
                                }
                              }
                              dynamic "body" {
                                for_each = [for v in [try(byte_match_statement.value.field_to_match.body, null)] : v if v != null]
                                content {
                                  oversize_handling = try(body.value.oversize_handling, "CONTINUE")
                                }
                              }
                              dynamic "json_body" {
                                for_each = [for v in [try(byte_match_statement.value.field_to_match.json_body, null)] : v if v != null]
                                content {
                                  match_scope               = json_body.value.match_scope
                                  invalid_fallback_behavior = try(json_body.value.invalid_fallback_behavior, "EVALUATE_AS_STRING")
                                  oversize_handling         = try(json_body.value.oversize_handling, "CONTINUE")
                                  match_pattern {
                                    dynamic "all" {
                                      for_each = [for v in [try(json_body.value.match_pattern.all, null)] : v if v != null]
                                      content {}
                                    }
                                    included_paths = try(json_body.value.match_pattern.included_paths, null)
                                  }
                                }
                              }
                              dynamic "cookies" {
                                for_each = [for v in [try(byte_match_statement.value.field_to_match.cookies, null)] : v if v != null]
                                content {
                                  match_scope       = cookies.value.match_scope
                                  oversize_handling = try(cookies.value.oversize_handling, "CONTINUE")
                                  match_pattern {
                                    dynamic "all" {
                                      for_each = [for v in [try(cookies.value.match_pattern.all, null)] : v if v != null]
                                      content {}
                                    }
                                    included_cookies = try(cookies.value.match_pattern.included_cookies, null)
                                    excluded_cookies = try(cookies.value.match_pattern.excluded_cookies, null)
                                  }
                                }
                              }
                              dynamic "headers" {
                                for_each = [for v in [try(byte_match_statement.value.field_to_match.headers, null)] : v if v != null]
                                content {
                                  match_scope       = headers.value.match_scope
                                  oversize_handling = try(headers.value.oversize_handling, "CONTINUE")
                                  match_pattern {
                                    dynamic "all" {
                                      for_each = [for v in [try(headers.value.match_pattern.all, null)] : v if v != null]
                                      content {}
                                    }
                                    included_headers = try(headers.value.match_pattern.included_headers, null)
                                    excluded_headers = try(headers.value.match_pattern.excluded_headers, null)
                                  }
                                }
                              }
                              dynamic "ja3_fingerprint" {
                                for_each = [for v in [try(byte_match_statement.value.field_to_match.ja3_fingerprint, null)] : v if v != null]
                                content {
                                  fallback_behavior = ja3_fingerprint.value.fallback_behavior
                                }
                              }
                              dynamic "header_order" {
                                for_each = [for v in [try(byte_match_statement.value.field_to_match.header_order, null)] : v if v != null]
                                content {
                                  oversize_handling = try(header_order.value.oversize_handling, "CONTINUE")
                                }
                              }
                            }
                            dynamic "text_transformation" {
                              for_each = try(byte_match_statement.value.text_transformation, [])
                              content {
                                priority = text_transformation.value.priority
                                type     = text_transformation.value.type
                              }
                            }
                          }
                        }
                        dynamic "geo_match_statement" {
                          for_each = [for v in [try(statement.value.geo_match_statement, null)] : v if v != null]
                          content {
                            country_codes = geo_match_statement.value.country_codes
                            dynamic "forwarded_ip_config" {
                              for_each = [for v in [try(geo_match_statement.value.forwarded_ip_config, null)] : v if v != null]
                              content {
                                header_name       = forwarded_ip_config.value.header_name
                                fallback_behavior = forwarded_ip_config.value.fallback_behavior
                              }
                            }
                          }
                        }
                        dynamic "ip_set_reference_statement" {
                          for_each = [for v in [try(statement.value.ip_set_reference_statement, null)] : v if v != null]
                          content {
                            arn = ip_set_reference_statement.value.arn
                            dynamic "ip_set_forwarded_ip_config" {
                              for_each = [for v in [try(ip_set_reference_statement.value.ip_set_forwarded_ip_config, null)] : v if v != null]
                              content {
                                header_name       = ip_set_forwarded_ip_config.value.header_name
                                fallback_behavior = ip_set_forwarded_ip_config.value.fallback_behavior
                                position          = ip_set_forwarded_ip_config.value.position
                              }
                            }
                          }
                        }
                        dynamic "label_match_statement" {
                          for_each = [for v in [try(statement.value.label_match_statement, null)] : v if v != null]
                          content {
                            scope = label_match_statement.value.scope
                            key   = label_match_statement.value.key
                          }
                        }
                      }
                    }
                  }
                }
                dynamic "not_statement" {
                  for_each = [for v in [try(statement.value.not_statement, null)] : v if v != null]
                  content {
                    statement {
                      dynamic "byte_match_statement" {
                        for_each = [for v in [try(not_statement.value.statement.byte_match_statement, null)] : v if v != null]
                        content {
                          search_string         = byte_match_statement.value.search_string
                          positional_constraint = byte_match_statement.value.positional_constraint
                          field_to_match {
                            dynamic "uri_path" {
                              for_each = [for v in [try(byte_match_statement.value.field_to_match.uri_path, null)] : v if v != null]
                              content {}
                            }
                            dynamic "query_string" {
                              for_each = [for v in [try(byte_match_statement.value.field_to_match.query_string, null)] : v if v != null]
                              content {}
                            }
                            dynamic "method" {
                              for_each = [for v in [try(byte_match_statement.value.field_to_match.method, null)] : v if v != null]
                              content {}
                            }
                            dynamic "all_query_arguments" {
                              for_each = [for v in [try(byte_match_statement.value.field_to_match.all_query_arguments, null)] : v if v != null]
                              content {}
                            }
                            dynamic "single_header" {
                              for_each = [for v in [try(byte_match_statement.value.field_to_match.single_header, null)] : v if v != null]
                              content {
                                name = single_header.value.name
                              }
                            }
                            dynamic "single_query_argument" {
                              for_each = [for v in [try(byte_match_statement.value.field_to_match.single_query_argument, null)] : v if v != null]
                              content {
                                name = single_query_argument.value.name
                              }
                            }
                            dynamic "body" {
                              for_each = [for v in [try(byte_match_statement.value.field_to_match.body, null)] : v if v != null]
                              content {
                                oversize_handling = try(body.value.oversize_handling, "CONTINUE")
                              }
                            }
                            dynamic "json_body" {
                              for_each = [for v in [try(byte_match_statement.value.field_to_match.json_body, null)] : v if v != null]
                              content {
                                match_scope               = json_body.value.match_scope
                                invalid_fallback_behavior = try(json_body.value.invalid_fallback_behavior, "EVALUATE_AS_STRING")
                                oversize_handling         = try(json_body.value.oversize_handling, "CONTINUE")
                                match_pattern {
                                  dynamic "all" {
                                    for_each = [for v in [try(json_body.value.match_pattern.all, null)] : v if v != null]
                                    content {}
                                  }
                                  included_paths = try(json_body.value.match_pattern.included_paths, null)
                                }
                              }
                            }
                            dynamic "cookies" {
                              for_each = [for v in [try(byte_match_statement.value.field_to_match.cookies, null)] : v if v != null]
                              content {
                                match_scope       = cookies.value.match_scope
                                oversize_handling = try(cookies.value.oversize_handling, "CONTINUE")
                                match_pattern {
                                  dynamic "all" {
                                    for_each = [for v in [try(cookies.value.match_pattern.all, null)] : v if v != null]
                                    content {}
                                  }
                                  included_cookies = try(cookies.value.match_pattern.included_cookies, null)
                                  excluded_cookies = try(cookies.value.match_pattern.excluded_cookies, null)
                                }
                              }
                            }
                            dynamic "headers" {
                              for_each = [for v in [try(byte_match_statement.value.field_to_match.headers, null)] : v if v != null]
                              content {
                                match_scope       = headers.value.match_scope
                                oversize_handling = try(headers.value.oversize_handling, "CONTINUE")
                                match_pattern {
                                  dynamic "all" {
                                    for_each = [for v in [try(headers.value.match_pattern.all, null)] : v if v != null]
                                    content {}
                                  }
                                  included_headers = try(headers.value.match_pattern.included_headers, null)
                                  excluded_headers = try(headers.value.match_pattern.excluded_headers, null)
                                }
                              }
                            }
                            dynamic "ja3_fingerprint" {
                              for_each = [for v in [try(byte_match_statement.value.field_to_match.ja3_fingerprint, null)] : v if v != null]
                              content {
                                fallback_behavior = ja3_fingerprint.value.fallback_behavior
                              }
                            }
                            dynamic "header_order" {
                              for_each = [for v in [try(byte_match_statement.value.field_to_match.header_order, null)] : v if v != null]
                              content {
                                oversize_handling = try(header_order.value.oversize_handling, "CONTINUE")
                              }
                            }
                          }
                          dynamic "text_transformation" {
                            for_each = try(byte_match_statement.value.text_transformation, [])
                            content {
                              priority = text_transformation.value.priority
                              type     = text_transformation.value.type
                            }
                          }
                        }
                      }
                      dynamic "geo_match_statement" {
                        for_each = [for v in [try(not_statement.value.statement.geo_match_statement, null)] : v if v != null]
                        content {
                          country_codes = geo_match_statement.value.country_codes
                          dynamic "forwarded_ip_config" {
                            for_each = [for v in [try(geo_match_statement.value.forwarded_ip_config, null)] : v if v != null]
                            content {
                              header_name       = forwarded_ip_config.value.header_name
                              fallback_behavior = forwarded_ip_config.value.fallback_behavior
                            }
                          }
                        }
                      }
                      dynamic "ip_set_reference_statement" {
                        for_each = [for v in [try(not_statement.value.statement.ip_set_reference_statement, null)] : v if v != null]
                        content {
                          arn = ip_set_reference_statement.value.arn
                          dynamic "ip_set_forwarded_ip_config" {
                            for_each = [for v in [try(ip_set_reference_statement.value.ip_set_forwarded_ip_config, null)] : v if v != null]
                            content {
                              header_name       = ip_set_forwarded_ip_config.value.header_name
                              fallback_behavior = ip_set_forwarded_ip_config.value.fallback_behavior
                              position          = ip_set_forwarded_ip_config.value.position
                            }
                          }
                        }
                      }
                      dynamic "label_match_statement" {
                        for_each = [for v in [try(not_statement.value.statement.label_match_statement, null)] : v if v != null]
                        content {
                          scope = label_match_statement.value.scope
                          key   = label_match_statement.value.key
                        }
                      }
                    }
                  }
                }
              }
            }
          }
        }
        dynamic "or_statement" {
          for_each = [for v in [try(rule.value.statement.or_statement, null)] : v if v != null]
          content {
            dynamic "statement" {
              for_each = or_statement.value.statements
              content {
                dynamic "byte_match_statement" {
                  for_each = [for v in [try(statement.value.byte_match_statement, null)] : v if v != null]
                  content {
                    search_string         = byte_match_statement.value.search_string
                    positional_constraint = byte_match_statement.value.positional_constraint
                    field_to_match {
                      dynamic "uri_path" {
                        for_each = [for v in [try(byte_match_statement.value.field_to_match.uri_path, null)] : v if v != null]
                        content {}
                      }
                      dynamic "query_string" {
                        for_each = [for v in [try(byte_match_statement.value.field_to_match.query_string, null)] : v if v != null]
                        content {}
                      }
                      dynamic "method" {
                        for_each = [for v in [try(byte_match_statement.value.field_to_match.method, null)] : v if v != null]
                        content {}
                      }
                      dynamic "all_query_arguments" {
                        for_each = [for v in [try(byte_match_statement.value.field_to_match.all_query_arguments, null)] : v if v != null]
                        content {}
                      }
                      dynamic "single_header" {
                        for_each = [for v in [try(byte_match_statement.value.field_to_match.single_header, null)] : v if v != null]
                        content {
                          name = single_header.value.name
                        }
                      }
                      dynamic "single_query_argument" {
                        for_each = [for v in [try(byte_match_statement.value.field_to_match.single_query_argument, null)] : v if v != null]
                        content {
                          name = single_query_argument.value.name
                        }
                      }
                      dynamic "body" {
                        for_each = [for v in [try(byte_match_statement.value.field_to_match.body, null)] : v if v != null]
                        content {
                          oversize_handling = try(body.value.oversize_handling, "CONTINUE")
                        }
                      }
                      dynamic "json_body" {
                        for_each = [for v in [try(byte_match_statement.value.field_to_match.json_body, null)] : v if v != null]
                        content {
                          match_scope               = json_body.value.match_scope
                          invalid_fallback_behavior = try(json_body.value.invalid_fallback_behavior, "EVALUATE_AS_STRING")
                          oversize_handling         = try(json_body.value.oversize_handling, "CONTINUE")
                          match_pattern {
                            dynamic "all" {
                              for_each = [for v in [try(json_body.value.match_pattern.all, null)] : v if v != null]
                              content {}
                            }
                            included_paths = try(json_body.value.match_pattern.included_paths, null)
                          }
                        }
                      }
                      dynamic "cookies" {
                        for_each = [for v in [try(byte_match_statement.value.field_to_match.cookies, null)] : v if v != null]
                        content {
                          match_scope       = cookies.value.match_scope
                          oversize_handling = try(cookies.value.oversize_handling, "CONTINUE")
                          match_pattern {
                            dynamic "all" {
                              for_each = [for v in [try(cookies.value.match_pattern.all, null)] : v if v != null]
                              content {}
                            }
                            included_cookies = try(cookies.value.match_pattern.included_cookies, null)
                            excluded_cookies = try(cookies.value.match_pattern.excluded_cookies, null)
                          }
                        }
                      }
                      dynamic "headers" {
                        for_each = [for v in [try(byte_match_statement.value.field_to_match.headers, null)] : v if v != null]
                        content {
                          match_scope       = headers.value.match_scope
                          oversize_handling = try(headers.value.oversize_handling, "CONTINUE")
                          match_pattern {
                            dynamic "all" {
                              for_each = [for v in [try(headers.value.match_pattern.all, null)] : v if v != null]
                              content {}
                            }
                            included_headers = try(headers.value.match_pattern.included_headers, null)
                            excluded_headers = try(headers.value.match_pattern.excluded_headers, null)
                          }
                        }
                      }
                      dynamic "ja3_fingerprint" {
                        for_each = [for v in [try(byte_match_statement.value.field_to_match.ja3_fingerprint, null)] : v if v != null]
                        content {
                          fallback_behavior = ja3_fingerprint.value.fallback_behavior
                        }
                      }
                      dynamic "header_order" {
                        for_each = [for v in [try(byte_match_statement.value.field_to_match.header_order, null)] : v if v != null]
                        content {
                          oversize_handling = try(header_order.value.oversize_handling, "CONTINUE")
                        }
                      }
                    }
                    dynamic "text_transformation" {
                      for_each = try(byte_match_statement.value.text_transformation, [])
                      content {
                        priority = text_transformation.value.priority
                        type     = text_transformation.value.type
                      }
                    }
                  }
                }
                dynamic "geo_match_statement" {
                  for_each = [for v in [try(statement.value.geo_match_statement, null)] : v if v != null]
                  content {
                    country_codes = geo_match_statement.value.country_codes
                    dynamic "forwarded_ip_config" {
                      for_each = [for v in [try(geo_match_statement.value.forwarded_ip_config, null)] : v if v != null]
                      content {
                        header_name       = forwarded_ip_config.value.header_name
                        fallback_behavior = forwarded_ip_config.value.fallback_behavior
                      }
                    }
                  }
                }
                dynamic "ip_set_reference_statement" {
                  for_each = [for v in [try(statement.value.ip_set_reference_statement, null)] : v if v != null]
                  content {
                    arn = ip_set_reference_statement.value.arn
                    dynamic "ip_set_forwarded_ip_config" {
                      for_each = [for v in [try(ip_set_reference_statement.value.ip_set_forwarded_ip_config, null)] : v if v != null]
                      content {
                        header_name       = ip_set_forwarded_ip_config.value.header_name
                        fallback_behavior = ip_set_forwarded_ip_config.value.fallback_behavior
                        position          = ip_set_forwarded_ip_config.value.position
                      }
                    }
                  }
                }
                dynamic "label_match_statement" {
                  for_each = [for v in [try(statement.value.label_match_statement, null)] : v if v != null]
                  content {
                    scope = label_match_statement.value.scope
                    key   = label_match_statement.value.key
                  }
                }
                dynamic "regex_match_statement" {
                  for_each = [for v in [try(statement.value.regex_match_statement, null)] : v if v != null]
                  content {
                    regex_string = regex_match_statement.value.regex_string
                    field_to_match {
                      dynamic "uri_path" {
                        for_each = [for v in [try(regex_match_statement.value.field_to_match.uri_path, null)] : v if v != null]
                        content {}
                      }
                      dynamic "query_string" {
                        for_each = [for v in [try(regex_match_statement.value.field_to_match.query_string, null)] : v if v != null]
                        content {}
                      }
                      dynamic "method" {
                        for_each = [for v in [try(regex_match_statement.value.field_to_match.method, null)] : v if v != null]
                        content {}
                      }
                      dynamic "all_query_arguments" {
                        for_each = [for v in [try(regex_match_statement.value.field_to_match.all_query_arguments, null)] : v if v != null]
                        content {}
                      }
                      dynamic "single_header" {
                        for_each = [for v in [try(regex_match_statement.value.field_to_match.single_header, null)] : v if v != null]
                        content {
                          name = single_header.value.name
                        }
                      }
                      dynamic "single_query_argument" {
                        for_each = [for v in [try(regex_match_statement.value.field_to_match.single_query_argument, null)] : v if v != null]
                        content {
                          name = single_query_argument.value.name
                        }
                      }
                      dynamic "body" {
                        for_each = [for v in [try(regex_match_statement.value.field_to_match.body, null)] : v if v != null]
                        content {
                          oversize_handling = try(body.value.oversize_handling, "CONTINUE")
                        }
                      }
                      dynamic "json_body" {
                        for_each = [for v in [try(regex_match_statement.value.field_to_match.json_body, null)] : v if v != null]
                        content {
                          match_scope               = json_body.value.match_scope
                          invalid_fallback_behavior = try(json_body.value.invalid_fallback_behavior, "EVALUATE_AS_STRING")
                          oversize_handling         = try(json_body.value.oversize_handling, "CONTINUE")
                          match_pattern {
                            dynamic "all" {
                              for_each = [for v in [try(json_body.value.match_pattern.all, null)] : v if v != null]
                              content {}
                            }
                            included_paths = try(json_body.value.match_pattern.included_paths, null)
                          }
                        }
                      }
                      dynamic "cookies" {
                        for_each = [for v in [try(regex_match_statement.value.field_to_match.cookies, null)] : v if v != null]
                        content {
                          match_scope       = cookies.value.match_scope
                          oversize_handling = try(cookies.value.oversize_handling, "CONTINUE")
                          match_pattern {
                            dynamic "all" {
                              for_each = [for v in [try(cookies.value.match_pattern.all, null)] : v if v != null]
                              content {}
                            }
                            included_cookies = try(cookies.value.match_pattern.included_cookies, null)
                            excluded_cookies = try(cookies.value.match_pattern.excluded_cookies, null)
                          }
                        }
                      }
                      dynamic "headers" {
                        for_each = [for v in [try(regex_match_statement.value.field_to_match.headers, null)] : v if v != null]
                        content {
                          match_scope       = headers.value.match_scope
                          oversize_handling = try(headers.value.oversize_handling, "CONTINUE")
                          match_pattern {
                            dynamic "all" {
                              for_each = [for v in [try(headers.value.match_pattern.all, null)] : v if v != null]
                              content {}
                            }
                            included_headers = try(headers.value.match_pattern.included_headers, null)
                            excluded_headers = try(headers.value.match_pattern.excluded_headers, null)
                          }
                        }
                      }
                      dynamic "ja3_fingerprint" {
                        for_each = [for v in [try(regex_match_statement.value.field_to_match.ja3_fingerprint, null)] : v if v != null]
                        content {
                          fallback_behavior = ja3_fingerprint.value.fallback_behavior
                        }
                      }
                      dynamic "header_order" {
                        for_each = [for v in [try(regex_match_statement.value.field_to_match.header_order, null)] : v if v != null]
                        content {
                          oversize_handling = try(header_order.value.oversize_handling, "CONTINUE")
                        }
                      }
                    }
                    dynamic "text_transformation" {
                      for_each = try(regex_match_statement.value.text_transformation, [])
                      content {
                        priority = text_transformation.value.priority
                        type     = text_transformation.value.type
                      }
                    }
                  }
                }
                dynamic "regex_pattern_set_reference_statement" {
                  for_each = [for v in [try(statement.value.regex_pattern_set_reference_statement, null)] : v if v != null]
                  content {
                    arn = regex_pattern_set_reference_statement.value.arn
                    field_to_match {
                      dynamic "uri_path" {
                        for_each = [for v in [try(regex_pattern_set_reference_statement.value.field_to_match.uri_path, null)] : v if v != null]
                        content {}
                      }
                      dynamic "query_string" {
                        for_each = [for v in [try(regex_pattern_set_reference_statement.value.field_to_match.query_string, null)] : v if v != null]
                        content {}
                      }
                      dynamic "method" {
                        for_each = [for v in [try(regex_pattern_set_reference_statement.value.field_to_match.method, null)] : v if v != null]
                        content {}
                      }
                      dynamic "all_query_arguments" {
                        for_each = [for v in [try(regex_pattern_set_reference_statement.value.field_to_match.all_query_arguments, null)] : v if v != null]
                        content {}
                      }
                      dynamic "single_header" {
                        for_each = [for v in [try(regex_pattern_set_reference_statement.value.field_to_match.single_header, null)] : v if v != null]
                        content {
                          name = single_header.value.name
                        }
                      }
                      dynamic "single_query_argument" {
                        for_each = [for v in [try(regex_pattern_set_reference_statement.value.field_to_match.single_query_argument, null)] : v if v != null]
                        content {
                          name = single_query_argument.value.name
                        }
                      }
                      dynamic "body" {
                        for_each = [for v in [try(regex_pattern_set_reference_statement.value.field_to_match.body, null)] : v if v != null]
                        content {
                          oversize_handling = try(body.value.oversize_handling, "CONTINUE")
                        }
                      }
                      dynamic "json_body" {
                        for_each = [for v in [try(regex_pattern_set_reference_statement.value.field_to_match.json_body, null)] : v if v != null]
                        content {
                          match_scope               = json_body.value.match_scope
                          invalid_fallback_behavior = try(json_body.value.invalid_fallback_behavior, "EVALUATE_AS_STRING")
                          oversize_handling         = try(json_body.value.oversize_handling, "CONTINUE")
                          match_pattern {
                            dynamic "all" {
                              for_each = [for v in [try(json_body.value.match_pattern.all, null)] : v if v != null]
                              content {}
                            }
                            included_paths = try(json_body.value.match_pattern.included_paths, null)
                          }
                        }
                      }
                      dynamic "cookies" {
                        for_each = [for v in [try(regex_pattern_set_reference_statement.value.field_to_match.cookies, null)] : v if v != null]
                        content {
                          match_scope       = cookies.value.match_scope
                          oversize_handling = try(cookies.value.oversize_handling, "CONTINUE")
                          match_pattern {
                            dynamic "all" {
                              for_each = [for v in [try(cookies.value.match_pattern.all, null)] : v if v != null]
                              content {}
                            }
                            included_cookies = try(cookies.value.match_pattern.included_cookies, null)
                            excluded_cookies = try(cookies.value.match_pattern.excluded_cookies, null)
                          }
                        }
                      }
                      dynamic "headers" {
                        for_each = [for v in [try(regex_pattern_set_reference_statement.value.field_to_match.headers, null)] : v if v != null]
                        content {
                          match_scope       = headers.value.match_scope
                          oversize_handling = try(headers.value.oversize_handling, "CONTINUE")
                          match_pattern {
                            dynamic "all" {
                              for_each = [for v in [try(headers.value.match_pattern.all, null)] : v if v != null]
                              content {}
                            }
                            included_headers = try(headers.value.match_pattern.included_headers, null)
                            excluded_headers = try(headers.value.match_pattern.excluded_headers, null)
                          }
                        }
                      }
                      dynamic "ja3_fingerprint" {
                        for_each = [for v in [try(regex_pattern_set_reference_statement.value.field_to_match.ja3_fingerprint, null)] : v if v != null]
                        content {
                          fallback_behavior = ja3_fingerprint.value.fallback_behavior
                        }
                      }
                      dynamic "header_order" {
                        for_each = [for v in [try(regex_pattern_set_reference_statement.value.field_to_match.header_order, null)] : v if v != null]
                        content {
                          oversize_handling = try(header_order.value.oversize_handling, "CONTINUE")
                        }
                      }
                    }
                    dynamic "text_transformation" {
                      for_each = try(regex_pattern_set_reference_statement.value.text_transformation, [])
                      content {
                        priority = text_transformation.value.priority
                        type     = text_transformation.value.type
                      }
                    }
                  }
                }
                dynamic "size_constraint_statement" {
                  for_each = [for v in [try(statement.value.size_constraint_statement, null)] : v if v != null]
                  content {
                    comparison_operator = size_constraint_statement.value.comparison_operator
                    size                = size_constraint_statement.value.size
                    field_to_match {
                      dynamic "uri_path" {
                        for_each = [for v in [try(size_constraint_statement.value.field_to_match.uri_path, null)] : v if v != null]
                        content {}
                      }
                      dynamic "query_string" {
                        for_each = [for v in [try(size_constraint_statement.value.field_to_match.query_string, null)] : v if v != null]
                        content {}
                      }
                      dynamic "method" {
                        for_each = [for v in [try(size_constraint_statement.value.field_to_match.method, null)] : v if v != null]
                        content {}
                      }
                      dynamic "all_query_arguments" {
                        for_each = [for v in [try(size_constraint_statement.value.field_to_match.all_query_arguments, null)] : v if v != null]
                        content {}
                      }
                      dynamic "single_header" {
                        for_each = [for v in [try(size_constraint_statement.value.field_to_match.single_header, null)] : v if v != null]
                        content {
                          name = single_header.value.name
                        }
                      }
                      dynamic "single_query_argument" {
                        for_each = [for v in [try(size_constraint_statement.value.field_to_match.single_query_argument, null)] : v if v != null]
                        content {
                          name = single_query_argument.value.name
                        }
                      }
                      dynamic "body" {
                        for_each = [for v in [try(size_constraint_statement.value.field_to_match.body, null)] : v if v != null]
                        content {
                          oversize_handling = try(body.value.oversize_handling, "CONTINUE")
                        }
                      }
                      dynamic "json_body" {
                        for_each = [for v in [try(size_constraint_statement.value.field_to_match.json_body, null)] : v if v != null]
                        content {
                          match_scope               = json_body.value.match_scope
                          invalid_fallback_behavior = try(json_body.value.invalid_fallback_behavior, "EVALUATE_AS_STRING")
                          oversize_handling         = try(json_body.value.oversize_handling, "CONTINUE")
                          match_pattern {
                            dynamic "all" {
                              for_each = [for v in [try(json_body.value.match_pattern.all, null)] : v if v != null]
                              content {}
                            }
                            included_paths = try(json_body.value.match_pattern.included_paths, null)
                          }
                        }
                      }
                      dynamic "cookies" {
                        for_each = [for v in [try(size_constraint_statement.value.field_to_match.cookies, null)] : v if v != null]
                        content {
                          match_scope       = cookies.value.match_scope
                          oversize_handling = try(cookies.value.oversize_handling, "CONTINUE")
                          match_pattern {
                            dynamic "all" {
                              for_each = [for v in [try(cookies.value.match_pattern.all, null)] : v if v != null]
                              content {}
                            }
                            included_cookies = try(cookies.value.match_pattern.included_cookies, null)
                            excluded_cookies = try(cookies.value.match_pattern.excluded_cookies, null)
                          }
                        }
                      }
                      dynamic "headers" {
                        for_each = [for v in [try(size_constraint_statement.value.field_to_match.headers, null)] : v if v != null]
                        content {
                          match_scope       = headers.value.match_scope
                          oversize_handling = try(headers.value.oversize_handling, "CONTINUE")
                          match_pattern {
                            dynamic "all" {
                              for_each = [for v in [try(headers.value.match_pattern.all, null)] : v if v != null]
                              content {}
                            }
                            included_headers = try(headers.value.match_pattern.included_headers, null)
                            excluded_headers = try(headers.value.match_pattern.excluded_headers, null)
                          }
                        }
                      }
                      dynamic "ja3_fingerprint" {
                        for_each = [for v in [try(size_constraint_statement.value.field_to_match.ja3_fingerprint, null)] : v if v != null]
                        content {
                          fallback_behavior = ja3_fingerprint.value.fallback_behavior
                        }
                      }
                      dynamic "header_order" {
                        for_each = [for v in [try(size_constraint_statement.value.field_to_match.header_order, null)] : v if v != null]
                        content {
                          oversize_handling = try(header_order.value.oversize_handling, "CONTINUE")
                        }
                      }
                    }
                    dynamic "text_transformation" {
                      for_each = try(size_constraint_statement.value.text_transformation, [])
                      content {
                        priority = text_transformation.value.priority
                        type     = text_transformation.value.type
                      }
                    }
                  }
                }
                dynamic "sqli_match_statement" {
                  for_each = [for v in [try(statement.value.sqli_match_statement, null)] : v if v != null]
                  content {
                    field_to_match {
                      dynamic "uri_path" {
                        for_each = [for v in [try(sqli_match_statement.value.field_to_match.uri_path, null)] : v if v != null]
                        content {}
                      }
                      dynamic "query_string" {
                        for_each = [for v in [try(sqli_match_statement.value.field_to_match.query_string, null)] : v if v != null]
                        content {}
                      }
                      dynamic "method" {
                        for_each = [for v in [try(sqli_match_statement.value.field_to_match.method, null)] : v if v != null]
                        content {}
                      }
                      dynamic "all_query_arguments" {
                        for_each = [for v in [try(sqli_match_statement.value.field_to_match.all_query_arguments, null)] : v if v != null]
                        content {}
                      }
                      dynamic "single_header" {
                        for_each = [for v in [try(sqli_match_statement.value.field_to_match.single_header, null)] : v if v != null]
                        content {
                          name = single_header.value.name
                        }
                      }
                      dynamic "single_query_argument" {
                        for_each = [for v in [try(sqli_match_statement.value.field_to_match.single_query_argument, null)] : v if v != null]
                        content {
                          name = single_query_argument.value.name
                        }
                      }
                      dynamic "body" {
                        for_each = [for v in [try(sqli_match_statement.value.field_to_match.body, null)] : v if v != null]
                        content {
                          oversize_handling = try(body.value.oversize_handling, "CONTINUE")
                        }
                      }
                      dynamic "json_body" {
                        for_each = [for v in [try(sqli_match_statement.value.field_to_match.json_body, null)] : v if v != null]
                        content {
                          match_scope               = json_body.value.match_scope
                          invalid_fallback_behavior = try(json_body.value.invalid_fallback_behavior, "EVALUATE_AS_STRING")
                          oversize_handling         = try(json_body.value.oversize_handling, "CONTINUE")
                          match_pattern {
                            dynamic "all" {
                              for_each = [for v in [try(json_body.value.match_pattern.all, null)] : v if v != null]
                              content {}
                            }
                            included_paths = try(json_body.value.match_pattern.included_paths, null)
                          }
                        }
                      }
                      dynamic "cookies" {
                        for_each = [for v in [try(sqli_match_statement.value.field_to_match.cookies, null)] : v if v != null]
                        content {
                          match_scope       = cookies.value.match_scope
                          oversize_handling = try(cookies.value.oversize_handling, "CONTINUE")
                          match_pattern {
                            dynamic "all" {
                              for_each = [for v in [try(cookies.value.match_pattern.all, null)] : v if v != null]
                              content {}
                            }
                            included_cookies = try(cookies.value.match_pattern.included_cookies, null)
                            excluded_cookies = try(cookies.value.match_pattern.excluded_cookies, null)
                          }
                        }
                      }
                      dynamic "headers" {
                        for_each = [for v in [try(sqli_match_statement.value.field_to_match.headers, null)] : v if v != null]
                        content {
                          match_scope       = headers.value.match_scope
                          oversize_handling = try(headers.value.oversize_handling, "CONTINUE")
                          match_pattern {
                            dynamic "all" {
                              for_each = [for v in [try(headers.value.match_pattern.all, null)] : v if v != null]
                              content {}
                            }
                            included_headers = try(headers.value.match_pattern.included_headers, null)
                            excluded_headers = try(headers.value.match_pattern.excluded_headers, null)
                          }
                        }
                      }
                      dynamic "ja3_fingerprint" {
                        for_each = [for v in [try(sqli_match_statement.value.field_to_match.ja3_fingerprint, null)] : v if v != null]
                        content {
                          fallback_behavior = ja3_fingerprint.value.fallback_behavior
                        }
                      }
                      dynamic "header_order" {
                        for_each = [for v in [try(sqli_match_statement.value.field_to_match.header_order, null)] : v if v != null]
                        content {
                          oversize_handling = try(header_order.value.oversize_handling, "CONTINUE")
                        }
                      }
                    }
                    dynamic "text_transformation" {
                      for_each = try(sqli_match_statement.value.text_transformation, [])
                      content {
                        priority = text_transformation.value.priority
                        type     = text_transformation.value.type
                      }
                    }
                  }
                }
                dynamic "xss_match_statement" {
                  for_each = [for v in [try(statement.value.xss_match_statement, null)] : v if v != null]
                  content {
                    field_to_match {
                      dynamic "uri_path" {
                        for_each = [for v in [try(xss_match_statement.value.field_to_match.uri_path, null)] : v if v != null]
                        content {}
                      }
                      dynamic "query_string" {
                        for_each = [for v in [try(xss_match_statement.value.field_to_match.query_string, null)] : v if v != null]
                        content {}
                      }
                      dynamic "method" {
                        for_each = [for v in [try(xss_match_statement.value.field_to_match.method, null)] : v if v != null]
                        content {}
                      }
                      dynamic "all_query_arguments" {
                        for_each = [for v in [try(xss_match_statement.value.field_to_match.all_query_arguments, null)] : v if v != null]
                        content {}
                      }
                      dynamic "single_header" {
                        for_each = [for v in [try(xss_match_statement.value.field_to_match.single_header, null)] : v if v != null]
                        content {
                          name = single_header.value.name
                        }
                      }
                      dynamic "single_query_argument" {
                        for_each = [for v in [try(xss_match_statement.value.field_to_match.single_query_argument, null)] : v if v != null]
                        content {
                          name = single_query_argument.value.name
                        }
                      }
                      dynamic "body" {
                        for_each = [for v in [try(xss_match_statement.value.field_to_match.body, null)] : v if v != null]
                        content {
                          oversize_handling = try(body.value.oversize_handling, "CONTINUE")
                        }
                      }
                      dynamic "json_body" {
                        for_each = [for v in [try(xss_match_statement.value.field_to_match.json_body, null)] : v if v != null]
                        content {
                          match_scope               = json_body.value.match_scope
                          invalid_fallback_behavior = try(json_body.value.invalid_fallback_behavior, "EVALUATE_AS_STRING")
                          oversize_handling         = try(json_body.value.oversize_handling, "CONTINUE")
                          match_pattern {
                            dynamic "all" {
                              for_each = [for v in [try(json_body.value.match_pattern.all, null)] : v if v != null]
                              content {}
                            }
                            included_paths = try(json_body.value.match_pattern.included_paths, null)
                          }
                        }
                      }
                      dynamic "cookies" {
                        for_each = [for v in [try(xss_match_statement.value.field_to_match.cookies, null)] : v if v != null]
                        content {
                          match_scope       = cookies.value.match_scope
                          oversize_handling = try(cookies.value.oversize_handling, "CONTINUE")
                          match_pattern {
                            dynamic "all" {
                              for_each = [for v in [try(cookies.value.match_pattern.all, null)] : v if v != null]
                              content {}
                            }
                            included_cookies = try(cookies.value.match_pattern.included_cookies, null)
                            excluded_cookies = try(cookies.value.match_pattern.excluded_cookies, null)
                          }
                        }
                      }
                      dynamic "headers" {
                        for_each = [for v in [try(xss_match_statement.value.field_to_match.headers, null)] : v if v != null]
                        content {
                          match_scope       = headers.value.match_scope
                          oversize_handling = try(headers.value.oversize_handling, "CONTINUE")
                          match_pattern {
                            dynamic "all" {
                              for_each = [for v in [try(headers.value.match_pattern.all, null)] : v if v != null]
                              content {}
                            }
                            included_headers = try(headers.value.match_pattern.included_headers, null)
                            excluded_headers = try(headers.value.match_pattern.excluded_headers, null)
                          }
                        }
                      }
                      dynamic "ja3_fingerprint" {
                        for_each = [for v in [try(xss_match_statement.value.field_to_match.ja3_fingerprint, null)] : v if v != null]
                        content {
                          fallback_behavior = ja3_fingerprint.value.fallback_behavior
                        }
                      }
                      dynamic "header_order" {
                        for_each = [for v in [try(xss_match_statement.value.field_to_match.header_order, null)] : v if v != null]
                        content {
                          oversize_handling = try(header_order.value.oversize_handling, "CONTINUE")
                        }
                      }
                    }
                    dynamic "text_transformation" {
                      for_each = try(xss_match_statement.value.text_transformation, [])
                      content {
                        priority = text_transformation.value.priority
                        type     = text_transformation.value.type
                      }
                    }
                  }
                }
                dynamic "and_statement" {
                  for_each = [for v in [try(statement.value.and_statement, null)] : v if v != null]
                  content {
                    dynamic "statement" {
                      for_each = and_statement.value.statements
                      content {
                        dynamic "byte_match_statement" {
                          for_each = [for v in [try(statement.value.byte_match_statement, null)] : v if v != null]
                          content {
                            search_string         = byte_match_statement.value.search_string
                            positional_constraint = byte_match_statement.value.positional_constraint
                            field_to_match {
                              dynamic "uri_path" {
                                for_each = [for v in [try(byte_match_statement.value.field_to_match.uri_path, null)] : v if v != null]
                                content {}
                              }
                              dynamic "query_string" {
                                for_each = [for v in [try(byte_match_statement.value.field_to_match.query_string, null)] : v if v != null]
                                content {}
                              }
                              dynamic "method" {
                                for_each = [for v in [try(byte_match_statement.value.field_to_match.method, null)] : v if v != null]
                                content {}
                              }
                              dynamic "all_query_arguments" {
                                for_each = [for v in [try(byte_match_statement.value.field_to_match.all_query_arguments, null)] : v if v != null]
                                content {}
                              }
                              dynamic "single_header" {
                                for_each = [for v in [try(byte_match_statement.value.field_to_match.single_header, null)] : v if v != null]
                                content {
                                  name = single_header.value.name
                                }
                              }
                              dynamic "single_query_argument" {
                                for_each = [for v in [try(byte_match_statement.value.field_to_match.single_query_argument, null)] : v if v != null]
                                content {
                                  name = single_query_argument.value.name
                                }
                              }
                              dynamic "body" {
                                for_each = [for v in [try(byte_match_statement.value.field_to_match.body, null)] : v if v != null]
                                content {
                                  oversize_handling = try(body.value.oversize_handling, "CONTINUE")
                                }
                              }
                              dynamic "json_body" {
                                for_each = [for v in [try(byte_match_statement.value.field_to_match.json_body, null)] : v if v != null]
                                content {
                                  match_scope               = json_body.value.match_scope
                                  invalid_fallback_behavior = try(json_body.value.invalid_fallback_behavior, "EVALUATE_AS_STRING")
                                  oversize_handling         = try(json_body.value.oversize_handling, "CONTINUE")
                                  match_pattern {
                                    dynamic "all" {
                                      for_each = [for v in [try(json_body.value.match_pattern.all, null)] : v if v != null]
                                      content {}
                                    }
                                    included_paths = try(json_body.value.match_pattern.included_paths, null)
                                  }
                                }
                              }
                              dynamic "cookies" {
                                for_each = [for v in [try(byte_match_statement.value.field_to_match.cookies, null)] : v if v != null]
                                content {
                                  match_scope       = cookies.value.match_scope
                                  oversize_handling = try(cookies.value.oversize_handling, "CONTINUE")
                                  match_pattern {
                                    dynamic "all" {
                                      for_each = [for v in [try(cookies.value.match_pattern.all, null)] : v if v != null]
                                      content {}
                                    }
                                    included_cookies = try(cookies.value.match_pattern.included_cookies, null)
                                    excluded_cookies = try(cookies.value.match_pattern.excluded_cookies, null)
                                  }
                                }
                              }
                              dynamic "headers" {
                                for_each = [for v in [try(byte_match_statement.value.field_to_match.headers, null)] : v if v != null]
                                content {
                                  match_scope       = headers.value.match_scope
                                  oversize_handling = try(headers.value.oversize_handling, "CONTINUE")
                                  match_pattern {
                                    dynamic "all" {
                                      for_each = [for v in [try(headers.value.match_pattern.all, null)] : v if v != null]
                                      content {}
                                    }
                                    included_headers = try(headers.value.match_pattern.included_headers, null)
                                    excluded_headers = try(headers.value.match_pattern.excluded_headers, null)
                                  }
                                }
                              }
                              dynamic "ja3_fingerprint" {
                                for_each = [for v in [try(byte_match_statement.value.field_to_match.ja3_fingerprint, null)] : v if v != null]
                                content {
                                  fallback_behavior = ja3_fingerprint.value.fallback_behavior
                                }
                              }
                              dynamic "header_order" {
                                for_each = [for v in [try(byte_match_statement.value.field_to_match.header_order, null)] : v if v != null]
                                content {
                                  oversize_handling = try(header_order.value.oversize_handling, "CONTINUE")
                                }
                              }
                            }
                            dynamic "text_transformation" {
                              for_each = try(byte_match_statement.value.text_transformation, [])
                              content {
                                priority = text_transformation.value.priority
                                type     = text_transformation.value.type
                              }
                            }
                          }
                        }
                        dynamic "geo_match_statement" {
                          for_each = [for v in [try(statement.value.geo_match_statement, null)] : v if v != null]
                          content {
                            country_codes = geo_match_statement.value.country_codes
                            dynamic "forwarded_ip_config" {
                              for_each = [for v in [try(geo_match_statement.value.forwarded_ip_config, null)] : v if v != null]
                              content {
                                header_name       = forwarded_ip_config.value.header_name
                                fallback_behavior = forwarded_ip_config.value.fallback_behavior
                              }
                            }
                          }
                        }
                        dynamic "ip_set_reference_statement" {
                          for_each = [for v in [try(statement.value.ip_set_reference_statement, null)] : v if v != null]
                          content {
                            arn = ip_set_reference_statement.value.arn
                            dynamic "ip_set_forwarded_ip_config" {
                              for_each = [for v in [try(ip_set_reference_statement.value.ip_set_forwarded_ip_config, null)] : v if v != null]
                              content {
                                header_name       = ip_set_forwarded_ip_config.value.header_name
                                fallback_behavior = ip_set_forwarded_ip_config.value.fallback_behavior
                                position          = ip_set_forwarded_ip_config.value.position
                              }
                            }
                          }
                        }
                        dynamic "label_match_statement" {
                          for_each = [for v in [try(statement.value.label_match_statement, null)] : v if v != null]
                          content {
                            scope = label_match_statement.value.scope
                            key   = label_match_statement.value.key
                          }
                        }
                      }
                    }
                  }
                }
                dynamic "or_statement" {
                  for_each = [for v in [try(statement.value.or_statement, null)] : v if v != null]
                  content {
                    dynamic "statement" {
                      for_each = or_statement.value.statements
                      content {
                        dynamic "byte_match_statement" {
                          for_each = [for v in [try(statement.value.byte_match_statement, null)] : v if v != null]
                          content {
                            search_string         = byte_match_statement.value.search_string
                            positional_constraint = byte_match_statement.value.positional_constraint
                            field_to_match {
                              dynamic "uri_path" {
                                for_each = [for v in [try(byte_match_statement.value.field_to_match.uri_path, null)] : v if v != null]
                                content {}
                              }
                              dynamic "query_string" {
                                for_each = [for v in [try(byte_match_statement.value.field_to_match.query_string, null)] : v if v != null]
                                content {}
                              }
                              dynamic "method" {
                                for_each = [for v in [try(byte_match_statement.value.field_to_match.method, null)] : v if v != null]
                                content {}
                              }
                              dynamic "all_query_arguments" {
                                for_each = [for v in [try(byte_match_statement.value.field_to_match.all_query_arguments, null)] : v if v != null]
                                content {}
                              }
                              dynamic "single_header" {
                                for_each = [for v in [try(byte_match_statement.value.field_to_match.single_header, null)] : v if v != null]
                                content {
                                  name = single_header.value.name
                                }
                              }
                              dynamic "single_query_argument" {
                                for_each = [for v in [try(byte_match_statement.value.field_to_match.single_query_argument, null)] : v if v != null]
                                content {
                                  name = single_query_argument.value.name
                                }
                              }
                              dynamic "body" {
                                for_each = [for v in [try(byte_match_statement.value.field_to_match.body, null)] : v if v != null]
                                content {
                                  oversize_handling = try(body.value.oversize_handling, "CONTINUE")
                                }
                              }
                              dynamic "json_body" {
                                for_each = [for v in [try(byte_match_statement.value.field_to_match.json_body, null)] : v if v != null]
                                content {
                                  match_scope               = json_body.value.match_scope
                                  invalid_fallback_behavior = try(json_body.value.invalid_fallback_behavior, "EVALUATE_AS_STRING")
                                  oversize_handling         = try(json_body.value.oversize_handling, "CONTINUE")
                                  match_pattern {
                                    dynamic "all" {
                                      for_each = [for v in [try(json_body.value.match_pattern.all, null)] : v if v != null]
                                      content {}
                                    }
                                    included_paths = try(json_body.value.match_pattern.included_paths, null)
                                  }
                                }
                              }
                              dynamic "cookies" {
                                for_each = [for v in [try(byte_match_statement.value.field_to_match.cookies, null)] : v if v != null]
                                content {
                                  match_scope       = cookies.value.match_scope
                                  oversize_handling = try(cookies.value.oversize_handling, "CONTINUE")
                                  match_pattern {
                                    dynamic "all" {
                                      for_each = [for v in [try(cookies.value.match_pattern.all, null)] : v if v != null]
                                      content {}
                                    }
                                    included_cookies = try(cookies.value.match_pattern.included_cookies, null)
                                    excluded_cookies = try(cookies.value.match_pattern.excluded_cookies, null)
                                  }
                                }
                              }
                              dynamic "headers" {
                                for_each = [for v in [try(byte_match_statement.value.field_to_match.headers, null)] : v if v != null]
                                content {
                                  match_scope       = headers.value.match_scope
                                  oversize_handling = try(headers.value.oversize_handling, "CONTINUE")
                                  match_pattern {
                                    dynamic "all" {
                                      for_each = [for v in [try(headers.value.match_pattern.all, null)] : v if v != null]
                                      content {}
                                    }
                                    included_headers = try(headers.value.match_pattern.included_headers, null)
                                    excluded_headers = try(headers.value.match_pattern.excluded_headers, null)
                                  }
                                }
                              }
                              dynamic "ja3_fingerprint" {
                                for_each = [for v in [try(byte_match_statement.value.field_to_match.ja3_fingerprint, null)] : v if v != null]
                                content {
                                  fallback_behavior = ja3_fingerprint.value.fallback_behavior
                                }
                              }
                              dynamic "header_order" {
                                for_each = [for v in [try(byte_match_statement.value.field_to_match.header_order, null)] : v if v != null]
                                content {
                                  oversize_handling = try(header_order.value.oversize_handling, "CONTINUE")
                                }
                              }
                            }
                            dynamic "text_transformation" {
                              for_each = try(byte_match_statement.value.text_transformation, [])
                              content {
                                priority = text_transformation.value.priority
                                type     = text_transformation.value.type
                              }
                            }
                          }
                        }
                        dynamic "geo_match_statement" {
                          for_each = [for v in [try(statement.value.geo_match_statement, null)] : v if v != null]
                          content {
                            country_codes = geo_match_statement.value.country_codes
                            dynamic "forwarded_ip_config" {
                              for_each = [for v in [try(geo_match_statement.value.forwarded_ip_config, null)] : v if v != null]
                              content {
                                header_name       = forwarded_ip_config.value.header_name
                                fallback_behavior = forwarded_ip_config.value.fallback_behavior
                              }
                            }
                          }
                        }
                        dynamic "ip_set_reference_statement" {
                          for_each = [for v in [try(statement.value.ip_set_reference_statement, null)] : v if v != null]
                          content {
                            arn = ip_set_reference_statement.value.arn
                            dynamic "ip_set_forwarded_ip_config" {
                              for_each = [for v in [try(ip_set_reference_statement.value.ip_set_forwarded_ip_config, null)] : v if v != null]
                              content {
                                header_name       = ip_set_forwarded_ip_config.value.header_name
                                fallback_behavior = ip_set_forwarded_ip_config.value.fallback_behavior
                                position          = ip_set_forwarded_ip_config.value.position
                              }
                            }
                          }
                        }
                        dynamic "label_match_statement" {
                          for_each = [for v in [try(statement.value.label_match_statement, null)] : v if v != null]
                          content {
                            scope = label_match_statement.value.scope
                            key   = label_match_statement.value.key
                          }
                        }
                      }
                    }
                  }
                }
                dynamic "not_statement" {
                  for_each = [for v in [try(statement.value.not_statement, null)] : v if v != null]
                  content {
                    statement {
                      dynamic "byte_match_statement" {
                        for_each = [for v in [try(not_statement.value.statement.byte_match_statement, null)] : v if v != null]
                        content {
                          search_string         = byte_match_statement.value.search_string
                          positional_constraint = byte_match_statement.value.positional_constraint
                          field_to_match {
                            dynamic "uri_path" {
                              for_each = [for v in [try(byte_match_statement.value.field_to_match.uri_path, null)] : v if v != null]
                              content {}
                            }
                            dynamic "query_string" {
                              for_each = [for v in [try(byte_match_statement.value.field_to_match.query_string, null)] : v if v != null]
                              content {}
                            }
                            dynamic "method" {
                              for_each = [for v in [try(byte_match_statement.value.field_to_match.method, null)] : v if v != null]
                              content {}
                            }
                            dynamic "all_query_arguments" {
                              for_each = [for v in [try(byte_match_statement.value.field_to_match.all_query_arguments, null)] : v if v != null]
                              content {}
                            }
                            dynamic "single_header" {
                              for_each = [for v in [try(byte_match_statement.value.field_to_match.single_header, null)] : v if v != null]
                              content {
                                name = single_header.value.name
                              }
                            }
                            dynamic "single_query_argument" {
                              for_each = [for v in [try(byte_match_statement.value.field_to_match.single_query_argument, null)] : v if v != null]
                              content {
                                name = single_query_argument.value.name
                              }
                            }
                            dynamic "body" {
                              for_each = [for v in [try(byte_match_statement.value.field_to_match.body, null)] : v if v != null]
                              content {
                                oversize_handling = try(body.value.oversize_handling, "CONTINUE")
                              }
                            }
                            dynamic "json_body" {
                              for_each = [for v in [try(byte_match_statement.value.field_to_match.json_body, null)] : v if v != null]
                              content {
                                match_scope               = json_body.value.match_scope
                                invalid_fallback_behavior = try(json_body.value.invalid_fallback_behavior, "EVALUATE_AS_STRING")
                                oversize_handling         = try(json_body.value.oversize_handling, "CONTINUE")
                                match_pattern {
                                  dynamic "all" {
                                    for_each = [for v in [try(json_body.value.match_pattern.all, null)] : v if v != null]
                                    content {}
                                  }
                                  included_paths = try(json_body.value.match_pattern.included_paths, null)
                                }
                              }
                            }
                            dynamic "cookies" {
                              for_each = [for v in [try(byte_match_statement.value.field_to_match.cookies, null)] : v if v != null]
                              content {
                                match_scope       = cookies.value.match_scope
                                oversize_handling = try(cookies.value.oversize_handling, "CONTINUE")
                                match_pattern {
                                  dynamic "all" {
                                    for_each = [for v in [try(cookies.value.match_pattern.all, null)] : v if v != null]
                                    content {}
                                  }
                                  included_cookies = try(cookies.value.match_pattern.included_cookies, null)
                                  excluded_cookies = try(cookies.value.match_pattern.excluded_cookies, null)
                                }
                              }
                            }
                            dynamic "headers" {
                              for_each = [for v in [try(byte_match_statement.value.field_to_match.headers, null)] : v if v != null]
                              content {
                                match_scope       = headers.value.match_scope
                                oversize_handling = try(headers.value.oversize_handling, "CONTINUE")
                                match_pattern {
                                  dynamic "all" {
                                    for_each = [for v in [try(headers.value.match_pattern.all, null)] : v if v != null]
                                    content {}
                                  }
                                  included_headers = try(headers.value.match_pattern.included_headers, null)
                                  excluded_headers = try(headers.value.match_pattern.excluded_headers, null)
                                }
                              }
                            }
                            dynamic "ja3_fingerprint" {
                              for_each = [for v in [try(byte_match_statement.value.field_to_match.ja3_fingerprint, null)] : v if v != null]
                              content {
                                fallback_behavior = ja3_fingerprint.value.fallback_behavior
                              }
                            }
                            dynamic "header_order" {
                              for_each = [for v in [try(byte_match_statement.value.field_to_match.header_order, null)] : v if v != null]
                              content {
                                oversize_handling = try(header_order.value.oversize_handling, "CONTINUE")
                              }
                            }
                          }
                          dynamic "text_transformation" {
                            for_each = try(byte_match_statement.value.text_transformation, [])
                            content {
                              priority = text_transformation.value.priority
                              type     = text_transformation.value.type
                            }
                          }
                        }
                      }
                      dynamic "geo_match_statement" {
                        for_each = [for v in [try(not_statement.value.statement.geo_match_statement, null)] : v if v != null]
                        content {
                          country_codes = geo_match_statement.value.country_codes
                          dynamic "forwarded_ip_config" {
                            for_each = [for v in [try(geo_match_statement.value.forwarded_ip_config, null)] : v if v != null]
                            content {
                              header_name       = forwarded_ip_config.value.header_name
                              fallback_behavior = forwarded_ip_config.value.fallback_behavior
                            }
                          }
                        }
                      }
                      dynamic "ip_set_reference_statement" {
                        for_each = [for v in [try(not_statement.value.statement.ip_set_reference_statement, null)] : v if v != null]
                        content {
                          arn = ip_set_reference_statement.value.arn
                          dynamic "ip_set_forwarded_ip_config" {
                            for_each = [for v in [try(ip_set_reference_statement.value.ip_set_forwarded_ip_config, null)] : v if v != null]
                            content {
                              header_name       = ip_set_forwarded_ip_config.value.header_name
                              fallback_behavior = ip_set_forwarded_ip_config.value.fallback_behavior
                              position          = ip_set_forwarded_ip_config.value.position
                            }
                          }
                        }
                      }
                      dynamic "label_match_statement" {
                        for_each = [for v in [try(not_statement.value.statement.label_match_statement, null)] : v if v != null]
                        content {
                          scope = label_match_statement.value.scope
                          key   = label_match_statement.value.key
                        }
                      }
                    }
                  }
                }
              }
            }
          }
        }
        dynamic "not_statement" {
          for_each = [for v in [try(rule.value.statement.not_statement, null)] : v if v != null]
          content {
            statement {
              dynamic "byte_match_statement" {
                for_each = [for v in [try(not_statement.value.statement.byte_match_statement, null)] : v if v != null]
                content {
                  search_string         = byte_match_statement.value.search_string
                  positional_constraint = byte_match_statement.value.positional_constraint
                  field_to_match {
                    dynamic "uri_path" {
                      for_each = [for v in [try(byte_match_statement.value.field_to_match.uri_path, null)] : v if v != null]
                      content {}
                    }
                    dynamic "query_string" {
                      for_each = [for v in [try(byte_match_statement.value.field_to_match.query_string, null)] : v if v != null]
                      content {}
                    }
                    dynamic "method" {
                      for_each = [for v in [try(byte_match_statement.value.field_to_match.method, null)] : v if v != null]
                      content {}
                    }
                    dynamic "all_query_arguments" {
                      for_each = [for v in [try(byte_match_statement.value.field_to_match.all_query_arguments, null)] : v if v != null]
                      content {}
                    }
                    dynamic "single_header" {
                      for_each = [for v in [try(byte_match_statement.value.field_to_match.single_header, null)] : v if v != null]
                      content {
                        name = single_header.value.name
                      }
                    }
                    dynamic "single_query_argument" {
                      for_each = [for v in [try(byte_match_statement.value.field_to_match.single_query_argument, null)] : v if v != null]
                      content {
                        name = single_query_argument.value.name
                      }
                    }
                    dynamic "body" {
                      for_each = [for v in [try(byte_match_statement.value.field_to_match.body, null)] : v if v != null]
                      content {
                        oversize_handling = try(body.value.oversize_handling, "CONTINUE")
                      }
                    }
                    dynamic "json_body" {
                      for_each = [for v in [try(byte_match_statement.value.field_to_match.json_body, null)] : v if v != null]
                      content {
                        match_scope               = json_body.value.match_scope
                        invalid_fallback_behavior = try(json_body.value.invalid_fallback_behavior, "EVALUATE_AS_STRING")
                        oversize_handling         = try(json_body.value.oversize_handling, "CONTINUE")
                        match_pattern {
                          dynamic "all" {
                            for_each = [for v in [try(json_body.value.match_pattern.all, null)] : v if v != null]
                            content {}
                          }
                          included_paths = try(json_body.value.match_pattern.included_paths, null)
                        }
                      }
                    }
                    dynamic "cookies" {
                      for_each = [for v in [try(byte_match_statement.value.field_to_match.cookies, null)] : v if v != null]
                      content {
                        match_scope       = cookies.value.match_scope
                        oversize_handling = try(cookies.value.oversize_handling, "CONTINUE")
                        match_pattern {
                          dynamic "all" {
                            for_each = [for v in [try(cookies.value.match_pattern.all, null)] : v if v != null]
                            content {}
                          }
                          included_cookies = try(cookies.value.match_pattern.included_cookies, null)
                          excluded_cookies = try(cookies.value.match_pattern.excluded_cookies, null)
                        }
                      }
                    }
                    dynamic "headers" {
                      for_each = [for v in [try(byte_match_statement.value.field_to_match.headers, null)] : v if v != null]
                      content {
                        match_scope       = headers.value.match_scope
                        oversize_handling = try(headers.value.oversize_handling, "CONTINUE")
                        match_pattern {
                          dynamic "all" {
                            for_each = [for v in [try(headers.value.match_pattern.all, null)] : v if v != null]
                            content {}
                          }
                          included_headers = try(headers.value.match_pattern.included_headers, null)
                          excluded_headers = try(headers.value.match_pattern.excluded_headers, null)
                        }
                      }
                    }
                    dynamic "ja3_fingerprint" {
                      for_each = [for v in [try(byte_match_statement.value.field_to_match.ja3_fingerprint, null)] : v if v != null]
                      content {
                        fallback_behavior = ja3_fingerprint.value.fallback_behavior
                      }
                    }
                    dynamic "header_order" {
                      for_each = [for v in [try(byte_match_statement.value.field_to_match.header_order, null)] : v if v != null]
                      content {
                        oversize_handling = try(header_order.value.oversize_handling, "CONTINUE")
                      }
                    }
                  }
                  dynamic "text_transformation" {
                    for_each = try(byte_match_statement.value.text_transformation, [])
                    content {
                      priority = text_transformation.value.priority
                      type     = text_transformation.value.type
                    }
                  }
                }
              }
              dynamic "geo_match_statement" {
                for_each = [for v in [try(not_statement.value.statement.geo_match_statement, null)] : v if v != null]
                content {
                  country_codes = geo_match_statement.value.country_codes
                  dynamic "forwarded_ip_config" {
                    for_each = [for v in [try(geo_match_statement.value.forwarded_ip_config, null)] : v if v != null]
                    content {
                      header_name       = forwarded_ip_config.value.header_name
                      fallback_behavior = forwarded_ip_config.value.fallback_behavior
                    }
                  }
                }
              }
              dynamic "ip_set_reference_statement" {
                for_each = [for v in [try(not_statement.value.statement.ip_set_reference_statement, null)] : v if v != null]
                content {
                  arn = ip_set_reference_statement.value.arn
                  dynamic "ip_set_forwarded_ip_config" {
                    for_each = [for v in [try(ip_set_reference_statement.value.ip_set_forwarded_ip_config, null)] : v if v != null]
                    content {
                      header_name       = ip_set_forwarded_ip_config.value.header_name
                      fallback_behavior = ip_set_forwarded_ip_config.value.fallback_behavior
                      position          = ip_set_forwarded_ip_config.value.position
                    }
                  }
                }
              }
              dynamic "label_match_statement" {
                for_each = [for v in [try(not_statement.value.statement.label_match_statement, null)] : v if v != null]
                content {
                  scope = label_match_statement.value.scope
                  key   = label_match_statement.value.key
                }
              }
              dynamic "regex_match_statement" {
                for_each = [for v in [try(not_statement.value.statement.regex_match_statement, null)] : v if v != null]
                content {
                  regex_string = regex_match_statement.value.regex_string
                  field_to_match {
                    dynamic "uri_path" {
                      for_each = [for v in [try(regex_match_statement.value.field_to_match.uri_path, null)] : v if v != null]
                      content {}
                    }
                    dynamic "query_string" {
                      for_each = [for v in [try(regex_match_statement.value.field_to_match.query_string, null)] : v if v != null]
                      content {}
                    }
                    dynamic "method" {
                      for_each = [for v in [try(regex_match_statement.value.field_to_match.method, null)] : v if v != null]
                      content {}
                    }
                    dynamic "all_query_arguments" {
                      for_each = [for v in [try(regex_match_statement.value.field_to_match.all_query_arguments, null)] : v if v != null]
                      content {}
                    }
                    dynamic "single_header" {
                      for_each = [for v in [try(regex_match_statement.value.field_to_match.single_header, null)] : v if v != null]
                      content {
                        name = single_header.value.name
                      }
                    }
                    dynamic "single_query_argument" {
                      for_each = [for v in [try(regex_match_statement.value.field_to_match.single_query_argument, null)] : v if v != null]
                      content {
                        name = single_query_argument.value.name
                      }
                    }
                    dynamic "body" {
                      for_each = [for v in [try(regex_match_statement.value.field_to_match.body, null)] : v if v != null]
                      content {
                        oversize_handling = try(body.value.oversize_handling, "CONTINUE")
                      }
                    }
                    dynamic "json_body" {
                      for_each = [for v in [try(regex_match_statement.value.field_to_match.json_body, null)] : v if v != null]
                      content {
                        match_scope               = json_body.value.match_scope
                        invalid_fallback_behavior = try(json_body.value.invalid_fallback_behavior, "EVALUATE_AS_STRING")
                        oversize_handling         = try(json_body.value.oversize_handling, "CONTINUE")
                        match_pattern {
                          dynamic "all" {
                            for_each = [for v in [try(json_body.value.match_pattern.all, null)] : v if v != null]
                            content {}
                          }
                          included_paths = try(json_body.value.match_pattern.included_paths, null)
                        }
                      }
                    }
                    dynamic "cookies" {
                      for_each = [for v in [try(regex_match_statement.value.field_to_match.cookies, null)] : v if v != null]
                      content {
                        match_scope       = cookies.value.match_scope
                        oversize_handling = try(cookies.value.oversize_handling, "CONTINUE")
                        match_pattern {
                          dynamic "all" {
                            for_each = [for v in [try(cookies.value.match_pattern.all, null)] : v if v != null]
                            content {}
                          }
                          included_cookies = try(cookies.value.match_pattern.included_cookies, null)
                          excluded_cookies = try(cookies.value.match_pattern.excluded_cookies, null)
                        }
                      }
                    }
                    dynamic "headers" {
                      for_each = [for v in [try(regex_match_statement.value.field_to_match.headers, null)] : v if v != null]
                      content {
                        match_scope       = headers.value.match_scope
                        oversize_handling = try(headers.value.oversize_handling, "CONTINUE")
                        match_pattern {
                          dynamic "all" {
                            for_each = [for v in [try(headers.value.match_pattern.all, null)] : v if v != null]
                            content {}
                          }
                          included_headers = try(headers.value.match_pattern.included_headers, null)
                          excluded_headers = try(headers.value.match_pattern.excluded_headers, null)
                        }
                      }
                    }
                    dynamic "ja3_fingerprint" {
                      for_each = [for v in [try(regex_match_statement.value.field_to_match.ja3_fingerprint, null)] : v if v != null]
                      content {
                        fallback_behavior = ja3_fingerprint.value.fallback_behavior
                      }
                    }
                    dynamic "header_order" {
                      for_each = [for v in [try(regex_match_statement.value.field_to_match.header_order, null)] : v if v != null]
                      content {
                        oversize_handling = try(header_order.value.oversize_handling, "CONTINUE")
                      }
                    }
                  }
                  dynamic "text_transformation" {
                    for_each = try(regex_match_statement.value.text_transformation, [])
                    content {
                      priority = text_transformation.value.priority
                      type     = text_transformation.value.type
                    }
                  }
                }
              }
              dynamic "regex_pattern_set_reference_statement" {
                for_each = [for v in [try(not_statement.value.statement.regex_pattern_set_reference_statement, null)] : v if v != null]
                content {
                  arn = regex_pattern_set_reference_statement.value.arn
                  field_to_match {
                    dynamic "uri_path" {
                      for_each = [for v in [try(regex_pattern_set_reference_statement.value.field_to_match.uri_path, null)] : v if v != null]
                      content {}
                    }
                    dynamic "query_string" {
                      for_each = [for v in [try(regex_pattern_set_reference_statement.value.field_to_match.query_string, null)] : v if v != null]
                      content {}
                    }
                    dynamic "method" {
                      for_each = [for v in [try(regex_pattern_set_reference_statement.value.field_to_match.method, null)] : v if v != null]
                      content {}
                    }
                    dynamic "all_query_arguments" {
                      for_each = [for v in [try(regex_pattern_set_reference_statement.value.field_to_match.all_query_arguments, null)] : v if v != null]
                      content {}
                    }
                    dynamic "single_header" {
                      for_each = [for v in [try(regex_pattern_set_reference_statement.value.field_to_match.single_header, null)] : v if v != null]
                      content {
                        name = single_header.value.name
                      }
                    }
                    dynamic "single_query_argument" {
                      for_each = [for v in [try(regex_pattern_set_reference_statement.value.field_to_match.single_query_argument, null)] : v if v != null]
                      content {
                        name = single_query_argument.value.name
                      }
                    }
                    dynamic "body" {
                      for_each = [for v in [try(regex_pattern_set_reference_statement.value.field_to_match.body, null)] : v if v != null]
                      content {
                        oversize_handling = try(body.value.oversize_handling, "CONTINUE")
                      }
                    }
                    dynamic "json_body" {
                      for_each = [for v in [try(regex_pattern_set_reference_statement.value.field_to_match.json_body, null)] : v if v != null]
                      content {
                        match_scope               = json_body.value.match_scope
                        invalid_fallback_behavior = try(json_body.value.invalid_fallback_behavior, "EVALUATE_AS_STRING")
                        oversize_handling         = try(json_body.value.oversize_handling, "CONTINUE")
                        match_pattern {
                          dynamic "all" {
                            for_each = [for v in [try(json_body.value.match_pattern.all, null)] : v if v != null]
                            content {}
                          }
                          included_paths = try(json_body.value.match_pattern.included_paths, null)
                        }
                      }
                    }
                    dynamic "cookies" {
                      for_each = [for v in [try(regex_pattern_set_reference_statement.value.field_to_match.cookies, null)] : v if v != null]
                      content {
                        match_scope       = cookies.value.match_scope
                        oversize_handling = try(cookies.value.oversize_handling, "CONTINUE")
                        match_pattern {
                          dynamic "all" {
                            for_each = [for v in [try(cookies.value.match_pattern.all, null)] : v if v != null]
                            content {}
                          }
                          included_cookies = try(cookies.value.match_pattern.included_cookies, null)
                          excluded_cookies = try(cookies.value.match_pattern.excluded_cookies, null)
                        }
                      }
                    }
                    dynamic "headers" {
                      for_each = [for v in [try(regex_pattern_set_reference_statement.value.field_to_match.headers, null)] : v if v != null]
                      content {
                        match_scope       = headers.value.match_scope
                        oversize_handling = try(headers.value.oversize_handling, "CONTINUE")
                        match_pattern {
                          dynamic "all" {
                            for_each = [for v in [try(headers.value.match_pattern.all, null)] : v if v != null]
                            content {}
                          }
                          included_headers = try(headers.value.match_pattern.included_headers, null)
                          excluded_headers = try(headers.value.match_pattern.excluded_headers, null)
                        }
                      }
                    }
                    dynamic "ja3_fingerprint" {
                      for_each = [for v in [try(regex_pattern_set_reference_statement.value.field_to_match.ja3_fingerprint, null)] : v if v != null]
                      content {
                        fallback_behavior = ja3_fingerprint.value.fallback_behavior
                      }
                    }
                    dynamic "header_order" {
                      for_each = [for v in [try(regex_pattern_set_reference_statement.value.field_to_match.header_order, null)] : v if v != null]
                      content {
                        oversize_handling = try(header_order.value.oversize_handling, "CONTINUE")
                      }
                    }
                  }
                  dynamic "text_transformation" {
                    for_each = try(regex_pattern_set_reference_statement.value.text_transformation, [])
                    content {
                      priority = text_transformation.value.priority
                      type     = text_transformation.value.type
                    }
                  }
                }
              }
              dynamic "size_constraint_statement" {
                for_each = [for v in [try(not_statement.value.statement.size_constraint_statement, null)] : v if v != null]
                content {
                  comparison_operator = size_constraint_statement.value.comparison_operator
                  size                = size_constraint_statement.value.size
                  field_to_match {
                    dynamic "uri_path" {
                      for_each = [for v in [try(size_constraint_statement.value.field_to_match.uri_path, null)] : v if v != null]
                      content {}
                    }
                    dynamic "query_string" {
                      for_each = [for v in [try(size_constraint_statement.value.field_to_match.query_string, null)] : v if v != null]
                      content {}
                    }
                    dynamic "method" {
                      for_each = [for v in [try(size_constraint_statement.value.field_to_match.method, null)] : v if v != null]
                      content {}
                    }
                    dynamic "all_query_arguments" {
                      for_each = [for v in [try(size_constraint_statement.value.field_to_match.all_query_arguments, null)] : v if v != null]
                      content {}
                    }
                    dynamic "single_header" {
                      for_each = [for v in [try(size_constraint_statement.value.field_to_match.single_header, null)] : v if v != null]
                      content {
                        name = single_header.value.name
                      }
                    }
                    dynamic "single_query_argument" {
                      for_each = [for v in [try(size_constraint_statement.value.field_to_match.single_query_argument, null)] : v if v != null]
                      content {
                        name = single_query_argument.value.name
                      }
                    }
                    dynamic "body" {
                      for_each = [for v in [try(size_constraint_statement.value.field_to_match.body, null)] : v if v != null]
                      content {
                        oversize_handling = try(body.value.oversize_handling, "CONTINUE")
                      }
                    }
                    dynamic "json_body" {
                      for_each = [for v in [try(size_constraint_statement.value.field_to_match.json_body, null)] : v if v != null]
                      content {
                        match_scope               = json_body.value.match_scope
                        invalid_fallback_behavior = try(json_body.value.invalid_fallback_behavior, "EVALUATE_AS_STRING")
                        oversize_handling         = try(json_body.value.oversize_handling, "CONTINUE")
                        match_pattern {
                          dynamic "all" {
                            for_each = [for v in [try(json_body.value.match_pattern.all, null)] : v if v != null]
                            content {}
                          }
                          included_paths = try(json_body.value.match_pattern.included_paths, null)
                        }
                      }
                    }
                    dynamic "cookies" {
                      for_each = [for v in [try(size_constraint_statement.value.field_to_match.cookies, null)] : v if v != null]
                      content {
                        match_scope       = cookies.value.match_scope
                        oversize_handling = try(cookies.value.oversize_handling, "CONTINUE")
                        match_pattern {
                          dynamic "all" {
                            for_each = [for v in [try(cookies.value.match_pattern.all, null)] : v if v != null]
                            content {}
                          }
                          included_cookies = try(cookies.value.match_pattern.included_cookies, null)
                          excluded_cookies = try(cookies.value.match_pattern.excluded_cookies, null)
                        }
                      }
                    }
                    dynamic "headers" {
                      for_each = [for v in [try(size_constraint_statement.value.field_to_match.headers, null)] : v if v != null]
                      content {
                        match_scope       = headers.value.match_scope
                        oversize_handling = try(headers.value.oversize_handling, "CONTINUE")
                        match_pattern {
                          dynamic "all" {
                            for_each = [for v in [try(headers.value.match_pattern.all, null)] : v if v != null]
                            content {}
                          }
                          included_headers = try(headers.value.match_pattern.included_headers, null)
                          excluded_headers = try(headers.value.match_pattern.excluded_headers, null)
                        }
                      }
                    }
                    dynamic "ja3_fingerprint" {
                      for_each = [for v in [try(size_constraint_statement.value.field_to_match.ja3_fingerprint, null)] : v if v != null]
                      content {
                        fallback_behavior = ja3_fingerprint.value.fallback_behavior
                      }
                    }
                    dynamic "header_order" {
                      for_each = [for v in [try(size_constraint_statement.value.field_to_match.header_order, null)] : v if v != null]
                      content {
                        oversize_handling = try(header_order.value.oversize_handling, "CONTINUE")
                      }
                    }
                  }
                  dynamic "text_transformation" {
                    for_each = try(size_constraint_statement.value.text_transformation, [])
                    content {
                      priority = text_transformation.value.priority
                      type     = text_transformation.value.type
                    }
                  }
                }
              }
              dynamic "sqli_match_statement" {
                for_each = [for v in [try(not_statement.value.statement.sqli_match_statement, null)] : v if v != null]
                content {
                  field_to_match {
                    dynamic "uri_path" {
                      for_each = [for v in [try(sqli_match_statement.value.field_to_match.uri_path, null)] : v if v != null]
                      content {}
                    }
                    dynamic "query_string" {
                      for_each = [for v in [try(sqli_match_statement.value.field_to_match.query_string, null)] : v if v != null]
                      content {}
                    }
                    dynamic "method" {
                      for_each = [for v in [try(sqli_match_statement.value.field_to_match.method, null)] : v if v != null]
                      content {}
                    }
                    dynamic "all_query_arguments" {
                      for_each = [for v in [try(sqli_match_statement.value.field_to_match.all_query_arguments, null)] : v if v != null]
                      content {}
                    }
                    dynamic "single_header" {
                      for_each = [for v in [try(sqli_match_statement.value.field_to_match.single_header, null)] : v if v != null]
                      content {
                        name = single_header.value.name
                      }
                    }
                    dynamic "single_query_argument" {
                      for_each = [for v in [try(sqli_match_statement.value.field_to_match.single_query_argument, null)] : v if v != null]
                      content {
                        name = single_query_argument.value.name
                      }
                    }
                    dynamic "body" {
                      for_each = [for v in [try(sqli_match_statement.value.field_to_match.body, null)] : v if v != null]
                      content {
                        oversize_handling = try(body.value.oversize_handling, "CONTINUE")
                      }
                    }
                    dynamic "json_body" {
                      for_each = [for v in [try(sqli_match_statement.value.field_to_match.json_body, null)] : v if v != null]
                      content {
                        match_scope               = json_body.value.match_scope
                        invalid_fallback_behavior = try(json_body.value.invalid_fallback_behavior, "EVALUATE_AS_STRING")
                        oversize_handling         = try(json_body.value.oversize_handling, "CONTINUE")
                        match_pattern {
                          dynamic "all" {
                            for_each = [for v in [try(json_body.value.match_pattern.all, null)] : v if v != null]
                            content {}
                          }
                          included_paths = try(json_body.value.match_pattern.included_paths, null)
                        }
                      }
                    }
                    dynamic "cookies" {
                      for_each = [for v in [try(sqli_match_statement.value.field_to_match.cookies, null)] : v if v != null]
                      content {
                        match_scope       = cookies.value.match_scope
                        oversize_handling = try(cookies.value.oversize_handling, "CONTINUE")
                        match_pattern {
                          dynamic "all" {
                            for_each = [for v in [try(cookies.value.match_pattern.all, null)] : v if v != null]
                            content {}
                          }
                          included_cookies = try(cookies.value.match_pattern.included_cookies, null)
                          excluded_cookies = try(cookies.value.match_pattern.excluded_cookies, null)
                        }
                      }
                    }
                    dynamic "headers" {
                      for_each = [for v in [try(sqli_match_statement.value.field_to_match.headers, null)] : v if v != null]
                      content {
                        match_scope       = headers.value.match_scope
                        oversize_handling = try(headers.value.oversize_handling, "CONTINUE")
                        match_pattern {
                          dynamic "all" {
                            for_each = [for v in [try(headers.value.match_pattern.all, null)] : v if v != null]
                            content {}
                          }
                          included_headers = try(headers.value.match_pattern.included_headers, null)
                          excluded_headers = try(headers.value.match_pattern.excluded_headers, null)
                        }
                      }
                    }
                    dynamic "ja3_fingerprint" {
                      for_each = [for v in [try(sqli_match_statement.value.field_to_match.ja3_fingerprint, null)] : v if v != null]
                      content {
                        fallback_behavior = ja3_fingerprint.value.fallback_behavior
                      }
                    }
                    dynamic "header_order" {
                      for_each = [for v in [try(sqli_match_statement.value.field_to_match.header_order, null)] : v if v != null]
                      content {
                        oversize_handling = try(header_order.value.oversize_handling, "CONTINUE")
                      }
                    }
                  }
                  dynamic "text_transformation" {
                    for_each = try(sqli_match_statement.value.text_transformation, [])
                    content {
                      priority = text_transformation.value.priority
                      type     = text_transformation.value.type
                    }
                  }
                }
              }
              dynamic "xss_match_statement" {
                for_each = [for v in [try(not_statement.value.statement.xss_match_statement, null)] : v if v != null]
                content {
                  field_to_match {
                    dynamic "uri_path" {
                      for_each = [for v in [try(xss_match_statement.value.field_to_match.uri_path, null)] : v if v != null]
                      content {}
                    }
                    dynamic "query_string" {
                      for_each = [for v in [try(xss_match_statement.value.field_to_match.query_string, null)] : v if v != null]
                      content {}
                    }
                    dynamic "method" {
                      for_each = [for v in [try(xss_match_statement.value.field_to_match.method, null)] : v if v != null]
                      content {}
                    }
                    dynamic "all_query_arguments" {
                      for_each = [for v in [try(xss_match_statement.value.field_to_match.all_query_arguments, null)] : v if v != null]
                      content {}
                    }
                    dynamic "single_header" {
                      for_each = [for v in [try(xss_match_statement.value.field_to_match.single_header, null)] : v if v != null]
                      content {
                        name = single_header.value.name
                      }
                    }
                    dynamic "single_query_argument" {
                      for_each = [for v in [try(xss_match_statement.value.field_to_match.single_query_argument, null)] : v if v != null]
                      content {
                        name = single_query_argument.value.name
                      }
                    }
                    dynamic "body" {
                      for_each = [for v in [try(xss_match_statement.value.field_to_match.body, null)] : v if v != null]
                      content {
                        oversize_handling = try(body.value.oversize_handling, "CONTINUE")
                      }
                    }
                    dynamic "json_body" {
                      for_each = [for v in [try(xss_match_statement.value.field_to_match.json_body, null)] : v if v != null]
                      content {
                        match_scope               = json_body.value.match_scope
                        invalid_fallback_behavior = try(json_body.value.invalid_fallback_behavior, "EVALUATE_AS_STRING")
                        oversize_handling         = try(json_body.value.oversize_handling, "CONTINUE")
                        match_pattern {
                          dynamic "all" {
                            for_each = [for v in [try(json_body.value.match_pattern.all, null)] : v if v != null]
                            content {}
                          }
                          included_paths = try(json_body.value.match_pattern.included_paths, null)
                        }
                      }
                    }
                    dynamic "cookies" {
                      for_each = [for v in [try(xss_match_statement.value.field_to_match.cookies, null)] : v if v != null]
                      content {
                        match_scope       = cookies.value.match_scope
                        oversize_handling = try(cookies.value.oversize_handling, "CONTINUE")
                        match_pattern {
                          dynamic "all" {
                            for_each = [for v in [try(cookies.value.match_pattern.all, null)] : v if v != null]
                            content {}
                          }
                          included_cookies = try(cookies.value.match_pattern.included_cookies, null)
                          excluded_cookies = try(cookies.value.match_pattern.excluded_cookies, null)
                        }
                      }
                    }
                    dynamic "headers" {
                      for_each = [for v in [try(xss_match_statement.value.field_to_match.headers, null)] : v if v != null]
                      content {
                        match_scope       = headers.value.match_scope
                        oversize_handling = try(headers.value.oversize_handling, "CONTINUE")
                        match_pattern {
                          dynamic "all" {
                            for_each = [for v in [try(headers.value.match_pattern.all, null)] : v if v != null]
                            content {}
                          }
                          included_headers = try(headers.value.match_pattern.included_headers, null)
                          excluded_headers = try(headers.value.match_pattern.excluded_headers, null)
                        }
                      }
                    }
                    dynamic "ja3_fingerprint" {
                      for_each = [for v in [try(xss_match_statement.value.field_to_match.ja3_fingerprint, null)] : v if v != null]
                      content {
                        fallback_behavior = ja3_fingerprint.value.fallback_behavior
                      }
                    }
                    dynamic "header_order" {
                      for_each = [for v in [try(xss_match_statement.value.field_to_match.header_order, null)] : v if v != null]
                      content {
                        oversize_handling = try(header_order.value.oversize_handling, "CONTINUE")
                      }
                    }
                  }
                  dynamic "text_transformation" {
                    for_each = try(xss_match_statement.value.text_transformation, [])
                    content {
                      priority = text_transformation.value.priority
                      type     = text_transformation.value.type
                    }
                  }
                }
              }
              dynamic "and_statement" {
                for_each = [for v in [try(not_statement.value.statement.and_statement, null)] : v if v != null]
                content {
                  dynamic "statement" {
                    for_each = and_statement.value.statements
                    content {
                      dynamic "byte_match_statement" {
                        for_each = [for v in [try(statement.value.byte_match_statement, null)] : v if v != null]
                        content {
                          search_string         = byte_match_statement.value.search_string
                          positional_constraint = byte_match_statement.value.positional_constraint
                          field_to_match {
                            dynamic "uri_path" {
                              for_each = [for v in [try(byte_match_statement.value.field_to_match.uri_path, null)] : v if v != null]
                              content {}
                            }
                            dynamic "query_string" {
                              for_each = [for v in [try(byte_match_statement.value.field_to_match.query_string, null)] : v if v != null]
                              content {}
                            }
                            dynamic "method" {
                              for_each = [for v in [try(byte_match_statement.value.field_to_match.method, null)] : v if v != null]
                              content {}
                            }
                            dynamic "all_query_arguments" {
                              for_each = [for v in [try(byte_match_statement.value.field_to_match.all_query_arguments, null)] : v if v != null]
                              content {}
                            }
                            dynamic "single_header" {
                              for_each = [for v in [try(byte_match_statement.value.field_to_match.single_header, null)] : v if v != null]
                              content {
                                name = single_header.value.name
                              }
                            }
                            dynamic "single_query_argument" {
                              for_each = [for v in [try(byte_match_statement.value.field_to_match.single_query_argument, null)] : v if v != null]
                              content {
                                name = single_query_argument.value.name
                              }
                            }
                            dynamic "body" {
                              for_each = [for v in [try(byte_match_statement.value.field_to_match.body, null)] : v if v != null]
                              content {
                                oversize_handling = try(body.value.oversize_handling, "CONTINUE")
                              }
                            }
                            dynamic "json_body" {
                              for_each = [for v in [try(byte_match_statement.value.field_to_match.json_body, null)] : v if v != null]
                              content {
                                match_scope               = json_body.value.match_scope
                                invalid_fallback_behavior = try(json_body.value.invalid_fallback_behavior, "EVALUATE_AS_STRING")
                                oversize_handling         = try(json_body.value.oversize_handling, "CONTINUE")
                                match_pattern {
                                  dynamic "all" {
                                    for_each = [for v in [try(json_body.value.match_pattern.all, null)] : v if v != null]
                                    content {}
                                  }
                                  included_paths = try(json_body.value.match_pattern.included_paths, null)
                                }
                              }
                            }
                            dynamic "cookies" {
                              for_each = [for v in [try(byte_match_statement.value.field_to_match.cookies, null)] : v if v != null]
                              content {
                                match_scope       = cookies.value.match_scope
                                oversize_handling = try(cookies.value.oversize_handling, "CONTINUE")
                                match_pattern {
                                  dynamic "all" {
                                    for_each = [for v in [try(cookies.value.match_pattern.all, null)] : v if v != null]
                                    content {}
                                  }
                                  included_cookies = try(cookies.value.match_pattern.included_cookies, null)
                                  excluded_cookies = try(cookies.value.match_pattern.excluded_cookies, null)
                                }
                              }
                            }
                            dynamic "headers" {
                              for_each = [for v in [try(byte_match_statement.value.field_to_match.headers, null)] : v if v != null]
                              content {
                                match_scope       = headers.value.match_scope
                                oversize_handling = try(headers.value.oversize_handling, "CONTINUE")
                                match_pattern {
                                  dynamic "all" {
                                    for_each = [for v in [try(headers.value.match_pattern.all, null)] : v if v != null]
                                    content {}
                                  }
                                  included_headers = try(headers.value.match_pattern.included_headers, null)
                                  excluded_headers = try(headers.value.match_pattern.excluded_headers, null)
                                }
                              }
                            }
                            dynamic "ja3_fingerprint" {
                              for_each = [for v in [try(byte_match_statement.value.field_to_match.ja3_fingerprint, null)] : v if v != null]
                              content {
                                fallback_behavior = ja3_fingerprint.value.fallback_behavior
                              }
                            }
                            dynamic "header_order" {
                              for_each = [for v in [try(byte_match_statement.value.field_to_match.header_order, null)] : v if v != null]
                              content {
                                oversize_handling = try(header_order.value.oversize_handling, "CONTINUE")
                              }
                            }
                          }
                          dynamic "text_transformation" {
                            for_each = try(byte_match_statement.value.text_transformation, [])
                            content {
                              priority = text_transformation.value.priority
                              type     = text_transformation.value.type
                            }
                          }
                        }
                      }
                      dynamic "geo_match_statement" {
                        for_each = [for v in [try(statement.value.geo_match_statement, null)] : v if v != null]
                        content {
                          country_codes = geo_match_statement.value.country_codes
                          dynamic "forwarded_ip_config" {
                            for_each = [for v in [try(geo_match_statement.value.forwarded_ip_config, null)] : v if v != null]
                            content {
                              header_name       = forwarded_ip_config.value.header_name
                              fallback_behavior = forwarded_ip_config.value.fallback_behavior
                            }
                          }
                        }
                      }
                      dynamic "ip_set_reference_statement" {
                        for_each = [for v in [try(statement.value.ip_set_reference_statement, null)] : v if v != null]
                        content {
                          arn = ip_set_reference_statement.value.arn
                          dynamic "ip_set_forwarded_ip_config" {
                            for_each = [for v in [try(ip_set_reference_statement.value.ip_set_forwarded_ip_config, null)] : v if v != null]
                            content {
                              header_name       = ip_set_forwarded_ip_config.value.header_name
                              fallback_behavior = ip_set_forwarded_ip_config.value.fallback_behavior
                              position          = ip_set_forwarded_ip_config.value.position
                            }
                          }
                        }
                      }
                      dynamic "label_match_statement" {
                        for_each = [for v in [try(statement.value.label_match_statement, null)] : v if v != null]
                        content {
                          scope = label_match_statement.value.scope
                          key   = label_match_statement.value.key
                        }
                      }
                    }
                  }
                }
              }
              dynamic "or_statement" {
                for_each = [for v in [try(not_statement.value.statement.or_statement, null)] : v if v != null]
                content {
                  dynamic "statement" {
                    for_each = or_statement.value.statements
                    content {
                      dynamic "byte_match_statement" {
                        for_each = [for v in [try(statement.value.byte_match_statement, null)] : v if v != null]
                        content {
                          search_string         = byte_match_statement.value.search_string
                          positional_constraint = byte_match_statement.value.positional_constraint
                          field_to_match {
                            dynamic "uri_path" {
                              for_each = [for v in [try(byte_match_statement.value.field_to_match.uri_path, null)] : v if v != null]
                              content {}
                            }
                            dynamic "query_string" {
                              for_each = [for v in [try(byte_match_statement.value.field_to_match.query_string, null)] : v if v != null]
                              content {}
                            }
                            dynamic "method" {
                              for_each = [for v in [try(byte_match_statement.value.field_to_match.method, null)] : v if v != null]
                              content {}
                            }
                            dynamic "all_query_arguments" {
                              for_each = [for v in [try(byte_match_statement.value.field_to_match.all_query_arguments, null)] : v if v != null]
                              content {}
                            }
                            dynamic "single_header" {
                              for_each = [for v in [try(byte_match_statement.value.field_to_match.single_header, null)] : v if v != null]
                              content {
                                name = single_header.value.name
                              }
                            }
                            dynamic "single_query_argument" {
                              for_each = [for v in [try(byte_match_statement.value.field_to_match.single_query_argument, null)] : v if v != null]
                              content {
                                name = single_query_argument.value.name
                              }
                            }
                            dynamic "body" {
                              for_each = [for v in [try(byte_match_statement.value.field_to_match.body, null)] : v if v != null]
                              content {
                                oversize_handling = try(body.value.oversize_handling, "CONTINUE")
                              }
                            }
                            dynamic "json_body" {
                              for_each = [for v in [try(byte_match_statement.value.field_to_match.json_body, null)] : v if v != null]
                              content {
                                match_scope               = json_body.value.match_scope
                                invalid_fallback_behavior = try(json_body.value.invalid_fallback_behavior, "EVALUATE_AS_STRING")
                                oversize_handling         = try(json_body.value.oversize_handling, "CONTINUE")
                                match_pattern {
                                  dynamic "all" {
                                    for_each = [for v in [try(json_body.value.match_pattern.all, null)] : v if v != null]
                                    content {}
                                  }
                                  included_paths = try(json_body.value.match_pattern.included_paths, null)
                                }
                              }
                            }
                            dynamic "cookies" {
                              for_each = [for v in [try(byte_match_statement.value.field_to_match.cookies, null)] : v if v != null]
                              content {
                                match_scope       = cookies.value.match_scope
                                oversize_handling = try(cookies.value.oversize_handling, "CONTINUE")
                                match_pattern {
                                  dynamic "all" {
                                    for_each = [for v in [try(cookies.value.match_pattern.all, null)] : v if v != null]
                                    content {}
                                  }
                                  included_cookies = try(cookies.value.match_pattern.included_cookies, null)
                                  excluded_cookies = try(cookies.value.match_pattern.excluded_cookies, null)
                                }
                              }
                            }
                            dynamic "headers" {
                              for_each = [for v in [try(byte_match_statement.value.field_to_match.headers, null)] : v if v != null]
                              content {
                                match_scope       = headers.value.match_scope
                                oversize_handling = try(headers.value.oversize_handling, "CONTINUE")
                                match_pattern {
                                  dynamic "all" {
                                    for_each = [for v in [try(headers.value.match_pattern.all, null)] : v if v != null]
                                    content {}
                                  }
                                  included_headers = try(headers.value.match_pattern.included_headers, null)
                                  excluded_headers = try(headers.value.match_pattern.excluded_headers, null)
                                }
                              }
                            }
                            dynamic "ja3_fingerprint" {
                              for_each = [for v in [try(byte_match_statement.value.field_to_match.ja3_fingerprint, null)] : v if v != null]
                              content {
                                fallback_behavior = ja3_fingerprint.value.fallback_behavior
                              }
                            }
                            dynamic "header_order" {
                              for_each = [for v in [try(byte_match_statement.value.field_to_match.header_order, null)] : v if v != null]
                              content {
                                oversize_handling = try(header_order.value.oversize_handling, "CONTINUE")
                              }
                            }
                          }
                          dynamic "text_transformation" {
                            for_each = try(byte_match_statement.value.text_transformation, [])
                            content {
                              priority = text_transformation.value.priority
                              type     = text_transformation.value.type
                            }
                          }
                        }
                      }
                      dynamic "geo_match_statement" {
                        for_each = [for v in [try(statement.value.geo_match_statement, null)] : v if v != null]
                        content {
                          country_codes = geo_match_statement.value.country_codes
                          dynamic "forwarded_ip_config" {
                            for_each = [for v in [try(geo_match_statement.value.forwarded_ip_config, null)] : v if v != null]
                            content {
                              header_name       = forwarded_ip_config.value.header_name
                              fallback_behavior = forwarded_ip_config.value.fallback_behavior
                            }
                          }
                        }
                      }
                      dynamic "ip_set_reference_statement" {
                        for_each = [for v in [try(statement.value.ip_set_reference_statement, null)] : v if v != null]
                        content {
                          arn = ip_set_reference_statement.value.arn
                          dynamic "ip_set_forwarded_ip_config" {
                            for_each = [for v in [try(ip_set_reference_statement.value.ip_set_forwarded_ip_config, null)] : v if v != null]
                            content {
                              header_name       = ip_set_forwarded_ip_config.value.header_name
                              fallback_behavior = ip_set_forwarded_ip_config.value.fallback_behavior
                              position          = ip_set_forwarded_ip_config.value.position
                            }
                          }
                        }
                      }
                      dynamic "label_match_statement" {
                        for_each = [for v in [try(statement.value.label_match_statement, null)] : v if v != null]
                        content {
                          scope = label_match_statement.value.scope
                          key   = label_match_statement.value.key
                        }
                      }
                    }
                  }
                }
              }
              dynamic "not_statement" {
                for_each = [for v in [try(not_statement.value.statement.not_statement, null)] : v if v != null]
                content {
                  statement {
                    dynamic "byte_match_statement" {
                      for_each = [for v in [try(not_statement.value.statement.byte_match_statement, null)] : v if v != null]
                      content {
                        search_string         = byte_match_statement.value.search_string
                        positional_constraint = byte_match_statement.value.positional_constraint
                        field_to_match {
                          dynamic "uri_path" {
                            for_each = [for v in [try(byte_match_statement.value.field_to_match.uri_path, null)] : v if v != null]
                            content {}
                          }
                          dynamic "query_string" {
                            for_each = [for v in [try(byte_match_statement.value.field_to_match.query_string, null)] : v if v != null]
                            content {}
                          }
                          dynamic "method" {
                            for_each = [for v in [try(byte_match_statement.value.field_to_match.method, null)] : v if v != null]
                            content {}
                          }
                          dynamic "all_query_arguments" {
                            for_each = [for v in [try(byte_match_statement.value.field_to_match.all_query_arguments, null)] : v if v != null]
                            content {}
                          }
                          dynamic "single_header" {
                            for_each = [for v in [try(byte_match_statement.value.field_to_match.single_header, null)] : v if v != null]
                            content {
                              name = single_header.value.name
                            }
                          }
                          dynamic "single_query_argument" {
                            for_each = [for v in [try(byte_match_statement.value.field_to_match.single_query_argument, null)] : v if v != null]
                            content {
                              name = single_query_argument.value.name
                            }
                          }
                          dynamic "body" {
                            for_each = [for v in [try(byte_match_statement.value.field_to_match.body, null)] : v if v != null]
                            content {
                              oversize_handling = try(body.value.oversize_handling, "CONTINUE")
                            }
                          }
                          dynamic "json_body" {
                            for_each = [for v in [try(byte_match_statement.value.field_to_match.json_body, null)] : v if v != null]
                            content {
                              match_scope               = json_body.value.match_scope
                              invalid_fallback_behavior = try(json_body.value.invalid_fallback_behavior, "EVALUATE_AS_STRING")
                              oversize_handling         = try(json_body.value.oversize_handling, "CONTINUE")
                              match_pattern {
                                dynamic "all" {
                                  for_each = [for v in [try(json_body.value.match_pattern.all, null)] : v if v != null]
                                  content {}
                                }
                                included_paths = try(json_body.value.match_pattern.included_paths, null)
                              }
                            }
                          }
                          dynamic "cookies" {
                            for_each = [for v in [try(byte_match_statement.value.field_to_match.cookies, null)] : v if v != null]
                            content {
                              match_scope       = cookies.value.match_scope
                              oversize_handling = try(cookies.value.oversize_handling, "CONTINUE")
                              match_pattern {
                                dynamic "all" {
                                  for_each = [for v in [try(cookies.value.match_pattern.all, null)] : v if v != null]
                                  content {}
                                }
                                included_cookies = try(cookies.value.match_pattern.included_cookies, null)
                                excluded_cookies = try(cookies.value.match_pattern.excluded_cookies, null)
                              }
                            }
                          }
                          dynamic "headers" {
                            for_each = [for v in [try(byte_match_statement.value.field_to_match.headers, null)] : v if v != null]
                            content {
                              match_scope       = headers.value.match_scope
                              oversize_handling = try(headers.value.oversize_handling, "CONTINUE")
                              match_pattern {
                                dynamic "all" {
                                  for_each = [for v in [try(headers.value.match_pattern.all, null)] : v if v != null]
                                  content {}
                                }
                                included_headers = try(headers.value.match_pattern.included_headers, null)
                                excluded_headers = try(headers.value.match_pattern.excluded_headers, null)
                              }
                            }
                          }
                          dynamic "ja3_fingerprint" {
                            for_each = [for v in [try(byte_match_statement.value.field_to_match.ja3_fingerprint, null)] : v if v != null]
                            content {
                              fallback_behavior = ja3_fingerprint.value.fallback_behavior
                            }
                          }
                          dynamic "header_order" {
                            for_each = [for v in [try(byte_match_statement.value.field_to_match.header_order, null)] : v if v != null]
                            content {
                              oversize_handling = try(header_order.value.oversize_handling, "CONTINUE")
                            }
                          }
                        }
                        dynamic "text_transformation" {
                          for_each = try(byte_match_statement.value.text_transformation, [])
                          content {
                            priority = text_transformation.value.priority
                            type     = text_transformation.value.type
                          }
                        }
                      }
                    }
                    dynamic "geo_match_statement" {
                      for_each = [for v in [try(not_statement.value.statement.geo_match_statement, null)] : v if v != null]
                      content {
                        country_codes = geo_match_statement.value.country_codes
                        dynamic "forwarded_ip_config" {
                          for_each = [for v in [try(geo_match_statement.value.forwarded_ip_config, null)] : v if v != null]
                          content {
                            header_name       = forwarded_ip_config.value.header_name
                            fallback_behavior = forwarded_ip_config.value.fallback_behavior
                          }
                        }
                      }
                    }
                    dynamic "ip_set_reference_statement" {
                      for_each = [for v in [try(not_statement.value.statement.ip_set_reference_statement, null)] : v if v != null]
                      content {
                        arn = ip_set_reference_statement.value.arn
                        dynamic "ip_set_forwarded_ip_config" {
                          for_each = [for v in [try(ip_set_reference_statement.value.ip_set_forwarded_ip_config, null)] : v if v != null]
                          content {
                            header_name       = ip_set_forwarded_ip_config.value.header_name
                            fallback_behavior = ip_set_forwarded_ip_config.value.fallback_behavior
                            position          = ip_set_forwarded_ip_config.value.position
                          }
                        }
                      }
                    }
                    dynamic "label_match_statement" {
                      for_each = [for v in [try(not_statement.value.statement.label_match_statement, null)] : v if v != null]
                      content {
                        scope = label_match_statement.value.scope
                        key   = label_match_statement.value.key
                      }
                    }
                  }
                }
              }
            }
          }
        }
      }
    }
  }

  lifecycle {
    precondition {
      condition     = length(distinct(local.rule_names)) == length(local.rule_names)
      error_message = "Two WAF rules share a name. Names must be unique across aws_managed_waf_rule_groups, custom_managed_waf_rule_groups, custom_rules and rate_limit_rules."
    }
    precondition {
      condition     = length(distinct(local.rule_priorities)) == length(local.rule_priorities)
      error_message = "Two WAF rules share a priority. Priorities must be unique across aws_managed_waf_rule_groups, custom_managed_waf_rule_groups, custom_rules and rate_limit_rules."
    }
    precondition {
      condition     = length(local.invalid_statements) == 0
      error_message = "A custom rule statement holds no statement key, more than one, or one its nesting level does not accept. See the grammar in examples/custom-rules.tfvars. Offending statements: ${jsonencode(local.invalid_statements)}"
    }
  }
}
