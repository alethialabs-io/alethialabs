# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# Providers are mocked, so this needs no Cloudflare account:
#   tofu init -backend=false && tofu test
# from infra/selfhost/modules/cloudflare-tunnel.

mock_provider "cloudflare" {}
mock_provider "random" {}

variables {
  account_id = "0123456789abcdef0123456789abcdef"
  zone_id    = "fedcba9876543210fedcba9876543210"
  domain     = "alethia.example.com"
  name       = "alethia-selfhost-test"
}

run "routes_the_domain_to_caddy_on_the_host" {
  command = plan

  assert {
    condition     = cloudflare_zero_trust_tunnel_cloudflared.this.config_src == "cloudflare"
    error_message = "the tunnel must use remotely managed config, so the VM needs only the token."
  }
  assert {
    condition     = cloudflare_zero_trust_tunnel_cloudflared_config.this.config.ingress[0].hostname == "alethia.example.com" && cloudflare_zero_trust_tunnel_cloudflared_config.this.config.ingress[0].service == "http://localhost:80"
    error_message = "the tunnel must route the domain to Caddy on the host's port 80 (cloudflared is a host service)."
  }
  assert {
    condition     = cloudflare_zero_trust_tunnel_cloudflared_config.this.config.ingress[1].service == "http_status:404"
    error_message = "the ingress must end with the catch-all 404."
  }
  assert {
    condition     = cloudflare_dns_record.this.type == "CNAME" && cloudflare_dns_record.this.proxied && cloudflare_dns_record.this.name == "alethia.example.com"
    error_message = "the record must be a proxied CNAME for the domain."
  }
}
