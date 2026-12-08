# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only

output "instance_id" {
  description = "EC2 instance ID. Shell: aws ssm start-session --target <id>."
  value       = aws_instance.alethia.id
}

output "public_ip" {
  description = "Direct mode: the Elastic IP to point domain at (already done when route53_zone_id is set). Tunnel mode: the egress address only; nothing inbound reaches it."
  value       = aws_eip.alethia.public_ip
}

output "url" {
  description = "Where Alethia answers once the boot reports healthy."
  value       = var.domain != "" ? "https://${var.domain}" : "http://${aws_eip.alethia.public_ip}"
}

output "install_ref" {
  description = "The release tag the instance installed from."
  value       = module.bootstrap.install_ref
}

output "boot_status_command" {
  description = "Prints the boot outcome (`healthy` or `failed: <reason>`) through SSM, with no open port."
  value       = "aws ssm send-command --region ${var.aws_region} --instance-ids ${aws_instance.alethia.id} --document-name AWS-RunShellScript --parameters 'commands=[\"cat ${module.bootstrap.status_file}\"]'"
}

output "tunnel_id" {
  description = "Tunnel mode: the Cloudflare tunnel ID. Direct mode: null."
  value       = local.tunnel ? module.tunnel[0].tunnel_id : null
}
