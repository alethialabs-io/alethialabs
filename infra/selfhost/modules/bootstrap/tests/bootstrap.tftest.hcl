# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# The bootstrap module renders text only, so these runs need no provider and no credential:
#   tofu init -backend=false && tofu test
# from infra/selfhost/modules/bootstrap.

variables {
  alethia_version = "1.2.3"
  domain          = ""
  acme_email      = ""
  tunnel_token    = null
}

run "direct_installs_the_pinned_release" {
  command = plan

  variables {
    domain     = "alethia.example.com"
    acme_email = "ops@example.com"
  }

  assert {
    condition     = output.install_ref == "v1.2.3"
    error_message = "the install ref must be the release tag v<alethia_version>."
  }
  assert {
    condition     = strcontains(output.bootstrap_script, "INSTALL_REF='v1.2.3'") && strcontains(output.bootstrap_script, "ALETHIA_VERSION_PIN='1.2.3'")
    error_message = "the boot script must carry the tag ref and ALETHIA_VERSION."
  }
  assert {
    condition     = strcontains(output.bootstrap_script, "--branch \"$INSTALL_REF\"") && strcontains(output.bootstrap_script, "ALETHIA_VERSION=\"$ALETHIA_VERSION_PIN\"")
    error_message = "the clone and the installer must both use the pinned ref and version."
  }
  assert {
    condition     = strcontains(output.bootstrap_script, "sh deploy/install.sh")
    error_message = "the boot script must run deploy/install.sh (secrets generated, preflight run)."
  }
  assert {
    condition     = strcontains(output.bootstrap_script, "INSTALL_DOMAIN='alethia.example.com'")
    error_message = "direct mode passes the domain to the installer, so Caddy obtains the certificate."
  }
  assert {
    condition     = !strcontains(output.bootstrap_script, "cloudflared")
    error_message = "direct mode must not install or mention cloudflared."
  }
  assert {
    condition     = !strcontains(output.cloud_init, "/etc/cloudflared")
    error_message = "direct mode must write no tunnel file."
  }
  assert {
    condition     = strcontains(output.bootstrap_script, "/api/health") && strcontains(output.bootstrap_script, "status = 'ONLINE'")
    error_message = "the boot script must wait for health and for the bundled runner."
  }
  assert {
    condition     = startswith(output.cloud_init, "#cloud-config\n")
    error_message = "the user data must be a #cloud-config document."
  }
}

# No floating ref anywhere in what the VM runs.
run "no_floating_ref" {
  command = plan

  assert {
    condition = alltrue([
      for needle in ["REF=main", "--branch main", "/main/", ":latest", "=latest", "'latest'"] :
      !strcontains(output.cloud_init, needle)
    ])
    error_message = "the cloud-init must not reference main or latest."
  }
  # Any hostname under alethialabs.io (get., app., the apex). The one allowed occurrence is the SPDX
  # header's copyright address, `legal@alethialabs.io`, which names no host the VM talks to.
  assert {
    condition     = !can(regex("(^|[^@])alethialabs\\.io", output.cloud_init))
    error_message = "the cloud-init must not name a hosted Alethia domain."
  }
}

run "tunnel_runs_cloudflared_on_the_host" {
  command = plan

  variables {
    ingress_mode = "cloudflare_tunnel"
    domain       = "alethia.example.com"
    tunnel_token = "mock-tunnel-token"
  }

  assert {
    condition     = strcontains(output.cloud_init, "/etc/systemd/system/cloudflared-alethia.service") && strcontains(output.bootstrap_script, "systemctl enable --now cloudflared-alethia.service")
    error_message = "tunnel mode must install cloudflared as a host systemd service."
  }
  assert {
    condition     = strcontains(output.cloud_init, "TUNNEL_TOKEN=mock-tunnel-token")
    error_message = "tunnel mode must write the token into the root-only environment file."
  }
  assert {
    condition     = !strcontains(output.bootstrap_script, "mock-tunnel-token")
    error_message = "the token must not be in the boot script, which is not a secret file."
  }
  assert {
    condition     = strcontains(output.bootstrap_script, "INSTALL_DOMAIN=''") && strcontains(output.bootstrap_script, "PUBLIC_DOMAIN='alethia.example.com'")
    error_message = "tunnel mode installs with no domain (plain HTTP behind the tunnel) and sets the public URL afterwards."
  }
  assert {
    condition     = !strcontains(output.cloud_init, "docker-compose.cloudflared") && !strcontains(output.bootstrap_script, "-f deploy/selfhost/cloudflared")
    error_message = "tunnel mode must not change the compose bundle."
  }
}

run "refuses_latest" {
  command = plan
  variables {
    alethia_version = "latest"
  }
  expect_failures = [var.alethia_version]
}

run "refuses_main" {
  command = plan
  variables {
    alethia_version = "main"
  }
  expect_failures = [var.alethia_version]
}

run "refuses_a_leading_v" {
  command = plan
  variables {
    alethia_version = "v1.2.3"
  }
  expect_failures = [var.alethia_version]
}

run "accepts_a_prerelease" {
  command = plan
  variables {
    alethia_version = "1.0.0-alpha.4"
  }
  assert {
    condition     = output.install_ref == "v1.0.0-alpha.4"
    error_message = "a prerelease version must be accepted as is."
  }
}

run "refuses_a_shell_character_in_acme_email" {
  command = plan
  variables {
    acme_email = "ops'@example.com"
  }
  expect_failures = [var.acme_email]
}

run "tunnel_without_token_is_refused" {
  command = plan
  variables {
    ingress_mode = "cloudflare_tunnel"
    domain       = "alethia.example.com"
  }
  expect_failures = [output.cloud_init]
}

run "token_in_direct_mode_is_refused" {
  command = plan
  variables {
    tunnel_token = "mock-tunnel-token"
  }
  expect_failures = [output.cloud_init]
}
