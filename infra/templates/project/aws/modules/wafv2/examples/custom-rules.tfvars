# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# Example rule inputs for the WAF module, written as root tfvars. At the root, the module's
# `custom_rules` input is `waf_custom_rules` and `rate_limit_rules` is `waf_rate_limit_rules`.
# The same rules go to both Web ACLs (regional and CloudFront), so names and priorities share one
# space across all four rule inputs; the module refuses a repeated name or priority at plan time.
#
# A custom rule:
#
#   name               rule name, also its metric name unless visibility_config says otherwise
#   priority           evaluation order, lowest first
#   action             allow | block | count | captcha | challenge
#   visibility_config  optional: cloudwatch_metrics_enabled, sampled_requests_enabled, metric_name
#   statement          an object holding exactly ONE statement key
#
# Statement keys, by nesting level:
#
#   level 0 (a rule's statement)
#     any match statement, rate_based_statement, and_statement, or_statement, not_statement
#   level 1 (an and/or member, under `statements`; a not's `statement`; a `scope_down_statement`)
#     any match statement, and_statement, or_statement, not_statement
#   level 2 (a member of a level-1 and/or/not)
#     byte_match_statement, geo_match_statement, ip_set_reference_statement, label_match_statement
#
# Match statements and their fields (optional ones are marked):
#
#   byte_match_statement                   search_string, positional_constraint, field_to_match, text_transformation
#   geo_match_statement                    country_codes, forwarded_ip_config (optional)
#   ip_set_reference_statement             arn, ip_set_forwarded_ip_config (optional)
#   label_match_statement                  scope, key
#   regex_match_statement                  regex_string, field_to_match, text_transformation
#   regex_pattern_set_reference_statement  arn, field_to_match, text_transformation
#   size_constraint_statement              comparison_operator, size, field_to_match, text_transformation
#   sqli_match_statement                   field_to_match, text_transformation
#   xss_match_statement                    field_to_match, text_transformation
#
# `text_transformation` is a list of { priority, type }. `field_to_match` holds exactly one of:
# uri_path, query_string, method, all_query_arguments (each `{}`); single_header,
# single_query_argument ({ name }); body ({ oversize_handling = "CONTINUE" by default});
# json_body ({ match_scope, match_pattern = { all = {} or included_paths }, ... });
# cookies and headers ({ match_scope, match_pattern = { all = {} or included_/excluded_ lists } });
# ja3_fingerprint ({ fallback_behavior }); header_order ({}).
#
# rate_based_statement: limit; aggregate_key_type (default "IP"); evaluation_window_sec (default
# 300); forwarded_ip_config (optional); scope_down_statement (optional, a level-1 statement).

waf_custom_rules = [
  {
    name     = "block-admin-from-outside"
    priority = 100
    action   = "block"
    statement = {
      and_statement = {
        statements = [
          {
            byte_match_statement = {
              search_string         = "/admin"
              positional_constraint = "STARTS_WITH"
              field_to_match        = { uri_path = {} }
              text_transformation   = [{ priority = 0, type = "LOWERCASE" }]
            }
          },
          {
            not_statement = {
              statement = {
                ip_set_reference_statement = {
                  arn = "arn:aws:wafv2:eu-central-1:111122223333:regional/ipset/office/00000000-0000-0000-0000-000000000000"
                }
              }
            }
          },
        ]
      }
    }
  },
  {
    name     = "login-rate-limit"
    priority = 110
    action   = "block"
    statement = {
      rate_based_statement = {
        limit                 = 100
        evaluation_window_sec = 60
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
    name     = "sqli-in-query"
    priority = 120
    action   = "block"
    visibility_config = {
      metric_name = "sqli"
    }
    statement = {
      sqli_match_statement = {
        field_to_match      = { query_string = {} }
        text_transformation = [{ priority = 0, type = "URL_DECODE" }, { priority = 1, type = "HTML_ENTITY_DECODE" }]
      }
    }
  },
  {
    name     = "count-oversized-bodies"
    priority = 130
    action   = "count"
    statement = {
      size_constraint_statement = {
        comparison_operator = "GT"
        size                = 8192
        field_to_match      = { body = {} }
        text_transformation = [{ priority = 0, type = "NONE" }]
      }
    }
  },
]

waf_rate_limit_rules = [
  { name = "per-ip", priority = 200, limit = 2000 },
]
