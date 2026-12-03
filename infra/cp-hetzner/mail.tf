# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# Company mail for the alethialabs.io APEX — Google Workspace (#7261, MAIL-S3).
#
# Moved from Cloudflare Email Routing to Google Workspace on 2026-11-22, by hand in the two
# dashboards. This file is the IaC catching up: the four apex records Workspace needs are declared
# here and were ADOPTED by import, not created (the import blocks ran in the main apply of
# 2026-12-03, run 47118922531, and were then deleted). The apex addresses the product prints
# (support@, sales@, legal@, privacy@, security@, feedback@, dmarc@) are aliases of one Workspace
# user; Google rejects unknown local-parts (no catch-all). None of that alias set lives in DNS, so
# none of it is declared here — it is Workspace admin configuration.
#
# WHAT THIS DOES NOT TOUCH. AWS SES sends from its own Easy DKIM selectors, and reads nothing from the
# apex MX or SPF. Its DKIM records are owned by the SES stacks. _dmarc is not declared here either
# (unchanged by the move, and not part of #7261's scope).
#
# THE ONE SES PIECE THAT IS HERE: the custom MAIL FROM's two records on bounce.alethialabs.io (#8566,
# at the end of the records below). The SES side of it (the MAIL FROM attribute on the identity) is
# in the ops repo (#7248).
#
# EMAIL ROUTING IS DISABLED, and this stack keeps it that way by not declaring it. Cloudflare Email
# Routing for the zone was disabled out of band on 2026-11-22 (21:59Z). While it was enabled,
# Cloudflare kept its own locked route{1,2,3}.mx.cloudflare.net records on the apex and refused to add
# any other MX, and a routing re-sync put those records back after they had been removed by hand.
# Nothing in this stack declares cloudflare_email_routing_settings (whose create is the API call that
# ENABLES routing), a routing rule, a catch-all or a destination address. WHAT ENFORCES THAT is only
# this absence and review: `tofu validate` accepts a cloudflare_email_routing_settings declared here.
# Do not add one for this zone — inbound to the console uses an ordinary MX on a subdomain that
# points at SES (inbound-mail.tf, #7249), which needs no Email Routing at all.
#
# DISABLED IS NOT EMPTY. Read on 2026-12-03 (#4374): the zone's routing reports enabled=false,
# status "unconfigured", but the account still holds the old rule objects — one rule per address,
# an enabled drop catch-all and the destination addresses. They are inert only because routing is
# off. Re-enabling routing for the zone, for any reason, re-arms them; delete them in the dashboard
# first. None of them is in this stack's state, and none is declared.

# THE APEX NAME IS THE ZONE NAME, NOT "@". These records are imported, and the provider's importer
# (cloudflare v4.52, resourceCloudflareRecordImport) stores `name` as the API's FQDN with
# ".<zone>" trimmed — which leaves an apex record as "alethialabs.io", not "@". `name` is ForceNew
# with no diff suppression, so "@" here planned all three apex records as destroy-and-recreate
# (a real plan against prod state, 2026-11-23): a window with no apex MX. var.domain is the zone
# name (the tunnel ingress in main.tf uses it as the apex hostname too). The apex CNAME in main.tf
# keeps "@" because the provider CREATED it, so "@" is what its state holds.

# MX 1 smtp.google.com — Google's single-host MX for Workspace (the 5-host aspmx set is legacy).
resource "cloudflare_record" "mail_mx_google" {
  zone_id  = var.cloudflare_zone_id
  name     = var.domain
  type     = "MX"
  content  = "smtp.google.com"
  priority = 1
  ttl      = 1
}

# SPF — Google only. SES does not need an include here: its MAIL FROM is bounce.alethialabs.io (or
# amazonses.com when that MX fails to resolve), so SPF is evaluated against that name, never the
# apex. Adding _spf.mx.cloudflare.net back would re-authorise the retired forwarder.
#
# Cloudflare stores TXT content quoted, and these values are written exactly as the API returns
# them (GET /zones/{zone_id}/dns_records, 2026-11-22; compared byte for byte).
resource "cloudflare_record" "mail_spf" {
  zone_id = var.cloudflare_zone_id
  name    = var.domain
  type    = "TXT"
  content = "\"v=spf1 include:_spf.google.com ~all\""
  ttl     = 1
}

