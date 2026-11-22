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

## Expected plan (adopting `get` and turning on protection)

Against the current state, the next plan for this stack is expected to read:

- `cloudflare_record.admin` — **create** (proxied CNAME `admin` onto the tunnel).
- `cloudflare_record.get` — **import** (`dns-imports.tf`). The record was created by hand and
  already exists, so without the import the create fails with "record already exists". If the
  live record matches the declaration there is no further change for it.
- `cloudflare_zero_trust_tunnel_cloudflared_config.cp` — **update in-place** (ingress rules for
  `admin.` and `get.`).
- `hcloud_server.cp` — **update in-place**: `delete_protection` and `rebuild_protection`
  `false → true`. This is a protection API call; it does not reboot or rebuild the server.
- `hcloud_volume.data` — **update in-place**: `delete_protection` `false → true`. No detach, no
  resize.

Nothing in this stack should show **destroy** or **replace**; if it does, stop and read why.

## Company mail — Google Workspace (#7261)

Mail for the `alethialabs.io` apex is Google Workspace, since 2026-11-22. `mail.tf` declares the
four apex records Workspace needs, and `mail-imports.tf` adopts the live ones:

| Record | Value | Adopted by |
|---|---|---|
| `MX` `@` | `1 smtp.google.com` | import when `APEX_MX_RECORD_ID` is set, otherwise created |
| `TXT` `@` | `v=spf1 include:_spf.google.com ~all` | import, literal id |
| `TXT` `google._domainkey` | Google DKIM, 2048-bit | import, literal id |
| `TXT` `@` | `google-site-verification=…` | import, literal id |

The apex addresses the product prints (`support@`, `sales@`, `legal@`, `privacy@`, `security@`,
`feedback@`, `dmarc@`) are aliases of one Workspace user, configured in the Workspace admin console.
Google rejects unknown local-parts. There is no catch-all. `_dmarc` is unchanged and is not declared here.

**SES is not affected.** `infra/email-ses` sends from its own Easy DKIM selectors with the default
`amazonses.com` MAIL FROM, and reads nothing from the apex MX or SPF. Do not add an SES or
Cloudflare `include:` to the apex SPF.

### Cloudflare Email Routing is retired

`email-routing.tf` and `email-routing-imports.tf` are deleted, together with the
`manage_email_routing` / `email_forward_to` / `email_routing_address_id` / `email_routing_rule_ids`
inputs and the workflow lines that loaded them. `removed { lifecycle { destroy = false } }` blocks
in `mail.tf` make sure that no apply calls Cloudflare to delete the routing objects. None of them is
expected to be in state, so those blocks are expected to be a no-op.

Email Routing itself is still **enabled** on the zone, and OpenTofu cannot switch it off.
While it is enabled, Cloudflare puts back its own locked `route{1,2,3}.mx.cloudflare.net` apex MX
records each time the routing re-syncs. That happened at 2026-11-22T21:13Z. Those records are
read-only through the DNS API, so they compete with `smtp.google.com`. Disable it once:
Cloudflare dashboard → *Email* → *Email Routing* → *Settings* → *Disable Email Routing*, and let
it remove the DNS records it offers to remove. Then confirm that only Google is left, and delete
any `route*.mx.cloudflare.net` MX that is still there:

```sh
dig +short MX alethialabs.io     # expect exactly: 1 smtp.google.com.
dig +short TXT alethialabs.io    # expect the Google SPF + site-verification, nothing else mail-related
```

### Looking up a record id

Use this to re-read an id that `mail-imports.tf` cannot find, or to get the `APEX_MX_RECORD_ID`
of an MX added by hand. The token needs DNS read on the zone:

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
**Open question for MAIL-L3:** Cloudflare's subdomain routing lives under the zone's Email Routing,
and that is the feature which put the apex MX back. Before re-enabling it for a subdomain, prove
that the apex MX stays `smtp.google.com` afterwards. If it does not, the inbound host needs a zone
of its own.
