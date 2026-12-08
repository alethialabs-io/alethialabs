# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# Posture invariants, reported at every plan. tests/posture.tftest.hcl asserts the same properties
# with mocked providers, so CI proves them without a credential.

check "web_rule_is_web_only" {
  assert {
    condition = alltrue([
      for r in google_compute_firewall.web :
      alltrue([for a in r.allow : a.protocol == "tcp" && toset(a.ports) == toset(["80", "443"])])
    ])
    error_message = "The web rule may open 80 and 443 only, and only in direct mode."
  }
}

check "ssh_is_iap_only" {
  assert {
    condition     = toset(google_compute_firewall.iap_ssh.source_ranges) == toset([local.iap_range])
    error_message = "Port 22 must accept Google's IAP range (${local.iap_range}) and nothing else."
  }
}

check "no_web_port_in_tunnel_mode" {
  assert {
    condition     = !local.tunnel || length(google_compute_firewall.web) == 0
    error_message = "Tunnel mode must open no web port."
  }
}

check "shielded_vm_enabled" {
  assert {
    condition = (
      google_compute_instance.alethia.shielded_instance_config[0].enable_secure_boot &&
      google_compute_instance.alethia.shielded_instance_config[0].enable_vtpm &&
      google_compute_instance.alethia.shielded_instance_config[0].enable_integrity_monitoring
    )
    error_message = "The VM must keep Shielded VM (secure boot, vTPM, integrity monitoring) on."
  }
}

check "no_identity_on_the_vm" {
  assert {
    condition     = length(google_compute_instance.alethia.service_account) == 0
    error_message = "The VM must run with no service account: nothing on it calls a Google API."
  }
}
