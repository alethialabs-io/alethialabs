# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# Source of testdata/corpus/hetzner_fail_decoy_attachment.json. Captured by scripts/ci/capture-plan-fixtures.sh.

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
    description = "Kubernetes API server"
    direction   = "in"
    port        = "6443"
    protocol    = "tcp"
    source_ips  = ["10.100.0.0/16"]
  }
}

resource "hcloud_server" "covered" {
  name        = "demo-covered"
  image       = "debian-12"
  location    = "nbg1"
  server_type = "cpx31"
  user_data   = "#cloud-config"
}

resource "hcloud_server" "bare" {
  name        = "demo-bare"
  image       = "debian-12"
  location    = "nbg1"
  server_type = "cpx31"
  user_data   = "#cloud-config"
}

# The attachment covers one server only: the other is the bare node the control must find.
resource "hcloud_firewall_attachment" "covered_only" {
  firewall_id = hcloud_firewall.this.id
  server_ids  = [hcloud_server.covered.id]
}
