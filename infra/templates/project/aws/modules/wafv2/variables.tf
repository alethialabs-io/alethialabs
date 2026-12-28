# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only

variable "pid" {
  type        = string
  default     = null
  description = "Accepted for compatibility with existing callers and not used by any resource. The Web ACL and its log resources are named from `project`, `env` and `waf_attachment_type`."
}

variable "project" {
  type        = string
  description = "Project name, the first part of every name this module creates, for example `demo` in `demo-production-application-security`."

  validation {
    condition     = trimspace(var.project) != ""
    error_message = "project must not be empty: it is the first part of the Web ACL name."
  }
}

variable "env" {
  type        = string
  description = "Environment name, the second part of every name this module creates, for example `production`."

  validation {
    condition     = trimspace(var.env) != ""
    error_message = "env must not be empty: it is the second part of the Web ACL name."
  }
}

variable "aws_region" {
  type        = string
  default     = null
  description = "Accepted for compatibility with existing callers. The log resource policy names the region of the provider this module runs with, which is the region its log group lives in: `us-east-1` for a CLOUDFRONT Web ACL."
}

variable "waf_attachment_type" {
  type        = string
  description = "What the Web ACL is meant for, the third part of every name, for example `application` (a load balancer) or `cloudfront`."

  validation {
    condition     = trimspace(var.waf_attachment_type) != ""
    error_message = "waf_attachment_type must not be empty: it is the third part of the Web ACL name."
  }
}

variable "waf_enabled" {
  type        = bool
  description = "Create the Web ACL. With false the module creates nothing and both outputs are null."
}

variable "web_acl_scope" {
  type        = string
  description = "`REGIONAL` for a Web ACL a load balancer can use, or `CLOUDFRONT` for one a CloudFront distribution can use. A CLOUDFRONT Web ACL must be created through a provider in `us-east-1`."

  validation {
    condition     = contains(["REGIONAL", "CLOUDFRONT"], var.web_acl_scope)
    error_message = "web_acl_scope must be REGIONAL or CLOUDFRONT."
  }
}

variable "web_acl_cloudwatch_enabled" {
  type        = bool
  default     = true
  description = "Send CloudWatch metrics for the Web ACL and for every rule. A custom rule may override it in its own `visibility_config`."
}

variable "sampled_requests_enabled" {
  type        = bool
  default     = true
  description = "Keep samples of the requests the Web ACL and each rule inspect. A custom rule may override it in its own `visibility_config`."
}

variable "aws_waf_logging_enabled" {
  type        = bool
  default     = true
  description = "Send the Web ACL's traffic logs to a CloudWatch log group. Creates the log group, the logging configuration and the resource policy that lets the log delivery service write to the group. Has no effect while waf_enabled is false."
}

variable "waf_log_retention_days" {
  type        = number
  default     = 365
  description = "Days the log group keeps Web ACL logs. Must be a retention period CloudWatch Logs accepts, for example 30, 90 or 365."
}

variable "waf_default_action" {
  type        = string
  default     = "allow"
  description = "What the Web ACL does with a request no rule matched: `allow` or `block`."

  validation {
    condition     = contains(["allow", "block"], var.waf_default_action)
    error_message = "waf_default_action must be allow or block."
  }
}

variable "aws_managed_waf_rule_groups" {
  type = list(object({
    name                    = string
    priority                = number
    action                  = string
    rules_override_to_count = optional(list(string), [])
    inspection_level        = optional(string, "COMMON")
  }))
  default     = []
  description = <<-EOT
    AWS managed rule groups, one rule each. `name` is the group's name (vendor AWS), for example
    `AWSManagedRulesCommonRuleSet`, and is also the rule's name and metric name. `action` is `none`
    (keep the group's own actions) or `count` (count every match instead). Each name in
    `rules_override_to_count` overrides that one rule inside the group to count.
    `inspection_level` (`COMMON` or `TARGETED`) applies only to `AWSManagedRulesBotControlRuleSet`,
    which is always configured with machine-learning detection on.
  EOT

  validation {
    condition     = alltrue([for g in var.aws_managed_waf_rule_groups : contains(["none", "count"], g.action)])
    error_message = "Each aws_managed_waf_rule_groups entry needs action none or count."
  }

  validation {
    condition     = alltrue([for g in var.aws_managed_waf_rule_groups : contains(["COMMON", "TARGETED"], g.inspection_level)])
    error_message = "inspection_level must be COMMON or TARGETED."
  }
}

variable "custom_managed_waf_rule_groups" {
  type = list(object({
    name                    = string
    priority                = number
    action                  = string
    rule_group_arn          = string
    rules_override_to_count = optional(list(string), [])
  }))
  default     = []
  description = <<-EOT
    Your own WAF rule groups, referenced by ARN, one rule each. A group's ARN says its scope: a
    `:regional/` ARN is used only by a REGIONAL Web ACL and a `:global/` ARN only by a CLOUDFRONT
    one, so one list can serve both Web ACLs and each takes the entries of its own scope. `action`
    is `none` or `count`, as for AWS managed groups, and each name in `rules_override_to_count`
    overrides that rule inside the group to count.
  EOT

  validation {
    condition     = alltrue([for g in var.custom_managed_waf_rule_groups : contains(["none", "count"], g.action)])
    error_message = "Each custom_managed_waf_rule_groups entry needs action none or count."
  }

  validation {
    condition     = alltrue([for g in var.custom_managed_waf_rule_groups : strcontains(g.rule_group_arn, ":regional/") || strcontains(g.rule_group_arn, ":global/")])
    error_message = "Each custom_managed_waf_rule_groups rule_group_arn must be a WAFv2 rule group ARN containing :regional/ or :global/."
  }
}

variable "rate_limit_rules" {
  type = list(object({
    name                  = string
    priority              = number
    limit                 = number
    action                = optional(string, "block")
    aggregate_key_type    = optional(string, "IP")
    evaluation_window_sec = optional(number)
  }))
  default     = []
  description = "Rate-based rules in a short form, one rule each: at most `limit` requests per key over the window, aggregated by `aggregate_key_type`. An unset `evaluation_window_sec` leaves WAF's own 300-second window. A rate limit with a scope-down statement belongs in custom_rules."

  validation {
    condition     = alltrue([for r in var.rate_limit_rules : contains(["allow", "block", "count", "captcha", "challenge"], r.action)])
    error_message = "Each rate_limit_rules entry needs action allow, block, count, captcha or challenge."
  }
}

variable "custom_rules" {
  type        = any
  default     = []
  description = <<-EOT
    Custom rules, each an object with `name`, `priority`, `action` (allow, block, count, captcha or
    challenge), an optional `visibility_config` and a `statement` tree. A `statement` holds exactly
    one statement key. The grammar, with examples, is in examples/custom-rules.tfvars. Typed `any`
    because rules with different statements have different shapes.
  EOT

  validation {
    condition     = alltrue([for r in var.custom_rules : contains(["allow", "block", "count", "captcha", "challenge"], try(r.action, ""))])
    error_message = "Each custom_rules entry needs action allow, block, count, captcha or challenge."
  }

  validation {
    condition     = alltrue([for r in var.custom_rules : can(tostring(r.name)) && can(tonumber(r.priority)) && can(keys(r.statement))])
    error_message = "Each custom_rules entry needs a name, a priority and a statement object."
  }
}