# Google DKIM, selector `google`, 2048-bit. A public key: it is in public DNS by design. Over 255
# bytes, so Cloudflare holds it as two quoted character-strings, reproduced verbatim. Rotating the
# key in the Workspace admin console means pasting the new value here in the same change.
resource "cloudflare_record" "mail_dkim_google" {
  zone_id = var.cloudflare_zone_id
  name    = "google._domainkey"
  type    = "TXT"
  content = "\"v=DKIM1; k=rsa; p=MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAo0hGNwxJDuh8K/WthZUvUB7KE6M0ZqZnL8V1g2RoWox8Cieg2YqljS2yYDOKZacTYfvt0m2gdyx0U6HeJ/5pHX9Tqk/elPQkID4UrAiq9yzybDVFf8tEoqv7ubYp6L94JNuYVDyom/i/+t+If95sr9AZZPrwL6opE9UGgsaK+kKPk2s4M/bnt6/ZAlWW8muqS\" \"Xo5kSmL1/y9z27zrPA2kd40f4MxriEaxtCsXLJEWrp++PhCbMP3XuIp8w6X7Q0fafwh7vk7lCkEYoGb+oh5klnKD8spKKKIa4bNyVgMuqCH67KZr54onZBAfKN4rPkzK/1KPyZsvILIuBtF4yecJQIDAQAB\""
  ttl     = 1
}

# Workspace domain verification. Google re-checks it periodically; deleting it can suspend the
# Workspace domain, which is why it is in code rather than left as an untracked dashboard record.
resource "cloudflare_record" "mail_google_site_verification" {
  zone_id = var.cloudflare_zone_id
  name    = var.domain
  type    = "TXT"
  content = "\"google-site-verification=C1hm16eOOsqixasFknN0C3KmgnMV8p0OvfHwHKAYKvg\""
  ttl     = 3600
}

# ── SES custom MAIL FROM: bounce.alethialabs.io (#7248, #8566) ─────────────────────────────────────
#
# SES sends with the envelope sender on bounce.alethialabs.io, so SPF aligns with the apex as well as
# DKIM. SES checks that this MX resolves. If it does not, the identity falls back to amazonses.com
# (behavior_on_mx_failure = USE_DEFAULT_VALUE): mail still goes out, but SPF stops aligning. These two
# records were published by hand on 2026-11-30 (#8189) and were ADOPTED by import, not
# created. Each carries the Cloudflare record comment it was published with, declared verbatim so
# the first apply does not clear it.
#
# `name` is "bounce", not the FQDN, for the same importer reason as the apex: it trims ".<zone>" from
# the API's name, and `name` is ForceNew. The region in the MX host is SES's sending region for the
# identity. Change it only together with the identity's region.

# MX 10 feedback-smtp.eu-central-1.amazonses.com — SES's bounce/complaint feedback endpoint.
resource "cloudflare_record" "mail_from_ses_mx" {
  zone_id  = var.cloudflare_zone_id
  name     = "bounce"
  type     = "MX"
  content  = "feedback-smtp.eu-central-1.amazonses.com"
  priority = 10
  ttl      = 3600
  comment  = "SES custom MAIL FROM (#8189), added by agent 2026-11-30"
}

# SPF for the MAIL FROM domain: SES's senders only. Quoted, exactly as the API returns it
# (GET /zones/{zone_id}/dns_records, 2026-12-03).
resource "cloudflare_record" "mail_from_ses_spf" {
  zone_id = var.cloudflare_zone_id
  name    = "bounce"
  type    = "TXT"
  content = "\"v=spf1 include:amazonses.com ~all\""
  ttl     = 3600
  comment = "SES custom MAIL FROM (#8189), added by agent 2026-11-30"
}
