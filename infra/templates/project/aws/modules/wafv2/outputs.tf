# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only

output "webacl_arn" {
  description = "ARN of the Web ACL, or null when waf_enabled is false. Never an empty string: the root passes it to a load balancer ingress annotation only when it is set."
  value       = one(aws_wafv2_web_acl.wafv2_web_acl[*].arn)
}

output "webacl_id" {
  description = "Id of the Web ACL, or null when waf_enabled is false."
  value       = one(aws_wafv2_web_acl.wafv2_web_acl[*].id)
}
