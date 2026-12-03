# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# The receiving host for inbound support mail: inbound.alethialabs.io (#7249, transport C; #7246).
#
# support@alethialabs.io stays a Google Workspace address, and the APEX MX stays smtp.google.com
# (mail.tf). A Workspace routing rule also delivers support@ to support@inbound.alethialabs.io. This
# subdomain's MX sends that copy to SES receiving in the alethia-email account, where a receipt rule
# stores it in S3 and notifies the console. The SES side (receipt rule, bucket, topic) is in the ops
# repo, infra/email-ses-account/inbound.tf; `tofu output support_inbound` there prints this record.
#
# Only an MX on the subdomain. No SPF or DKIM: nothing sends From this host. No Cloudflare Email
# Routing: it stays disabled (mail.tf), and this record is an ordinary DNS record that routing does
# not own.
#
# The region in the host is SES's receiving region for the alethia-email account; change it only
# together with the receipt rule's region. `name` is the label, not the FQDN, for the importer reason
# mail.tf gives (it trims ".<zone>", and `name` is ForceNew).

# MX 10 inbound-smtp.eu-central-1.amazonaws.com — SES's inbound SMTP endpoint for eu-central-1.
resource "cloudflare_record" "inbound_mx_ses" {
  zone_id  = var.cloudflare_zone_id
  name     = "inbound"
  type     = "MX"
  content  = "inbound-smtp.eu-central-1.amazonaws.com"
  priority = 10
  ttl      = 3600
  comment  = "SES inbound for support@ (#7249), added by agent 2026-12-03"
}

# Published by hand on 2026-12-03 through the API (the same values as above), so it is ADOPTED here,
# not created: without this block the first apply would try to create the record again, and
# Cloudflare refuses an identical record (error 81058). The id is Cloudflare's DNS record tag, an
# identifier, not a credential. If the record is re-created before the first apply, its id changes
# and the plan fails with "Cannot import non-existent remote object": re-read it (README). Once
# applied, the block is inert and can be dropped, as #8609 did for the apex and bounce imports.
import {
  to = cloudflare_record.inbound_mx_ses
  id = "${var.cloudflare_zone_id}/fca54bc8f8f603519c9b4f4dd747f164"
}
