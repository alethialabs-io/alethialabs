# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# Adoption of the LIVE mail records (mail.tf) into this stack's state: the Google Workspace apex
# records (#7261) and the SES custom MAIL FROM records on bounce.alethialabs.io (#8566).
#
# These records were created by hand: the Workspace ones on 2026-11-22 (the MX last, at 22:00Z,
# after Email Routing was disabled for the zone), the bounce ones for #7248. Without these blocks the first apply would try
# to CREATE them a second time, and Cloudflare refuses an identical record (error 81058), failing
# the apply. An import whose target is already in state is skipped, so after the first apply these
# blocks are inert.
#
# The record IDs are Cloudflare's DNS record tags, read from
# GET /zones/{zone_id}/dns_records (Workspace on 2026-11-22, bounce on 2026-12-03). They are identifiers, not credentials:
# nothing can be done with one without an API token for the zone. If a record is deleted and
# re-created before the first apply, its ID changes and the import fails the PLAN with "Cannot
# import non-existent remote object" — re-read the ID (README) and update it here.

import {
  to = cloudflare_record.mail_spf
  id = "${var.cloudflare_zone_id}/cb8cdf60c2adcbe16fb8d5a885ff1ce9"
}

import {
  to = cloudflare_record.mail_dkim_google
  id = "${var.cloudflare_zone_id}/bf5cde474e7296352c0ce016b449b29b"
}

import {
  to = cloudflare_record.mail_google_site_verification
  id = "${var.cloudflare_zone_id}/bb3a11890e953224307abb160521122a"
}

import {
  to = cloudflare_record.mail_mx_google
  id = "${var.cloudflare_zone_id}/cf3f901dac0455949f3e2e1988539ada"
}

# SES custom MAIL FROM (#8566): bounce.alethialabs.io MX and SPF.
import {
  to = cloudflare_record.mail_from_ses_mx
  id = "${var.cloudflare_zone_id}/a3444c9e57a944b36f33f383e0dc118f"
}

import {
  to = cloudflare_record.mail_from_ses_spf
  id = "${var.cloudflare_zone_id}/fc3dd8d8f7822d1e9b14c1cf64294f17"
}
