# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# Posture invariants, reported at every plan. tests/posture.tftest.hcl asserts the same properties
# with mocked providers, so CI proves them without a credential.

check "imdsv2_required" {
  assert {
    condition     = aws_instance.alethia.metadata_options[0].http_tokens == "required"
    error_message = "The instance must require IMDSv2 (metadata_options.http_tokens = \"required\")."
  }
}

check "root_volume_encrypted" {
  assert {
    condition     = aws_instance.alethia.root_block_device[0].encrypted
    error_message = "The root volume must be encrypted."
  }
}

check "no_admin_port" {
  assert {
    condition     = alltrue([for r in aws_vpc_security_group_ingress_rule.web : contains([80, 443], r.from_port) && r.from_port == r.to_port])
    error_message = "Only 80 and 443 may be open, and only in direct mode. Admin access is SSM Session Manager."
  }
}

check "no_web_port_in_tunnel_mode" {
  assert {
    condition     = !local.tunnel || length(aws_vpc_security_group_ingress_rule.web) == 0
    error_message = "Tunnel mode must open no inbound port at all."
  }
}
