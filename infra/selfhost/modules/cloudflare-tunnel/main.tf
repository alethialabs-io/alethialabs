# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# The Cloudflare half of ingress_mode = "cloudflare_tunnel", shared by every infra/selfhost/<cloud>
# stack. A cloud wrapper calls it with count = 0 in direct mode, so a direct-mode plan holds no
# Cloudflare resource and the provider is never configured.
#
# The origin is never exposed: cloudflared runs on the VM as a host service, dials OUT to Cloudflare
# and forwards the hostname to Caddy on localhost:80. TLS terminates at Cloudflare's edge.
# config_src = "cloudflare" keeps the ingress rules here, so the VM needs only the token.

resource "random_id" "tunnel_secret" {
  byte_length = 35
}

resource "cloudflare_zero_trust_tunnel_cloudflared" "this" {
  account_id    = var.account_id
  name          = var.name
  config_src    = "cloudflare"
  tunnel_secret = random_id.tunnel_secret.b64_std
}

resource "cloudflare_zero_trust_tunnel_cloudflared_config" "this" {
  account_id = var.account_id
  tunnel_id  = cloudflare_zero_trust_tunnel_cloudflared.this.id

  config = {
    ingress = [
      {
        hostname = var.domain
        service  = "http://localhost:80"
      },
      # Required catch-all.
      {
        service = "http_status:404"
      },
    ]
  }
}

data "cloudflare_zero_trust_tunnel_cloudflared_token" "this" {
  account_id = var.account_id
  tunnel_id  = cloudflare_zero_trust_tunnel_cloudflared.this.id
}

# Proxied CNAME onto the tunnel. Proxied is mandatory for cfargotunnel.com targets; ttl 1 is "auto".
resource "cloudflare_dns_record" "this" {
  zone_id = var.zone_id
  name    = var.domain
  type    = "CNAME"
  content = "${cloudflare_zero_trust_tunnel_cloudflared.this.id}.cfargotunnel.com"
  proxied = true
  ttl     = 1
}
