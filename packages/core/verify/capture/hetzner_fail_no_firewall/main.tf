# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# Source of testdata/corpus/hetzner_fail_no_firewall.json. Captured by scripts/ci/capture-plan-fixtures.sh.

terraform {
  required_providers {
    hcloud = {
      source  = "hetznercloud/hcloud"
      version = "1.66.0"
    }
  }
}

resource "hcloud_network" "this" {
  name     = "demo"
  ip_range = "10.100.0.0/16"
}

resource "hcloud_server" "control_plane" {
  name        = "demo-cp-1"
  labels      = { cluster = "demo", role = "control-plane" }
  image       = "debian-12"
  location    = "nbg1"
  server_type = "cpx31"
  user_data   = "#cloud-config"
}
