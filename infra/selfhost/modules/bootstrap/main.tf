# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# The cloud-init every infra/selfhost/<cloud> stack boots its VM with. It does what the one-command
# installer does, at a pinned release, and then proves it worked:
#   1. installs Docker;
#   2. clones the repository at tag v<alethia_version> and runs deploy/install.sh with
#      ALETHIA_VERSION=<alethia_version>, so secrets are generated and preflight passes;
#   3. in cloudflare_tunnel mode, runs cloudflared as a host systemd service from the tunnel token
#      (the compose bundle itself is unchanged);
#   4. waits for /api/health and for the bundled runner, and records `healthy` or `failed: <reason>`
#      in /var/lib/alethia-bootstrap/status.
# The cloud wrappers own everything that differs per cloud: the VM, firewall, disk, admin access and
# optional DNS.

locals {
  tunnel      = var.ingress_mode == "cloudflare_tunnel"
  install_ref = "v${var.alethia_version}"

  # Tunnel mode runs the installer with no domain: Caddy then serves plain HTTP on :80 for cloudflared
  # and asks no certificate authority for a certificate it could not complete a challenge for.
  install_domain = local.tunnel ? "" : var.domain

  bootstrap_script = templatefile("${path.module}/templates/alethia-bootstrap.sh.tftpl", {
    alethia_version        = var.alethia_version
    install_ref            = local.install_ref
    repo_url               = var.repo_url
    domain                 = var.domain
    install_domain         = local.install_domain
    acme_email             = var.acme_email
    health_timeout_seconds = var.health_timeout_seconds
    tunnel                 = local.tunnel
  })

  cloudflared_unit = <<-EOT
    [Unit]
    Description=Cloudflare tunnel connector for Alethia
    After=network-online.target docker.service
    Wants=network-online.target

    [Service]
    # TUNNEL_TOKEN; the file is root-only and read by systemd before the service drops privileges.
    EnvironmentFile=/etc/cloudflared/alethia.env
    ExecStart=/usr/bin/cloudflared --no-autoupdate tunnel run
    DynamicUser=yes
    NoNewPrivileges=yes
    Restart=on-failure
    RestartSec=5

    [Install]
    WantedBy=multi-user.target
  EOT

  tunnel_files = local.tunnel ? [
    {
      path        = "/etc/cloudflared/alethia.env"
      permissions = "0600"
      owner       = "root:root"
      content     = "TUNNEL_TOKEN=${coalesce(var.tunnel_token, "unset")}\n"
    },
    {
      path        = "/etc/systemd/system/cloudflared-alethia.service"
      permissions = "0644"
      owner       = "root:root"
      content     = local.cloudflared_unit
    },
  ] : []

  cloud_config = {
    package_update = true
    write_files = concat([
      {
        path        = "/usr/local/sbin/alethia-bootstrap"
        permissions = "0700"
        owner       = "root:root"
        content     = local.bootstrap_script
      },
    ], local.tunnel_files)
    runcmd = [["/usr/local/sbin/alethia-bootstrap"]]
  }

  cloud_init = "#cloud-config\n${yamlencode(local.cloud_config)}"
}
