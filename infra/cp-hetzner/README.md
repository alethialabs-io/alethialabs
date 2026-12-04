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

**No changes.** Everything this stack declares is in state. The `get` record (#7151), the `admin`
record and delete protection were applied by 2026-12-02. The four Workspace records and the two
`bounce` MAIL FROM records were imported by the `main` apply of 2026-12-03 (run 47118922531: 6
imported, 6 changed in place to write back `content` and `allow_overwrite`, 0 destroyed). A
read-only plan against that state the same day read *No changes*. The import blocks that adopted
these records (`dns-imports.tf`, `mail-imports.tf`) and the `removed` blocks for the old Email
Routing objects had then done their job, and were deleted (#7151, #4374).

**Until the first apply after #7249:** `inbound-mail.tf` adopts the `inbound` MX, published by hand
on 2026-12-03. A read-only plan that day read **1 to import, 1 to change, 0 to add, 0 to destroy**:
only that record, written back the same way (`content` and `allow_overwrite = false`). After that
apply the plan reads *No changes* again and the import block can be dropped.

**Until the first apply after #8662:** `egress-ip.tf` adopts the server's two Primary IPs. A
read-only plan on 2026-12-04 read **2 to import, 0 to add, 2 to change, 0 to destroy**: both
`hcloud_primary_ip` objects, changed in place (`auto_delete` true → false, `delete_protection`
false → true, `name`, `labels`). `hcloud_server.cp` reads no-op. After that apply the plan reads
*No changes* again and the two import blocks can be dropped.

Nothing in this stack should show **destroy** or **replace**; if it does, stop and read why.

## Fixed egress addresses (#8662)

Hosted audit-stream delivery (EDN-E8, #6897) leaves the box from its public addresses, and the
console publishes them at `GET /api/meta/egress-ips` so a customer can allowlist them (spec §7.1,
§9.3 decision 2). `egress-ip.tf` makes those addresses stable.

**What it does.** Hetzner already holds a server's public addresses as two Primary IPs (one IPv4,
one IPv6 /64). `alethia-cp` got its pair when it was created, with `auto_delete = true`, so the pair
would be deleted with the server and a replacement would come up on new addresses. `egress-ip.tf`
**adopts that pair** by import and sets `auto_delete = false` and `delete_protection = true`, with
`prevent_destroy` in tofu. The published set is therefore the box's **current** addresses.

**Why it adopts rather than creates.** Assigning a *new* Primary IP to an existing server needs the
server powered off, and a server holds only one Primary IP per family, so it would also change the
address the deploy path SSHes to (`DEPLOY_HOST`). Adopting the attached pair is an in-place API
update on the IP objects:

- the server is **not** stopped, rebooted or modified (its plan line is no-op);
- the addresses do **not** change, so `DEPLOY_HOST`, the firewall, Caddy, the Cloudflare Tunnel and
  every DNS record are untouched. None of them names the box's address: public traffic arrives
  through the tunnel, which cloudflared dials outward;
- expected downtime: **none**.

**How it is applied.** `infra-cp-hetzner.yml` applies with `-auto-approve` on push to `main`, so
this change is applied by the first promotion that carries it. If that must happen inside a
chosen window instead, hold the PR as a draft until then, or apply it by hand from a read plan:

```sh
tofu init -backend-config=backend.hcl
tofu plan -out=tfplan        # expect exactly: 2 to import, 0 to add, 2 to change, 0 to destroy
tofu apply tfplan
```

If the plan shows **anything** on `hcloud_server.cp`, or any add, destroy or replace, stop: it is
not this change. If an import fails with *Cannot import non-existent remote object*, the server's
address has already changed; re-read it before publishing anything.

Health check after the apply (it should never have dipped):

```sh
curl -fsSL -o /dev/null -w '%{http_code}\n' https://alethialabs.io/   # expect 200
```

**Publishing the set.** After the apply, write the published set to the vault so the console can
serve it. The value is CIDRs, IPv4 first, comma-separated, exactly what the output prints:

```sh
tofu output -raw egress_ips_published   # e.g. 203.0.113.7/32,2001:db8:1:2::/64
```

Store it in `alethia/prod/env` as `ALETHIA_EGRESS_IPS` (a merge into the existing secret, as the
workflow's "Chain outputs" step does for `DEPLOY_HOST`). Reaching the console container also needs
the key in `scripts/ci/deploy-console-assemble-env.sh`; that line belongs to EDN-E8 (#6897), which
reads it.

**What reaches the outside from which address.** Containers on the default Docker bridge are
NAT-ed to the host's IPv4, so deliveries leave from the IPv4 today. The IPv6 /64 is published too
so that enabling IPv6 in Docker later is not a change to the set.

**Changing the set** is announced to customers **30 days ahead** (spec §7.1). That covers moving
hosted delivery off this box (for example onto the hosted shadow), adding an address, and replacing
the server. A replacement is already the deliberate two-step in "Delete protection"; its second
step must also create the new server with
`public_net { ipv4 = hcloud_primary_ip.egress_v4.id, ipv6 = hcloud_primary_ip.egress_v6.id }` and
drop the `assignee_*` arguments in `egress-ip.tf` (they would otherwise form a cycle). Without
that, the new server comes up on fresh addresses and the published set is wrong.

## Company mail — Google Workspace (#7261)

Mail for the `alethialabs.io` apex is Google Workspace, since 2026-11-22. `mail.tf` declares the
four apex records Workspace needs. They were created by hand and then imported:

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
here: `mail.tf` declares them. They were published by hand on 2026-11-30 and then imported.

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
routing. No routing object was ever in this stack's state.

**Disabled is not empty.** On 2026-12-03 (#4374) the zone's routing read `enabled: false`, status
`unconfigured`, but the account still held the old routing rules (one per address), an enabled
drop catch-all and the destination addresses. They do nothing while routing is off. Re-enabling
routing for the zone, for any reason, would re-arm them, so delete them in the dashboard first.

Check that only Google is on the apex:

```sh
dig +short MX alethialabs.io     # expect exactly: 1 smtp.google.com.
```

### Looking up a record id

Use this to find the id of a live record that has to be adopted by an `import` block. The token
needs DNS read on the zone:

```sh
curl -s -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" \
  "https://api.cloudflare.com/client/v4/zones/$CLOUDFLARE_ZONE_ID/dns_records?per_page=100" \
  | jq -r '.result[] | select(.type == "MX" or .type == "TXT") | [.id, .type, .name, .content] | @tsv'
```

Here, run it as `pnpm creds prod-env -- bash -c '…'`, so the token stays in the child's
environment.

### Inbound support mail — `inbound.alethialabs.io` (#7249, #7246)

Inbound support mail to the console does not use the apex (maintainer ruling 2026-12-03, transport C).
A Google Workspace routing rule also delivers `support@` to `support@inbound.alethialabs.io`. That
subdomain's MX points at SES receiving in the `alethia-email` account, where a receipt rule stores the
raw message in S3 and notifies the console over SNS. The SES side is in the ops repo,
`infra/email-ses-account/inbound.tf`. `inbound-mail.tf` declares the one DNS record and adopts the copy
published by hand on 2026-12-03:

| Record | Value | Adopted by |
|---|---|---|
| `MX` `inbound` | `10 inbound-smtp.eu-central-1.amazonaws.com` | import, literal id |

**The Workspace half is an admin-console step, not code** (a super admin, once):

1. Google Admin console → **Apps → Google Workspace → Gmail → Routing**, at the top-level
   organizational unit.
2. **Routing → Configure** (add a setting). Description: `support@ → console (SES inbound)`.
3. **Email messages to affect:** *Inbound* and *Internal – receiving*.
4. **Envelope filter:** *Only affect specific envelope recipients* → *Single email address* →
   `support@alethialabs.io`.
5. **For the above types of messages, do the following:** *Modify message* → **Also deliver to** →
   *Add more recipients* → **Add** → *Advanced* → *Change envelope recipient* → *Replace recipient*
   → `support@inbound.alethialabs.io`.
6. In the same recipient's options, under **Spam**, tick *Do not deliver spam to this recipient*,
   so only mail Google accepted as non-spam reaches the console. Save.
7. Test: send a message to `support@alethialabs.io` from an outside mailbox. It arrives in the
   Workspace inbox as before, and an object appears under `support/` in
   `alethia-support-inbound-604925221417` within a minute.

If `support@` is an alias of a user rather than a user or group, the envelope recipient Google
matches is still `support@alethialabs.io`, so the same filter applies.

There is no SPF or DKIM record on `inbound`, because nothing sends from it. Cloudflare Email Routing
stays disabled, so the Worker design (and its open question about the apex MX) is retired.

```sh
dig +short MX inbound.alethialabs.io   # expect exactly: 10 inbound-smtp.eu-central-1.amazonaws.com.
dig +short MX alethialabs.io           # still exactly:  1 smtp.google.com.
```
