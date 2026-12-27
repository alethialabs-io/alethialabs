# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# The private network and the firewall the cluster's nodes sit behind.

resource "civo_network" "this" {
  count = var.provision_network ? 1 : 0

  label   = local.cluster_name
  cidr_v4 = var.network_cidr
  region  = var.region
}

data "civo_network" "existing" {
  count = var.provision_network ? 0 : 1

  id     = var.network_id
  region = var.region
}

locals {
  network_id = var.provision_network ? one(civo_network.this[*].id) : one(data.civo_network.existing[*].id)
  # An existing network's range is not exposed by the data source in every provider release, so the
  # intra-network rules fall back to the RFC 1918 supernets when attaching to one.
  intra_network_cidrs = var.provision_network ? [var.network_cidr] : ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16"]
}

# Explicit rules instead of Civo's defaults. `create_default_rules = true` opens every TCP and UDP
# port to the internet; this opens only what the cluster needs:
#   - the Kubernetes API (6443) from anywhere, because the runner and the console reach it over the
#     public internet and it authenticates every request (the same exposure the Hetzner template has);
#   - everything from inside the cluster's own network (node-to-node traffic and the load balancers
#     the Civo cloud-controller-manager creates for Services of type LoadBalancer);
#   - everything from the caller's extra network_allowed_cidr_blocks.
# Load balancers carry their own firewall, which the cloud-controller-manager manages.
resource "civo_firewall" "this" {
  name                 = local.cluster_name
  network_id           = local.network_id
  region               = var.region
  create_default_rules = false

  ingress_rule {
    label      = "kubernetes-api"
    protocol   = "tcp"
    port_range = "6443"
    cidr       = ["0.0.0.0/0"]
    action     = "allow"
  }

  ingress_rule {
    label      = "intra-network-tcp"
    protocol   = "tcp"
    port_range = "1-65535"
    cidr       = local.intra_network_cidrs
    action     = "allow"
  }

  ingress_rule {
    label      = "intra-network-udp"
    protocol   = "udp"
    port_range = "1-65535"
    cidr       = local.intra_network_cidrs
    action     = "allow"
  }

  dynamic "ingress_rule" {
    for_each = length(var.network_allowed_cidr_blocks) > 0 ? [1] : []
    content {
      label      = "network-allowed-cidr-blocks"
      protocol   = "tcp"
      port_range = "1-65535"
      cidr       = var.network_allowed_cidr_blocks
      action     = "allow"
    }
  }

  egress_rule {
    label      = "all-tcp"
    protocol   = "tcp"
    port_range = "1-65535"
    cidr       = ["0.0.0.0/0"]
    action     = "allow"
  }

  egress_rule {
    label      = "all-udp"
    protocol   = "udp"
    port_range = "1-65535"
    cidr       = ["0.0.0.0/0"]
    action     = "allow"
  }

  egress_rule {
    label    = "all-icmp"
    protocol = "icmp"
    cidr     = ["0.0.0.0/0"]
    action   = "allow"
  }
}
