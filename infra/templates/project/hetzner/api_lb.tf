# SPDX-FileCopyrightText: 2027 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only

# ── A highly available control plane: three nodes behind an API load balancer (#10725) ───────────
#
# WHAT IS BUILT. With three control-plane nodes the cluster gets:
#   · hcloud_placement_group.control_plane — type "spread": Hetzner runs every server of a spread group
#     on a different physical host (docs.hetzner.com/cloud/placement-groups/overview), so one host
#     failure takes at most one etcd member;
#   · hcloud_load_balancer.api — a TCP service on 6443 with a TCP health check, whose targets are the
#     control-plane servers' PRIVATE addresses (use_private_ip). Talos's production notes name a
#     dedicated TCP load balancer on 6443 as the Kubernetes endpoint for several control-plane nodes
#     (docs.siderolabs.com/talos/v1.13/getting-started/prodnotes, "Decide your Kubernetes endpoint");
#   · the cluster endpoint every node, the talosconfig-minted admin kubeconfig and the runner use is
#     the load balancer's public IPv4 (talos.tf, local.cluster_endpoint), and that address is in every
#     node's certificate SANs (talos.tf, local.cert_sans);
#   · etcd advertises its private-network address (talos.tf, the control-plane-only etcd patch), so the
#     members peer over the private network and never over a public interface;
#   · the nodes stop answering 6443 on their PUBLIC addresses (network.tf): the load balancer reaches
#     them over the private network, which Cloud Firewalls do not filter
#     (docs.hetzner.com/cloud/firewalls/faq), so the API is reachable from the same places as before,
#     through one address instead of one per node.
# With one control-plane node nothing in this file is created, and the node is the endpoint, exactly
# as before.
#
# WHY THREE AND NEVER TWO. etcd commits a write when a majority of members agree: 1 member tolerates 0
# failures, 2 tolerate 0, 3 tolerate 1 (etcd.io/docs/v3.5/faq). The variable refuses anything but 1 or 3
# with the sentence the design contract shows (ControlPlaneQuorumReason in
# packages/core/types/project_config.go).
#
# ── THE EXISTING-CLUSTER RULE (the one thing this file must never get wrong) ─────────────────────
#
# A cluster keeps the control-plane size it was built with. Moving a RUNNING cluster between one and
# three control-plane nodes changes the Kubernetes endpoint every node and kubeconfig carries, the
# certificate SANs, etcd's membership and the placement of the existing server; none of that is done
# by a routine deploy. It is a separate operation that a person asks for, and it is not built yet, so:
#
#   established = the count recorded on this cluster's firewall (label below), else the number of
#                 control-plane servers that already exist (a cluster built before this change), else
#                 nothing (a cluster being created now);
#   effective   = established when there is one, else the requested control_plane_count.
#
#   · A NEW cluster gets the requested count (3 for production by default) and records it.
#   · An EXISTING cluster keeps its count. When the request came from a DEFAULT (a production
#     environment whose design says nothing, built as one node before this change), the deploy keeps
#     one node and checks.tf warns; nothing is planned for the control plane. When a person ASKED for a
#     different count in the design (control_plane_count_explicit), the plan is REFUSED with a
#     sentence saying so, rather than rebuilding the control plane or its etcd data.
#   · A cluster built before this change has no record, and gets none (no single-node cluster writes
#     one; only a three-node control plane records its count): its firewall labels, its
#     server, its endpoint and its Talos machine configuration are byte-for-byte what they were, so
#     its next plan changes nothing (api_lb.tftest.hcl, run "existing_single_node_cluster_plans_no_change").
#
# THE RECORD lives in the cloud, not in state, for the reason servers.tf gives for the node-pool
# ledger: a value written from this decision and read back by it would be a reference cycle. It is a
# label on hcloud_firewall.this, read through data.hcloud_firewalls with a selector built only from
# the cluster name. It exists so that an apply that fails after creating one of three control-plane
# servers is finished as three on the retry, instead of being read as an existing one-node cluster.
# The firewall is created before any control-plane server (each server names it), so the record is in
# place before the first server exists.

locals {
  # The label that records the count on the firewall. "alethia.io/control-plane-count" is a legal
  # hcloud label key (prefix a DNS subdomain, name of letters, digits, '-'), and its value a number.
  control_plane_record_key = "alethia.io/control-plane-count"

  # lb11, Hetzner's smallest load balancer (5 targets, 25 services): the API needs one service and
  # three targets. Fixed, not a knob: nothing a person would choose here changes what the API needs.
  api_lb_type = "lb11"
}

# This cluster's firewall as the cloud has it (none on a fresh cluster). Matched by name below as
# well, so another firewall carrying the label can never be read as ours.
data "hcloud_firewalls" "control_plane_record" {
  with_selector = "cluster=${local.cluster_name}"
}

# The control-plane servers that already exist. A cluster built before the record existed is
# recognised by these.
data "hcloud_servers" "control_plane_existing" {
  with_selector = "cluster=${local.cluster_name},role=control-plane"
}

