# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only

# A wildcard certificate for the main domain, validated by DNS in the template's own zone when it
# creates one, otherwise in the caller's zone. Only with native DNS.
module "acm" {
  count  = var.acm_certificate_enable && var.dns_provider == "native" ? 1 : 0
  source = "./modules/acm"

  domain_name = "*.${var.dns_main_domain}"
  r53_zone_id = try(module.route53[0].zone_id, null) != null ? module.route53[0].zone_id : var.dns_hosted_zone
}
