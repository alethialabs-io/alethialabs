# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# Alethia, self-hosted on one Hetzner Cloud server in YOUR Hetzner project. The server boots
# infra/selfhost/modules/bootstrap's cloud-init, which installs the pinned release with
# deploy/install.sh and waits until it is healthy. This file owns only what is Hetzner's:
#   · the server (x86, Ubuntu 24.04, Hetzner backups on by default);
#   · the firewall, attached at creation so it is in force before first boot: 80 and 443 in direct
#     mode, nothing at all in tunnel mode, and port 22 ONLY from the ranges you list in
#     ssh_allowed_cidrs (empty by choice: then no port is open at all);
#   · admin access: your SSH key, from those ranges only;
#   · optional DNS: an A record in your own Hetzner DNS zone.
# This stack is NOT the hosted production stack (infra/cp-hetzner, owned elsewhere): it shares no
# directory, name or state key with it.

locals {
  tunnel = var.ingress_mode == "cloudflare_tunnel"

  labels = {
    project = "alethia"
    role    = "selfhost-hetzner"
    managed = "opentofu"
  }

  # Direct mode only: Caddy needs 80 for the ACME HTTP challenge and the redirect, and 443 to serve.
  web_ports = var.ingress_mode == "cloudflare_tunnel" ? [] : ["80", "443"]

  # The record's name inside the zone: "@" at the apex, otherwise the labels before the zone name.
  dns_record_name = var.hetzner_dns_zone == null ? null : (
    var.domain == var.hetzner_dns_zone ? "@" : trimsuffix(var.domain, ".${var.hetzner_dns_zone}")
  )
}

# ── Cloudflare tunnel (tunnel mode only) ──────────────────────────────────────
module "tunnel" {
  source = "../modules/cloudflare-tunnel"
  count  = local.tunnel ? 1 : 0

  account_id = var.cloudflare.account_id
  zone_id    = var.cloudflare.zone_id
  domain     = var.domain
  name       = "${var.name}-hetzner"
}

module "bootstrap" {
  source = "../modules/bootstrap"

  alethia_version = var.alethia_version
  domain          = var.domain
  acme_email      = var.acme_email
  ingress_mode    = var.ingress_mode
  tunnel_token    = local.tunnel ? module.tunnel[0].tunnel_token : null
}

# ── Admin access: your SSH key ────────────────────────────────────────────────
resource "hcloud_ssh_key" "admin" {
  name       = var.name
  public_key = var.ssh_public_key
  labels     = local.labels
}

# ── Firewall ──────────────────────────────────────────────────────────────────
# A Hetzner firewall drops every inbound packet no rule allows, and allows all outbound while it has
# no outbound rule. So the closed posture is the absence of inbound rules: tunnel mode with no
# ssh_allowed_cidrs has none at all.
resource "hcloud_firewall" "alethia" {
  name   = var.name
  labels = local.labels

  # Public web ingress is the product in direct mode: Caddy serves HTTPS to the world and answers
  # the ACME challenge on 80.
  dynamic "rule" {
    for_each = local.web_ports
    content {
      description = "Alethia web (${rule.value}) for Caddy"
      direction   = "in"
      protocol    = "tcp"
      port        = rule.value
      source_ips  = ["0.0.0.0/0", "::/0"]
    }
  }

  # SSH from your own ranges only, and only while you list one. ssh_allowed_cidrs refuses any range
  # wider than a /16 (IPv4) or a /32 (IPv6).
  dynamic "rule" {
    for_each = length(var.ssh_allowed_cidrs) > 0 ? [var.ssh_allowed_cidrs] : []
    content {
      description = "SSH from the operator's own ranges"
      direction   = "in"
      protocol    = "tcp"
      port        = "22"
      source_ips  = rule.value
    }
  }
}

# ── The server ────────────────────────────────────────────────────────────────
resource "hcloud_server" "alethia" {
  name         = var.name
  server_type  = var.server_type
  image        = "ubuntu-24.04"
  location     = var.location
  ssh_keys     = [hcloud_ssh_key.admin.id]
  firewall_ids = [hcloud_firewall.alethia.id]
  backups      = var.backups
  user_data    = module.bootstrap.cloud_init
  labels       = local.labels

  # IPv4 for the DNS record and for egress (GHCR and GitHub are not reliably reachable over IPv6
  # alone); IPv6 is free.
  public_net {
    ipv4_enabled = true
    ipv6_enabled = true
  }

  lifecycle {
    precondition {
      condition     = !local.tunnel || (var.cloudflare != null && var.domain != "")
      error_message = "ingress_mode = \"cloudflare_tunnel\" needs domain and cloudflare = { account_id, zone_id }."
    }
    precondition {
      condition     = var.hetzner_dns_zone == null || (!local.tunnel && var.domain != "" && (var.domain == coalesce(var.hetzner_dns_zone, "-") || endswith(var.domain, ".${coalesce(var.hetzner_dns_zone, "-")}")))
      error_message = "hetzner_dns_zone creates an A record for domain in direct mode: domain must be set and be the zone apex or inside the zone, or pass hetzner_dns_zone = null (tunnel mode makes its own record at Cloudflare)."
    }

    # The local disk IS the data, and on Hetzner a change to any of these replaces the server:
    # user_data (cloud-init runs once anyway), image (an operator-pinned name today, but a changed
    # one must not rebuild) and ssh_keys (a rotated key). Upgrades go through deploy/install.sh on the
    # server (README.md, "Upgrade"); a new key goes into authorized_keys over SSH.
    ignore_changes = [user_data, image, ssh_keys]
  }
}

resource "hcloud_zone_rrset" "alethia" {
  count = !local.tunnel && var.hetzner_dns_zone != null ? 1 : 0

  zone    = var.hetzner_dns_zone
  name    = local.dns_record_name
  type    = "A"
  ttl     = 300
  records = [{ value = hcloud_server.alethia.ipv4_address }]
}