locals {
  control_plane_record_firewall = one([for fw in data.hcloud_firewalls.control_plane_record.firewalls : fw if fw.name == local.cluster_name])

  # The recorded count, or null. A value that is not a whole number is not a record.
  control_plane_recorded = (
    local.control_plane_record_firewall == null ? null :
    can(regex("^[0-9]+$", lookup(local.control_plane_record_firewall.labels, local.control_plane_record_key, "")))
    ? tonumber(local.control_plane_record_firewall.labels[local.control_plane_record_key]) : null
  )

  # Control-plane servers that exist now (the selector already scopes to this cluster and role; the
  # `pool` check keeps an extra worker pool's server out even if it were mislabelled).
  control_plane_observed = length([
    for s in data.hcloud_servers.control_plane_existing.servers : s
    if lookup(s.labels, "role", "") == "control-plane" && lookup(s.labels, "pool", "") == ""
  ])

  # A cluster with control-plane servers and no record: one built before this change, or any
  # single-node cluster (which never writes a record, see control_plane_record_labels).
  control_plane_legacy = local.control_plane_recorded == null && local.control_plane_observed > 0

  # See THE EXISTING-CLUSTER RULE above.
  control_plane_established = (
    local.control_plane_recorded != null ? local.control_plane_recorded :
    local.control_plane_observed > 0 ? local.control_plane_observed : null
  )
  control_plane_count = local.control_plane_established == null ? var.control_plane_count : local.control_plane_established

  # True when the request differs from what the cluster runs and the cluster keeps what it runs.
  control_plane_count_kept = local.control_plane_established != null && local.control_plane_established != var.control_plane_count

  # The load balancer, the placement group and the etcd patch exist only for a multi-node control
  # plane that was BUILT as one. A legacy cluster never gets them from a routine deploy.
  api_lb_enabled = local.control_plane_count > 1 && !local.control_plane_legacy

  # The address the Kubernetes API is reached on: the load balancer's public IPv4, or the first
  # control-plane node's (the single-node endpoint, unchanged).
  api_endpoint_host = local.api_lb_enabled ? one(hcloud_load_balancer.api[*].ipv4) : local.control_plane_public_ip

  # Extra certificate SANs: the load balancer's address. Empty for a single node, so the SAN list a
  # single-node cluster renders is exactly the one it always had.
  api_lb_cert_sans = local.api_lb_enabled ? [one(hcloud_load_balancer.api[*].ipv4)] : []

  # The record this plan writes onto the firewall: a three-node control plane records its count (and
  # keeps it). A single-node cluster writes none: it is recognised by its one server, exactly like a
  # cluster built before this change, so its firewall labels are what they always were.
  control_plane_record_labels = local.api_lb_enabled ? { (local.control_plane_record_key) = tostring(local.control_plane_count) } : {}

  # The load balancer's private address: .100 of the node subnet. Control planes take .101 onwards and
  # workers .201 onwards (network.tf), so .100 is never a server's.
  api_lb_private_ip = cidrhost(local.node_subnet_cidr, 100)

  # Why a plan is refused when a person asked for a control-plane size the cluster does not run.
  control_plane_resize_refusal = format(
    "This cluster runs %d control-plane node%s and the design asks for %d. A deploy does not change the control-plane size of a running cluster: that moves the Kubernetes endpoint, the certificates and etcd's membership, and is a separate operation that is not built yet. Set control-plane nodes back to %d to deploy; the cluster keeps running as it is.",
    coalesce(local.control_plane_established, 0),
    coalesce(local.control_plane_established, 0) == 1 ? "" : "s",
    var.control_plane_count,
    coalesce(local.control_plane_established, 0),
  )
}

resource "hcloud_placement_group" "control_plane" {
  count = local.api_lb_enabled ? 1 : 0

  name   = "${local.cluster_name}-cp"
  type   = "spread"
  labels = merge(local.default_labels, { role = "control-plane" })
}

resource "hcloud_load_balancer" "api" {
  count = local.api_lb_enabled ? 1 : 0

  name               = "${local.cluster_name}-api"
  load_balancer_type = local.api_lb_type
  location           = data.hcloud_location.selected.name
  labels             = merge(local.default_labels, { role = "api" })

  algorithm {
    type = "round_robin"
  }
}

resource "hcloud_load_balancer_network" "api" {
  count = local.api_lb_enabled ? 1 : 0

  load_balancer_id = one(hcloud_load_balancer.api[*].id)
  network_id       = tonumber(local.network_id)
  ip               = local.api_lb_private_ip

  depends_on = [hcloud_network_subnet.nodes]
}

# The Kubernetes API: TCP passthrough (TLS ends at kube-apiserver, so the certificate is the
# cluster's own), health-checked on the same port. A TCP check rather than an HTTP one: it needs no
# anonymous access to /readyz, and a node whose API server is down stops accepting on 6443.
resource "hcloud_load_balancer_service" "api" {
  count = local.api_lb_enabled ? 1 : 0

  load_balancer_id = one(hcloud_load_balancer.api[*].id)
  protocol         = "tcp"
  listen_port      = local.api_port_k8s
  destination_port = local.api_port_k8s

  health_check {
    protocol = "tcp"
    port     = local.api_port_k8s
    interval = 5
    timeout  = 3
    retries  = 3
  }
}

# One target per control-plane server, over the private network.
resource "hcloud_load_balancer_target" "api" {
  for_each = local.api_lb_enabled ? local.control_planes : {}

  type             = "server"
  load_balancer_id = one(hcloud_load_balancer.api[*].id)
  server_id        = hcloud_server.control_planes[each.key].id
  use_private_ip   = true

  depends_on = [hcloud_load_balancer_network.api]
}

output "control_plane_nodes" {
  description = "How many control-plane nodes the cluster runs, and whether the Kubernetes API is behind a load balancer. A cluster keeps the size it was built with (api_lb.tf, THE EXISTING-CLUSTER RULE)."
  value = {
    count                    = local.control_plane_count
    requested                = var.control_plane_count
    kept_existing            = local.control_plane_count_kept
    api_load_balancer        = local.api_lb_enabled
    api_load_balancer_ipv4   = local.api_lb_enabled ? one(hcloud_load_balancer.api[*].ipv4) : null
    control_plane_server_ids = [for k in sort(keys(local.control_planes)) : hcloud_server.control_planes[k].id]
  }
}
