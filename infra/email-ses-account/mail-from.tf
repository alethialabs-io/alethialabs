# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# The custom MAIL FROM domain: `bounce.<domain>`, so SPF aligns with the From domain as well as DKIM.
#
# With the default MAIL FROM, the envelope sender is on amazonses.com, so SPF passes for amazonses.com
# and DMARC passes on DKIM alignment alone. With this resource the envelope sender is on
# bounce.<domain>, which is a subdomain of the From domain, so SPF aligns too (relaxed alignment, the
# DMARC default). Two aligned results mean a DKIM failure on one message (a forwarder that rewrites the
# body, a key rotation) no longer fails DMARC on its own, and that is what makes `p=reject` safe.
#
# This manages only the MAIL FROM ATTRIBUTES of the identity. The identity itself is still read, not
# managed (identity.tf): this resource does not touch DKIM, and destroying it only returns the
# identity to the default MAIL FROM.
#
# ORDER: publish the two DNS records in `mail_from_dns_records` at Cloudflare FIRST, then apply
# (README, "10. Custom MAIL FROM and the DMARC ramp"). `behavior_on_mx_failure = "USE_DEFAULT_VALUE"`
# makes the order safe, not just preferred: until SES has found the MX record, and whenever it later
# cannot, SES sends with the default amazonses.com MAIL FROM, which is exactly today's behaviour.
# `REJECT_MESSAGE` would refuse every send, sign-in codes included, for as long as the MX record was
# missing.

locals {
  # A subdomain used ONLY as the envelope sender. It must not be used to send or receive mail, and it
  # must not be the apex, whose MX is Cloudflare Email Routing's.
  mail_from_domain = "bounce.${var.domain}"
}

resource "aws_sesv2_email_identity_mail_from_attributes" "domain" {
  email_identity         = data.aws_sesv2_email_identity.domain.email_identity
  mail_from_domain       = local.mail_from_domain
  behavior_on_mx_failure = "USE_DEFAULT_VALUE"
}

output "mail_from_dns_records" {
  description = "The two records to publish at Cloudflare (DNS only, not proxied) BEFORE the apply that creates the MAIL FROM attributes. The values are SES's fixed ones for the region (Amazon SES Developer Guide, \"Using a custom MAIL FROM domain\")."
  value = {
    mx = {
      type     = "MX"
      name     = local.mail_from_domain
      priority = 10
      content  = "feedback-smtp.${var.email_region}.amazonses.com"
    }
    spf = {
      type    = "TXT"
      name    = local.mail_from_domain
      content = "v=spf1 include:amazonses.com ~all"
    }
  }
}
