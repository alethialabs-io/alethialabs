# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only

output "server_name" {
  description = "Server name (hcloud server describe <name>)."
  value       = hcloud_server.alethia.name
}

output "public_ip" {
  description = "Direct mode: the IPv4 address to point domain at (already done when hetzner_dns_zone is set). Tunnel mode: the egress address only; the firewall lets no web traffic reach it."
  value       = hcloud_server.alethia.ipv4_address
}

output "url" {
  description = "Where Alethia answers once the boot reports healthy."
  value       = var.domain != "" ? "https://${var.domain}" : "http://${hcloud_server.alethia.ipv4_address}"
}

output "install_ref" {
  description = "The release tag the server installed from."
  value       = module.bootstrap.install_ref
}

output "boot_status_command" {
  description = "Prints the boot outcome (`healthy` or `failed: <reason>`). Needs your address in ssh_allowed_cidrs; with none, read the file from the Hetzner console."
  value       = "ssh root@${hcloud_server.alethia.ipv4_address} cat ${module.bootstrap.status_file}"
}

output "tunnel_id" {
  description = "Tunnel mode: the Cloudflare tunnel ID. Direct mode: null."
  value       = local.tunnel ? module.tunnel[0].tunnel_id : null
}
