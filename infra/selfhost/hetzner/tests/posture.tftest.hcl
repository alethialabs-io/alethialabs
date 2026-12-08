# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# The Hetzner stack's promises, proven with mocked providers: no Hetzner token, no Cloudflare token.
#   tofu init -backend=false && tofu test
# from infra/selfhost/hetzner. Every run plans one ingress mode.

mock_provider "hcloud" {
  # Hetzner IDs are numbers; the server's ssh_keys and firewall_ids are typed accordingly.
  mock_resource "hcloud_firewall" {
    defaults = { id = "1234567" }
  }
  mock_resource "hcloud_ssh_key" {
    defaults = { id = "7654321" }
  }
  mock_resource "hcloud_server" {
    defaults = { id = "1111111", ipv4_address = "203.0.113.20" }
  }
}
mock_provider "cloudflare" {}
mock_provider "random" {}

variables {
  alethia_version   = "1.2.3"
  domain            = "alethia.example.com"
  hetzner_dns_zone  = null
  ssh_allowed_cidrs = []
  # A throwaway public key whose private half was discarded; it only has to parse.
  ssh_public_key = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMockOnlyKeyMockOnlyKeyMockOnlyKeyMockOnly mock-only"
}

run "direct_opens_only_web_ports" {
  command = plan

  assert {
    condition     = toset([for r in hcloud_firewall.alethia.rule : r.port]) == toset(["80", "443"])
    error_message = "direct mode with no ssh_allowed_cidrs opens 80 and 443 and nothing else."
  }
  assert {
    condition     = alltrue([for r in hcloud_firewall.alethia.rule : r.direction == "in" && r.protocol == "tcp"])
    error_message = "every rule is inbound TCP."
  }
  assert {
    condition     = length(module.tunnel) == 0
    error_message = "direct mode must create no Cloudflare resource."
  }
  assert {
    condition     = length(hcloud_zone_rrset.alethia) == 0
    error_message = "with hetzner_dns_zone = null, no record is created."
  }
}

run "ssh_only_from_the_listed_ranges" {
  command = plan

  variables {
    ssh_allowed_cidrs = ["198.51.100.7/32", "2001:db8::/48"]
  }

  assert {
    condition = length([
      for r in hcloud_firewall.alethia.rule : r
      if r.port == "22" && toset(r.source_ips) == toset(["198.51.100.7/32", "2001:db8::/48"])
    ]) == 1
    error_message = "port 22 accepts exactly the listed ranges."
  }
}

run "ssh_open_to_the_world_is_refused" {
  command = plan

  variables {
    ssh_allowed_cidrs = ["0.0.0.0/0"]
  }

  expect_failures = [var.ssh_allowed_cidrs]
}

run "a_wide_ipv6_range_is_refused" {
  command = plan

  variables {
    ssh_allowed_cidrs = ["2000::/3"]
  }

  expect_failures = [var.ssh_allowed_cidrs]
}

run "a_non_cidr_is_refused" {
  command = plan

  variables {
    ssh_allowed_cidrs = ["my-laptop"]
  }

  expect_failures = [var.ssh_allowed_cidrs]
}

run "posture_invariants" {
  command = plan

  assert {
    condition     = length(hcloud_server.alethia.firewall_ids) == 1 && contains(hcloud_server.alethia.firewall_ids, 1234567)
    error_message = "the server carries the firewall from creation, so it is in force before first boot."
  }
  assert {
    condition     = hcloud_server.alethia.backups
    error_message = "Hetzner backups are on by default: the local disk holds the data."
  }
  assert {
    condition     = hcloud_server.alethia.image == "ubuntu-24.04" && !startswith(hcloud_server.alethia.server_type, "cax")
    error_message = "the server is x86 Ubuntu 24.04 (the images are amd64)."
  }
  assert {
    condition     = length(hcloud_server.alethia.ssh_keys) == 1 && hcloud_server.alethia.ssh_keys[0] == "7654321"
    error_message = "admin access is the operator's key."
  }
}

run "an_arm_server_type_is_refused" {
  command = plan

  variables {
    server_type = "cax21"
  }

  expect_failures = [var.server_type]
}

run "direct_installs_the_pinned_release" {
  command = plan

  assert {
    condition     = strcontains(hcloud_server.alethia.user_data, "INSTALL_REF='v1.2.3'") && strcontains(hcloud_server.alethia.user_data, "ALETHIA_VERSION_PIN='1.2.3'")
    error_message = "the server must install tag v1.2.3 with ALETHIA_VERSION=1.2.3."
  }
  assert {
    condition     = !strcontains(hcloud_server.alethia.user_data, "cloudflared")
    error_message = "direct mode must not install cloudflared."
  }
}

run "direct_with_a_zone_creates_the_record" {
  command = plan

  variables {
    hetzner_dns_zone = "example.com"
  }

  assert {
    condition     = length(hcloud_zone_rrset.alethia) == 1 && hcloud_zone_rrset.alethia[0].type == "A" && hcloud_zone_rrset.alethia[0].name == "alethia" && hcloud_zone_rrset.alethia[0].zone == "example.com"
    error_message = "a zone creates the A record for domain, named relative to the zone."
  }
  assert {
    condition     = toset([for r in hcloud_zone_rrset.alethia[0].records : r.value]) == toset(["203.0.113.20"])
    error_message = "the record points at the server's IPv4 address."
  }
}

run "apex_record_is_at" {
  command = plan

  variables {
    domain           = "example.com"
    hetzner_dns_zone = "example.com"
  }

  assert {
    condition     = hcloud_zone_rrset.alethia[0].name == "@"
    error_message = "a domain at the zone apex is the record @."
  }
}

run "domain_outside_the_zone_is_refused" {
  command = plan

  variables {
    domain           = "alethia.other.org"
    hetzner_dns_zone = "example.com"
  }

  expect_failures = [hcloud_server.alethia]
}

run "zone_without_domain_is_refused" {
  command = plan

  variables {
    domain           = ""
    hetzner_dns_zone = "example.com"
  }

  expect_failures = [hcloud_server.alethia]
}

# `apply` against the mocks (nothing real is created): the tunnel token is read from a data source
# that waits on the tunnel's ID, so a plan cannot show the user data yet.
run "tunnel_opens_nothing" {
  command = apply

  variables {
    ingress_mode = "cloudflare_tunnel"
    cloudflare = {
      account_id = "0123456789abcdef0123456789abcdef"
      zone_id    = "fedcba9876543210fedcba9876543210"
    }
  }

  assert {
    condition     = length(hcloud_firewall.alethia.rule) == 0
    error_message = "tunnel mode with no ssh_allowed_cidrs must open no inbound port at all."
  }
  assert {
    condition     = length(module.tunnel) == 1
    error_message = "tunnel mode creates the tunnel."
  }
  assert {
    condition     = strcontains(hcloud_server.alethia.user_data, "cloudflared-alethia.service")
    error_message = "tunnel mode runs cloudflared as a host service."
  }
}

run "tunnel_without_cloudflare_is_refused" {
  command = plan

  variables {
    ingress_mode = "cloudflare_tunnel"
  }

  expect_failures = [var.cloudflare]
}

# Decoupled from the hosted service: the server is pointed at no hosted domain. The file-level half
# (state key, hosted resources) is tests/source.tftest.hcl.
run "decoupled_from_the_hosted_service" {
  command = plan

  assert {
    condition     = !can(regex("(^|[^@])alethialabs\\.io", hcloud_server.alethia.user_data))
    error_message = "the server must not be pointed at a hosted Alethia domain."
  }
}
