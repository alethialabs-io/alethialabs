# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only

output "cloud_init" {
  description = "The rendered #cloud-config document. Pass it to the VM as user data (base64-encode it where the cloud asks). Sensitive, because with an inline tunnel_token it carries the token (with tunnel_token_source it does not)."
  value       = local.cloud_init
  sensitive   = true

  precondition {
    condition     = !local.tunnel || ((var.tunnel_token != null) != (var.tunnel_token_source != null) && var.domain != "")
    error_message = "ingress_mode = \"cloudflare_tunnel\" needs domain and exactly one of tunnel_token or tunnel_token_source."
  }
  precondition {
    condition     = local.tunnel || (var.tunnel_token == null && var.tunnel_token_source == null)
    error_message = "tunnel_token or tunnel_token_source is set but ingress_mode is \"direct\": nothing would use it. Set ingress_mode = \"cloudflare_tunnel\" or drop it."
  }
}

output "install_ref" {
  description = "The git ref the VM installs from: tag v<alethia_version>."
  value       = local.install_ref
}

output "bootstrap_script" {
  description = "The boot script cloud-init runs (no secret in it; the tunnel token is a separate root-only file, written from the user data or fetched by the cloudflared service). Exposed for tests and for reading."
  value       = local.bootstrap_script
}

output "tunnel_token_fetch_script" {
  description = "With tunnel_token_source: the script the cloudflared service runs before it starts to read the token from the secret store. Holds no secret. Null otherwise. Exposed for tests and for reading."
  value       = local.token_fetch_script
}

output "status_file" {
  description = "Where the VM records the outcome of the boot: `healthy`, or `failed: <reason>`."
  value       = "/var/lib/alethia-bootstrap/status"
}
