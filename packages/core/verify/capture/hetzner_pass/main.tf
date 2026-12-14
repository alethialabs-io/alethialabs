# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# Source of testdata/corpus/hetzner_pass.json. Captured by scripts/ci/capture-plan-fixtures.sh.

terraform {
  required_providers {
    hcloud = {
      source  = "hetznercloud/hcloud"
      version = "1.66.0"
    }
  }
}

locals {
  cluster_name = "demo"
  network_cidr = "10.100.0.0/16"
  admin_cidr   = ["203.0.113.0/24"]
}

resource "hcloud_network" "this" {
  name     = local.cluster_name
  ip_range = local.network_cidr
  labels   = { cluster = local.cluster_name }
}

resource "hcloud_firewall" "this" {
  name   = local.cluster_name
  labels = { cluster = local.cluster_name }
  rule {
    description = "Kubernetes API server (admin range)"
    direction   = "in"
    port        = "6443"
    protocol    = "tcp"
    source_ips  = local.admin_cidr
  }
  rule {
    description = "Talos apid (admin range)"
    direction   = "in"
    port        = "50000-50001"
    protocol    = "tcp"
    source_ips  = local.admin_cidr
  }
  rule {
    description = "Intra-cluster TCP (private network)"
    direction   = "in"
    port        = "any"
    protocol    = "tcp"
    source_ips  = [local.network_cidr]
  }
}

resource "hcloud_server" "control_planes" {
  for_each     = { "demo-cp-1" = { private_ip = "10.100.0.101" } }
  name         = each.key
  labels       = { cluster = local.cluster_name, role = "control-plane" }
  firewall_ids = [hcloud_firewall.this.id]
  image        = "debian-12"
  location     = "nbg1"
  server_type  = "cpx31"
  user_data    = "#cloud-config"
}

resource "hcloud_server" "workers" {
  for_each     = { "demo-worker-1" = { private_ip = "10.100.0.201" } }
  name         = each.key
  labels       = { cluster = local.cluster_name, role = "worker" }
  firewall_ids = [hcloud_firewall.this.id]
  image        = "debian-12"
  location     = "nbg1"
  server_type  = "cpx31"
  user_data    = "#cloud-config"
}
