# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# alethialabs.io control plane — a single Hetzner VPS running the self-host
# bundle (app · docs · postgres · s3 · runner) behind Caddy. Cheapest viable
# footprint: one ARM box + one data volume; no managed services.

locals {
  labels = {
    project     = "alethia"
    role        = "control-plane"
    managed     = "opentofu"
    Service     = "alethia-control-plane"
    Environment = var.environment
  }
}

resource "hcloud_ssh_key" "deploy" {
  name       = "alethia-deploy"
  public_key = var.ssh_public_key
}

# No public ingress by default. The control plane is fronted by a Cloudflare Tunnel (cloudflared
# dials OUT to Cloudflare's edge), and the deploy reaches the box through it too, so the firewall
# carries no inbound rule. A port-22 rule exists only while ssh_allowed_cidrs is non-empty
# (break-glass).
resource "hcloud_firewall" "web" {
  name = "alethia-cp"

  dynamic "rule" {
    for_each = length(var.ssh_allowed_cidrs) > 0 ? [var.ssh_allowed_cidrs] : []
    content {
      direction  = "in"
      protocol   = "tcp"
      port       = "22"
      source_ips = rule.value
    }
  }
}

# Data volume — Postgres + object storage live here so they survive a server
# rebuild. Mounted + wired into Docker's data-root by cloud-init.
resource "hcloud_volume" "data" {
  name     = "alethia-data"
  size     = var.data_volume_size
  location = var.location
  format   = "ext4"
  labels   = local.labels

  # Holds production Postgres. Two independent guards against losing it: Hetzner refuses a delete
  # while delete_protection is on, and tofu refuses any plan that would destroy (or replace) it.
  # Removing either is a deliberate two-step — see "Delete protection" in README.md.
  delete_protection = true

  lifecycle {
    prevent_destroy = true
  }
}

resource "hcloud_server" "cp" {
  name        = "alethia-cp"
  server_type = var.server_type
  image       = var.image
  location    = var.location
  ssh_keys    = [hcloud_ssh_key.deploy.id]
  backups     = true # Hetzner server backups for off-box durability (+20%).
  labels      = local.labels

  # Hetzner refuses a delete or a rebuild while these are on (the provider requires the two to be
  # equal). Together with prevent_destroy below, a change to user_data, image or location fails the
  # plan instead of silently replacing the box. See "Delete protection" in README.md.
  delete_protection  = true
  rebuild_protection = true

  # No volume.linux_device reference here (that would create a server↔volume
  # cycle); cloud-init discovers the mounted volume by glob instead.
  user_data = templatefile("${path.module}/templates/cloud-init.yaml.tftpl", {
    repo_url = var.repo_url
  })

  lifecycle {
    prevent_destroy = true
    ignore_changes  = [ssh_keys] # don't rebuild the box if the key rotates
  }
}

resource "hcloud_volume_attachment" "data" {
  volume_id = hcloud_volume.data.id
  server_id = hcloud_server.cp.id
  automount = true
}

# Actually enforce the SSH-only firewall on the box.
resource "hcloud_firewall_attachment" "cp" {
  firewall_id = hcloud_firewall.web.id
  server_ids  = [hcloud_server.cp.id]
}

# ── Cloudflare Tunnel ──────────────────────────────────────────────────────────
# The origin is never exposed: cloudflared (a compose service on the box) dials OUT
# to Cloudflare and forwards the tunnel's ingress to Caddy over the internal network.
# TLS terminates at Cloudflare's edge. `config_src = "cloudflare"` = remotely-managed
# config, so the connector only needs the token (see the tunnel_token output → the
# TUNNEL_TOKEN env in ALETHIA_DOTENV).
resource "random_id" "tunnel_secret" {
  byte_length = 35
}

resource "cloudflare_zero_trust_tunnel_cloudflared" "cp" {
  account_id = var.cloudflare_account_id
  name       = "alethia-cp"
  secret     = random_id.tunnel_secret.b64_std
  config_src = "cloudflare"
}

resource "cloudflare_zero_trust_tunnel_cloudflared_config" "cp" {
  account_id = var.cloudflare_account_id
  tunnel_id  = cloudflare_zero_trust_tunnel_cloudflared.cp.id

  config {
    # Both the apex and www forward to Caddy, which stitches console + marketing +
    # docs + blog into the one origin.
    ingress_rule {
      hostname = var.domain
      service  = "http://caddy:80"
    }
    ingress_rule {
      hostname = "www.${var.domain}"
      service  = "http://caddy:80"
    }
    # Internal staff support dashboard (the staff app, alethialabs-io/web). Also forwards to Caddy, which host-routes
    # admin.<domain> → the admin container; Cloudflare Access gates who may reach it.
    ingress_rule {
      hostname = "admin.${var.domain}"
      service  = "http://caddy:80"
    }
    # get.<domain> serves the CLI install scripts. Also forwards to Caddy, which
    # host-routes get.<domain> → the console (curl … | sh, install.ps1).
    ingress_rule {
      hostname = "get.${var.domain}"
      service  = "http://caddy:80"
    }
    # Required catch-all.
    ingress_rule {
      service = "http_status:404"
    }
  }
}

# DNS — proxied CNAMEs onto the tunnel (Cloudflare flattens the apex CNAME). Proxied
# is mandatory for cfargotunnel.com targets; ttl must be 1 (auto) when proxied.
resource "cloudflare_record" "apex" {
  zone_id = var.cloudflare_zone_id
  name    = "@"
  type    = "CNAME"
  content = "${cloudflare_zero_trust_tunnel_cloudflared.cp.id}.cfargotunnel.com"
  proxied = true
  ttl     = 1
}

resource "cloudflare_record" "www" {
  zone_id = var.cloudflare_zone_id
  name    = "www"
  type    = "CNAME"
  content = "${cloudflare_zero_trust_tunnel_cloudflared.cp.id}.cfargotunnel.com"
  proxied = true
  ttl     = 1
}

# admin.<domain> — the internal staff support dashboard, onto the same tunnel. Put a
# Cloudflare Zero-Trust Access application in front of this hostname (staff-email allowlist)
# before it serves; the app itself trusts the Cf-Access-Authenticated-User-Email header.
resource "cloudflare_record" "admin" {
  zone_id = var.cloudflare_zone_id
  name    = "admin"
  type    = "CNAME"
  content = "${cloudflare_zero_trust_tunnel_cloudflared.cp.id}.cfargotunnel.com"
  proxied = true
  ttl     = 1
}

# get.<domain> — the CLI install-script host (curl … | sh, install.ps1), onto the
# same tunnel. Caddy host-routes it to the console; no Access app (it's public).
resource "cloudflare_record" "get" {
  zone_id = var.cloudflare_zone_id
  name    = "get"
  type    = "CNAME"
  content = "${cloudflare_zero_trust_tunnel_cloudflared.cp.id}.cfargotunnel.com"
  proxied = true
  ttl     = 1
}
