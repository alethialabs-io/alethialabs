# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# Who may supply the client IP. Direct mode trusts no proxy, so the boot script must never set
# ALETHIA_TRUSTED_PROXIES; tunnel mode sets it to the Docker bridge gateway the host cloudflared
# connects from, and to nothing broader. The Caddy behaviour itself is proven by
# scripts/ci/selfhost-caddy-client-ip-test.sh. Run with `tofu init -backend=false && tofu test`.

variables {
  alethia_version = "1.2.3"
  domain          = "alethia.example.com"
  acme_email      = ""
  tunnel_token    = null
}

run "direct_mode_trusts_no_proxy" {
  command = plan

  assert {
    condition     = !strcontains(output.bootstrap_script, "ALETHIA_TRUSTED_PROXIES")
    error_message = "direct mode must not set ALETHIA_TRUSTED_PROXIES: a client-supplied CF-Connecting-IP must never be read."
  }
}

run "tunnel_mode_trusts_exactly_the_bridge_gateway" {
  command = plan

  variables {
    ingress_mode = "cloudflare_tunnel"
    tunnel_token = "test-token"
  }

  assert {
    condition     = strcontains(output.bootstrap_script, "env_set ALETHIA_TRUSTED_PROXIES \"$trusted_proxies\" .env")
    error_message = "tunnel mode must write ALETHIA_TRUSTED_PROXIES for Caddy."
  }
  assert {
    condition     = strcontains(output.bootstrap_script, "{{range .NetworkSettings.Networks}}{{.Gateway}} {{end}}") && strcontains(output.bootstrap_script, "$gateway/32")
    error_message = "the trusted range must be the caddy container's bridge gateway as a single /32, nothing broader."
  }
  assert {
    condition     = !strcontains(output.bootstrap_script, "private_ranges") && !strcontains(output.bootstrap_script, "0.0.0.0/0")
    error_message = "tunnel mode must not trust a broad range."
  }
  assert {
    # `$${` is HCL's escape for a literal `${`: the rendered shell line, with one dollar sign.
    condition     = strcontains(output.bootstrap_script, "trusted_proxies=\"$${trusted_proxies:+$trusted_proxies }$gateway/32\"")
    error_message = "the rendered script must keep the shell expansion intact (the template escape must render as a single dollar sign)."
  }
  assert {
    condition     = strcontains(output.bootstrap_script, "compose up -d caddy")
    error_message = "Caddy must be recreated so it reads the new trusted address."
  }
}
