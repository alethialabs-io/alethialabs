# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only

output "resource_group_name" {
  description = "Resource group holding every resource of this stack."
  value       = azurerm_resource_group.alethia.name
}

output "vm_name" {
  description = "VM name. Admin: az vm run-command invoke -g <resource group> -n <vm> --command-id RunShellScript --scripts '...'; break-glass: the Serial Console."
  value       = azurerm_linux_virtual_machine.alethia.name
}

output "public_ip" {
  description = "Direct mode: the address to point domain at (already done when dns_zone is set). Tunnel mode: the egress address only; no inbound Allow rule reaches it."
  value       = azurerm_public_ip.alethia.ip_address
}

output "url" {
  description = "Where Alethia answers once the boot reports healthy."
  value       = var.domain != "" ? "https://${var.domain}" : "http://${azurerm_public_ip.alethia.ip_address}"
}

output "install_ref" {
  description = "The release tag the VM installed from."
  value       = module.bootstrap.install_ref
}

output "boot_status_command" {
  description = "Prints the boot outcome (`healthy` or `failed: <reason>`) through the VM agent, with no open port."
  value       = "az vm run-command invoke -g ${azurerm_resource_group.alethia.name} -n ${azurerm_linux_virtual_machine.alethia.name} --command-id RunShellScript --scripts 'cat ${module.bootstrap.status_file}'"
}

output "tunnel_id" {
  description = "Tunnel mode: the Cloudflare tunnel ID. Direct mode: null."
  value       = local.tunnel ? module.tunnel[0].tunnel_id : null
}
