# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# Source of testdata/corpus/hetzner_warn_udp_icmp.json. Captured by scripts/ci/capture-plan-fixtures.sh.

terraform {
  required_providers {
    hcloud = {
      source  = "hetznercloud/hcloud"
      version = "1.66.0"
    }
  }
}

resource "hcloud_firewall" "this" {
  name = "demo"
  rule {
    description = "world-open UDP 22 (not SSH; SSH is TCP)"
    direction   = "in"
    port        = "22"
    protocol    = "udp"
    source_ips  = ["0.0.0.0/0", "::/0"]
  }
  rule {
    description = "world-open ICMP (portless)"
    direction   = "in"
    protocol    = "icmp"
    source_ips  = ["0.0.0.0/0", "::/0"]
  }
}

resource "hcloud_server" "node" {
  name         = "demo-node-1"
  firewall_ids = [hcloud_firewall.this.id]
  image        = "debian-12"
  location     = "nbg1"
  server_type  = "cpx31"
  user_data    = "#cloud-config"
}
