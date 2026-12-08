# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only

output "instance_name" {
  description = "VM name. Shell: gcloud compute ssh <name> --zone <zone> --tunnel-through-iap."
  value       = google_compute_instance.alethia.name
}

output "public_ip" {
  description = "Direct mode: the static IP to point domain at (already done when cloud_dns_zone is set). Tunnel mode: the egress address only; no firewall rule lets the internet reach it."
  value       = google_compute_address.alethia.address
}

output "url" {
  description = "Where Alethia answers once the boot reports healthy."
  value       = var.domain != "" ? "https://${var.domain}" : "http://${google_compute_address.alethia.address}"
}

output "install_ref" {
  description = "The release tag the VM installed from."
  value       = module.bootstrap.install_ref
}

output "boot_status_command" {
  description = "Prints the boot outcome (`healthy` or `failed: <reason>`) over SSH through IAP, with no world-open port."
  value       = "gcloud compute ssh ${google_compute_instance.alethia.name} --project ${var.gcp_project} --zone ${var.gcp_zone} --tunnel-through-iap --command 'cat ${module.bootstrap.status_file}'"
}

output "tunnel_id" {
  description = "Tunnel mode: the Cloudflare tunnel ID. Direct mode: null."
  value       = local.tunnel ? module.tunnel[0].tunnel_id : null
}
