# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only

output "cloud_init" {
  description = "The rendered #cloud-config document. Pass it to the VM as user data (base64-encode it where the cloud asks). Sensitive in tunnel mode, because it carries the tunnel token."
  value       = local.cloud_init
  sensitive   = true

  precondition {
    condition     = !local.tunnel || (var.tunnel_token != null && var.domain != "")
    error_message = "ingress_mode = \"cloudflare_tunnel\" needs both tunnel_token and domain."
  }
  precondition {
    condition     = local.tunnel || var.tunnel_token == null
    error_message = "tunnel_token is set but ingress_mode is \"direct\": nothing would use it. Set ingress_mode = \"cloudflare_tunnel\" or drop the token."
  }
}

output "install_ref" {
  description = "The git ref the VM installs from: tag v<alethia_version>."
  value       = local.install_ref
}

output "bootstrap_script" {
  description = "The boot script cloud-init runs (no secret in it; the tunnel token lives in a separate root-only file). Exposed for tests and for reading."
  value       = local.bootstrap_script
}

output "status_file" {
  description = "Where the VM records the outcome of the boot: `healthy`, or `failed: <reason>`."
  value       = "/var/lib/alethia-bootstrap/status"
}
