# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# Fixed egress addresses for hosted audit-stream delivery (EDN-E8-INFRA, #8662; spec §7.1, §9.3
# decision 2). Stream deliveries leave the control-plane box from its public addresses, and the
# console publishes that set at GET /api/meta/egress-ips (EDN-E8, #6897) so a customer can allowlist
# it. The set must therefore survive anything short of a deliberate, announced change.
#
# WHY ADOPT AND NOT CREATE. Every Hetzner server since 2022 already holds its public addresses as
# Primary IPs. alethia-cp got two when it was created (2026-07-04), with `auto_delete = true`: they
# are deleted with the server, so a replacement would hand the box new addresses. Creating NEW Primary
# IPs and moving them onto the server needs the server powered off (Hetzner refuses to assign a Primary
# IP to a running server, and a server holds at most one of each family), changes the address the
# deploy path SSHes to, and would make every merge to main an unplanned outage, because
# infra-cp-hetzner.yml applies with -auto-approve on push. Adopting the two that are already attached
# and switching auto_delete off keeps the CURRENT addresses, which is exactly the stable set the
# feature needs: every change is an in-place API update on the IP object. The server is not touched,
# not stopped and not rebooted.
#
# WHAT THIS DOES NOT DO. It does not put `public_net` on hcloud_server.cp. Pointing the server at these
# IPs would close a cycle (assignee_id -> server -> public_net -> ip), and changing public_net on an
# existing server is the power-off path the provider takes. The consequence for a FUTURE replacement
# of the server (already a deliberate two-step, README "Delete protection"): the replacement must be
# created with `public_net { ipv4 = …, ipv6 = … }` naming these two resources and with these
# assignee_* arguments removed, or it comes up on fresh addresses. See README "Fixed egress addresses".

resource "hcloud_primary_ip" "egress_v4" {
  name          = "alethia-cp-egress-v4"
  type          = "ipv4"
  assignee_type = "server"
  assignee_id   = hcloud_server.cp.id
  labels        = merge(local.labels, { purpose = "egress" })

  # The point of the resource: the address outlives the server. auto_delete = true (Hetzner's default
  # for a server-created Primary IP) deletes it together with the server.
  auto_delete = false

  # A published address a customer has allowlisted. Hetzner refuses a delete while this is on, and
  # tofu refuses any plan that would destroy or replace it. Changing the set is announced 30 days
  # ahead (spec §7.1); see README "Fixed egress addresses".
  delete_protection = true

  lifecycle {
    prevent_destroy = true
  }
}

resource "hcloud_primary_ip" "egress_v6" {
  name          = "alethia-cp-egress-v6"
  type          = "ipv6"
  assignee_type = "server"
  assignee_id   = hcloud_server.cp.id
  labels        = merge(local.labels, { purpose = "egress" })
  auto_delete   = false

  delete_protection = true

  lifecycle {
    prevent_destroy = true
  }
}

# Adopted, not created: these are the two Primary IPs Hetzner attached to alethia-cp (server
# 147767605) when it was built, read through the API on 2026-12-04. The ids are Hetzner object ids,
# identifiers rather than credentials. If either id no longer exists at plan time, the plan fails with
# "Cannot import non-existent remote object" — which means the server's address has ALREADY changed,
# so stop and re-read before publishing anything. Once applied the blocks are inert and can be
# dropped, as #8609 did for the DNS imports.
import {
  to = hcloud_primary_ip.egress_v4
  id = "139088127"
}

import {
  to = hcloud_primary_ip.egress_v6
  id = "139088128"
}
