# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# Posture invariants, reported at every plan. tests/posture.tftest.hcl asserts the same properties
# with mocked providers, so CI proves them without a credential.

check "inbound_is_web_or_operator_ssh" {
  assert {
    condition = alltrue([
      for r in hcloud_firewall.alethia.rule :
      r.direction == "in" && r.protocol == "tcp" && (
        contains(["80", "443"], r.port) ||
        (r.port == "22" && !contains(r.source_ips, "0.0.0.0/0") && !contains(r.source_ips, "::/0"))
      )
    ])
    error_message = "Only 80 and 443 may be open to the world. Port 22 may accept only the operator's own ranges."
  }
}

check "no_web_port_in_tunnel_mode" {
  assert {
    condition     = !local.tunnel || alltrue([for r in hcloud_firewall.alethia.rule : r.port == "22"])
    error_message = "Tunnel mode must open no web port."
  }
}

check "firewall_attached_at_creation" {
  assert {
    condition     = contains(hcloud_server.alethia.firewall_ids, tonumber(hcloud_firewall.alethia.id))
    error_message = "The firewall must be attached by the server itself, so it is in force before first boot."
  }
}
