# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# Source of testdata/corpus/hetzner_shipped_warn.json. Captured by scripts/ci/capture-plan-fixtures.sh.

terraform {
  required_providers {
    hcloud = {
      source  = "hetznercloud/hcloud"
      version = "1.66.0"
    }
  }
}

# Mirrors infra/templates/project/hetzner (servers.tf firewall_ids, network.tf rules), with the
# location data source and the Talos user_data replaced by literals so the plan needs no API call.
locals {
  cluster_name     = "demo"
  network_cidr     = "10.100.0.0/16"
  node_subnet_cidr = "10.100.0.0/24"
  control_planes   = { "demo-cp-1" = { private_ip = "10.100.0.101", index = 0 } }
  workers          = { "demo-worker-1" = { private_ip = "10.100.0.201", index = 0 } }
}

resource "hcloud_network" "this" {
  name     = local.cluster_name
  ip_range = local.network_cidr
  labels   = { cluster = local.cluster_name }
}

resource "hcloud_network_subnet" "nodes" {
  network_id   = hcloud_network.this.id
  type         = "cloud"
  network_zone = "eu-central"
  ip_range     = local.node_subnet_cidr
}

resource "hcloud_firewall" "this" {
  name   = local.cluster_name
  labels = { cluster = local.cluster_name }
  rule {
    description = "Talos apid"
    direction   = "in"
    port        = "50000"
    protocol    = "tcp"
    source_ips  = ["0.0.0.0/0", "::/0"]
  }
  rule {
    description = "Talos apid (trustd)"
    direction   = "in"
    port        = "50001"
    protocol    = "tcp"
    source_ips  = ["0.0.0.0/0", "::/0"]
  }
  rule {
    description = "Kubernetes API server"
    direction   = "in"
    port        = "6443"
    protocol    = "tcp"
    source_ips  = ["0.0.0.0/0", "::/0"]
  }
  rule {
    description = "Intra-cluster TCP (private network)"
    direction   = "in"
    port        = "any"
    protocol    = "tcp"
    source_ips  = [local.network_cidr]
  }
  rule {
    description = "Intra-cluster UDP (private network)"
    direction   = "in"
    port        = "any"
    protocol    = "udp"
    source_ips  = [local.network_cidr]
  }
  rule {
    description = "Intra-cluster ICMP (private network)"
    direction   = "in"
    protocol    = "icmp"
    source_ips  = [local.network_cidr]
  }
}

resource "hcloud_primary_ip" "control_plane_ipv4" {
  count       = 1
  name        = "${local.cluster_name}-cp-${count.index + 1}-ipv4"
  datacenter  = "nbg1-dc3"
  type        = "ipv4"
  auto_delete = false
  labels      = { cluster = local.cluster_name, role = "control-plane" }
}

resource "hcloud_primary_ip" "worker_ipv4" {
  count       = 1
  name        = "${local.cluster_name}-worker-${count.index + 1}-ipv4"
  datacenter  = "nbg1-dc3"
  type        = "ipv4"
  auto_delete = false
  labels      = { cluster = local.cluster_name, role = "worker" }
}

resource "hcloud_server" "control_planes" {
  for_each     = local.control_planes
  name         = each.key
  labels       = { cluster = local.cluster_name, role = "control-plane" }
  firewall_ids = [hcloud_firewall.this.id]
  image        = "debian-12"
  location     = "nbg1"
  server_type  = "cpx31"
  user_data    = "#cloud-config"

  network {
    network_id = hcloud_network.this.id
    ip         = each.value.private_ip
  }

  public_net {
    ipv4_enabled = true
    ipv4         = hcloud_primary_ip.control_plane_ipv4[each.value.index].id
    ipv6_enabled = true
  }

  depends_on = [hcloud_network_subnet.nodes]
}

resource "hcloud_server" "workers" {
  for_each     = local.workers
  name         = each.key
  labels       = { cluster = local.cluster_name, role = "worker" }
  firewall_ids = [hcloud_firewall.this.id]
  image        = "debian-12"
  location     = "nbg1"
  server_type  = "cpx31"
  user_data    = "#cloud-config"

  network {
    network_id = hcloud_network.this.id
    ip         = each.value.private_ip
  }

  public_net {
    ipv4_enabled = true
    ipv4         = hcloud_primary_ip.worker_ipv4[each.value.index].id
    ipv6_enabled = true
  }

  depends_on = [hcloud_network_subnet.nodes]
}
