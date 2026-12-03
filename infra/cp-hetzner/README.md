<!--
SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
SPDX-License-Identifier: AGPL-3.0-only
-->

# cp-hetzner

Hetzner Cloud control-plane box running the Alethia control plane. One of the per-cloud `cp-*`
siblings — see [`infra/README.md`](../README.md). (Distinct from `status/`, the separate Gatus
status-page VPS.)

- **Provider:** Hetzner Cloud (`hcloud`). **State:** S3-compatible `terraform-state` · key
  `hetzner/terraform.tfstate` (custom endpoint — see `backend.hcl.example`).
- **CI auth:** static keys via `.github/workflows/infra-cp-hetzner.yml` (`HCLOUD_TOKEN` +
  `TF_STATE_S3_ACCESS_KEY_ID` / `TF_STATE_S3_SECRET_ACCESS_KEY` for the state backend).

```bash
cp backend.hcl.example backend.hcl   # fill in endpoint + creds (gitignored)
cp terraform.tfvars.example terraform.tfvars
tofu init -backend-config=backend.hcl
tofu plan && tofu apply
```

## Delete protection

The server `alethia-cp` and the data volume `alethia-data` (production Postgres and object
storage) carry two independent guards:

- `delete_protection = true` on both, and `rebuild_protection = true` on the server: Hetzner's API
  refuses a delete or rebuild, whoever asks (console, `hcloud`, tofu).
- `lifecycle { prevent_destroy = true }` on both: tofu refuses any plan that would destroy them,
  and that includes a **replacement**. A change to `user_data`, `image` or `location` (all
  force-new on the server) now fails the plan with an error, instead of planning a silent rebuild.

Removing either is a **deliberate two-step**, never one PR:

1. A reviewed PR that drops the flags (sets the protections to `false`, removes `prevent_destroy`),
   applied on its own. That apply is an in-place update and destroys nothing.
2. Only then a second change that performs the destroy or replacement, after the data on the
   volume has a verified backup somewhere off the box.

## Expected plan

The `get` adoption, the `admin` record and delete protection are applied: on 2026-12-02 a read-only
plan showed the server, volume, firewall, the apex, `www`, `admin` and `get` records and the tunnel
config in state with no diff. The mail records are not applied yet. On 2026-12-03 a read-only plan
read **6 to import, 6 to change, 0 to add, 0 to destroy**: the four Workspace records and the two
`bounce` MAIL FROM records below. Each is imported and then updated in place, but only to write back
the `content` the importer leaves out of state (same value) and `allow_overwrite = false`. Name,
type, zone, TTL, priority, record comment and record id do not change. Nothing else in the stack
appears in the plan. After the first apply, these imports are inert and the plan reads no changes.

Nothing in this stack should show **destroy** or **replace**; if it does, stop and read why.

## Company mail — Google Workspace (#7261)

Mail for the `alethialabs.io` apex is Google Workspace, since 2026-11-22. `mail.tf` declares the
four apex records Workspace needs, and `mail-imports.tf` adopts the live ones:

| Record | Value | Adopted by |
|---|---|---|
| `MX` `@` | `1 smtp.google.com` | import, literal id |
| `TXT` `@` | `v=spf1 include:_spf.google.com ~all` | import, literal id |
| `TXT` `google._domainkey` | Google DKIM, 2048-bit | import, literal id |
| `TXT` `@` | `google-site-verification=…` | import, literal id |

The apex addresses the product prints (`support@`, `sales@`, `legal@`, `privacy@`, `security@`,
`feedback@`, `dmarc@`) are aliases of one Workspace user, configured in the Workspace admin console.
Google rejects unknown local-parts. There is no catch-all. `_dmarc` is unchanged and is not declared here.

**SES does not use the apex records.** SES signs with its own Easy DKIM selectors, and reads
nothing from the apex MX or SPF. Do not add an SES or Cloudflare `include:` to the apex SPF.

### SES custom MAIL FROM — `bounce.alethialabs.io` (#7248, #8566)

SES sends with the envelope sender on `bounce.alethialabs.io`, so SPF aligns with the apex as well as
DKIM. The MAIL FROM attribute on the SES identity is in the ops repo (#7248). Its two DNS records are
here: `mail.tf` declares them and `mail-imports.tf` adopts the ones published by hand on 2026-11-30.

| Record | Value | Adopted by |
|---|---|---|
| `MX` `bounce` | `10 feedback-smtp.eu-central-1.amazonses.com` | import, literal id |
| `TXT` `bounce` | `v=spf1 include:amazonses.com ~all` | import, literal id |

Both have TTL 3600, and the Cloudflare record comment they were published with is declared verbatim.
If the MX does not resolve, SES falls back to the `amazonses.com` MAIL FROM (`USE_DEFAULT_VALUE`).
Mail still goes out, but SPF stops aligning. The region in the MX host must match the identity's
sending region.

```sh
dig +short MX bounce.alethialabs.io   # expect exactly: 10 feedback-smtp.eu-central-1.amazonses.com.
```

### Cloudflare Email Routing is disabled and retired

Cloudflare Email Routing for the zone was **disabled out of band on 2026-11-22**. While it was
enabled, Cloudflare kept its own locked `route{1,2,3}.mx.cloudflare.net` records on the apex,
refused to add any other MX, and re-added its records on a re-sync after they had been removed by
hand. Disabling it removed those three MX records and its `cf2024-1._domainkey` record. The Google
MX was added after that.

`email-routing.tf` and `email-routing-imports.tf` are deleted, together with the
`manage_email_routing`, `email_forward_to`, `email_routing_address_id` and `email_routing_rule_ids`
inputs and the workflow lines that loaded them. A stale `MANAGE_EMAIL_ROUTING` key in the secret
does nothing: the workflow no longer reads it, and tofu ignores an undeclared `TF_VAR_`. Nothing in
this stack declares `cloudflare_email_routing_settings`, whose create is the call that enables
routing. `removed { lifecycle { destroy = false } }` blocks in `mail.tf` make OpenTofu forget any
routing object that a local apply might once have adopted, so no apply calls Cloudflare for it.

Check that only Google is on the apex:

```sh
dig +short MX alethialabs.io     # expect exactly: 1 smtp.google.com.
```

### Looking up a record id

Use this to re-read an id that `mail-imports.tf` cannot find. The token needs DNS read on the zone:

```sh
curl -s -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" \
  "https://api.cloudflare.com/client/v4/zones/$CLOUDFLARE_ZONE_ID/dns_records?per_page=100" \
  | jq -r '.result[] | select(.type == "MX" or .type == "TXT") | [.id, .type, .name, .content] | @tsv'
```

Here, run it as `pnpm creds prod-env -- bash -c '…'`, so the token stays in the child's
environment.

**Inbound support mail to the console** (MAIL-S1 #7246 / MAIL-L3 #7250) does not use the apex. A
Workspace routing rule also delivers `support@` to a Cloudflare-handled subdomain, such as
`inbound.alethialabs.io`. That subdomain has its own MX to Cloudflare and an Email Worker behind it.
**Open question for MAIL-S1:** Cloudflare's subdomain routing lives under the zone's Email Routing,
which is disabled, and which held the apex MX while it was enabled. Before re-enabling it for a
subdomain, prove that the apex MX stays `smtp.google.com` afterwards. If it does not, the inbound
host needs a zone of its own.
