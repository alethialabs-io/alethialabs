# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# Posture invariants, reported at every plan. tests/posture.tftest.hcl asserts the same properties
# with mocked providers, so CI proves them without a credential.

check "no_admin_port" {
  assert {
    condition     = alltrue([for r in azurerm_network_security_rule.web : contains(["80", "443"], r.destination_port_range) && r.direction == "Inbound"])
    error_message = "Only 80 and 443 may be allowed inbound, and only in direct mode. Admin access is az vm run-command."
  }
}

check "no_web_port_in_tunnel_mode" {
  assert {
    condition     = !local.tunnel || length(azurerm_network_security_rule.web) == 0
    error_message = "Tunnel mode must have no inbound Allow rule at all."
  }
}

check "trusted_launch_enabled" {
  assert {
    condition     = azurerm_linux_virtual_machine.alethia.secure_boot_enabled && azurerm_linux_virtual_machine.alethia.vtpm_enabled
    error_message = "The VM must keep Trusted Launch (secure_boot_enabled and vtpm_enabled) on."
  }
}

check "password_login_disabled" {
  assert {
    condition     = azurerm_linux_virtual_machine.alethia.disable_password_authentication
    error_message = "Password login must stay disabled."
  }
}
