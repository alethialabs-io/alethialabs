# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# The GCP stack's promises, proven with mocked providers: no GCP project, no Cloudflare token.
#   tofu init -backend=false && tofu test
# from infra/selfhost/gcp. Every run plans one ingress mode.

mock_provider "google" {
  mock_data "google_compute_image" {
    defaults = { self_link = "https://www.googleapis.com/compute/v1/projects/ubuntu-os-cloud/global/images/ubuntu-2404-noble-amd64-v20261201" }
  }
  mock_data "google_dns_managed_zone" {
    defaults = { dns_name = "example.com." }
  }
  mock_resource "google_compute_address" {
    defaults = { address = "203.0.113.10" }
  }
  mock_resource "google_compute_disk" {
    defaults = { self_link = "https://www.googleapis.com/compute/v1/projects/p/zones/europe-west3-a/disks/alethia-selfhost-boot" }
  }
}
mock_provider "cloudflare" {}
mock_provider "random" {}

variables {
  gcp_project       = "example-project"
  alethia_version   = "1.2.3"
  domain            = "alethia.example.com"
  cloud_dns_zone    = null
  boot_disk_kms_key = null
}

run "direct_opens_only_web_ports" {
  command = plan

  assert {
    condition     = length(google_compute_firewall.web) == 1
    error_message = "direct mode opens the web rule."
  }
  assert {
    condition = alltrue([
      for a in google_compute_firewall.web[0].allow :
      a.protocol == "tcp" && toset(a.ports) == toset(["80", "443"])
    ])
    error_message = "the web rule opens 80 and 443 over TCP and nothing else; never 22 or a range."
  }
  assert {
    condition     = length(module.tunnel) == 0
    error_message = "direct mode must create no Cloudflare resource."
  }
  assert {
    condition     = length(google_dns_record_set.alethia) == 0
    error_message = "with cloud_dns_zone = null, no record is created."
  }
}

run "admin_access_is_iap_only" {
  command = plan

  assert {
    condition     = toset(google_compute_firewall.iap_ssh.source_ranges) == toset(["35.235.240.0/20"])
    error_message = "port 22 accepts Google's IAP range and nothing else."
  }
  assert {
    condition     = alltrue([for a in google_compute_firewall.iap_ssh.allow : a.protocol == "tcp" && toset(a.ports) == toset(["22"])])
    error_message = "the IAP rule opens 22 only."
  }
  # Both rules reach this VM's tag only, never every VM in the network.
  assert {
    condition     = toset(google_compute_firewall.iap_ssh.target_tags) == toset(["alethia-selfhost"]) && toset(google_compute_firewall.web[0].target_tags) == toset(["alethia-selfhost"])
    error_message = "the firewall rules must target this VM's tag only."
  }
  assert {
    condition     = google_compute_instance.alethia.metadata["enable-oslogin"] == "TRUE" && google_compute_instance.alethia.metadata["block-project-ssh-keys"] == "true"
    error_message = "OS Login must be on and project-wide SSH keys blocked."
  }
  assert {
    condition     = !contains(keys(google_compute_instance.alethia.metadata), "ssh-keys")
    error_message = "no SSH key may be set in instance metadata; OS Login maps IAM identities."
  }
}

run "posture_invariants" {
  command = plan

  assert {
    condition = (
      google_compute_instance.alethia.shielded_instance_config[0].enable_secure_boot &&
      google_compute_instance.alethia.shielded_instance_config[0].enable_vtpm &&
      google_compute_instance.alethia.shielded_instance_config[0].enable_integrity_monitoring
    )
    error_message = "Shielded VM must be fully on."
  }
  assert {
    condition     = length(google_compute_instance.alethia.service_account) == 0
    error_message = "the VM must have no service account."
  }
  assert {
    condition     = google_compute_disk.boot.type == "pd-balanced" && length(google_compute_disk.boot.disk_encryption_key) == 0
    error_message = "the boot disk is pd-balanced and, with no KMS key given, encrypted with Google's key (never a raw key in state)."
  }
  assert {
    condition     = google_compute_instance.alethia.boot_disk[0].auto_delete == false
    error_message = "the data disk must outlive the VM: auto_delete = false."
  }
  assert {
    condition     = google_compute_network.alethia.auto_create_subnetworks == false
    error_message = "the stack's own network has only the subnet it declares."
  }
}

run "kms_key_encrypts_the_boot_disk" {
  command = plan

  variables {
    boot_disk_kms_key = "projects/p/locations/europe-west3/keyRings/r/cryptoKeys/k"
  }

  assert {
    condition     = google_compute_disk.boot.disk_encryption_key[0].kms_key_self_link == "projects/p/locations/europe-west3/keyRings/r/cryptoKeys/k"
    error_message = "a KMS key given is the key the boot disk is encrypted with."
  }
}

run "a_raw_key_is_refused" {
  command = plan

  variables {
    boot_disk_kms_key = "not-a-key-path"
  }

  expect_failures = [var.boot_disk_kms_key]
}

run "direct_installs_the_pinned_release" {
  command = plan

  assert {
    condition     = strcontains(google_compute_instance.alethia.metadata["user-data"], "INSTALL_REF='v1.2.3'") && strcontains(google_compute_instance.alethia.metadata["user-data"], "ALETHIA_VERSION_PIN='1.2.3'")
    error_message = "the VM must install tag v1.2.3 with ALETHIA_VERSION=1.2.3."
  }
  assert {
    condition     = !strcontains(google_compute_instance.alethia.metadata["user-data"], "cloudflared")
    error_message = "direct mode must not install cloudflared."
  }
}

run "direct_with_a_zone_creates_the_record" {
  command = plan

  variables {
    cloud_dns_zone = "example-com"
  }

  assert {
    condition     = length(google_dns_record_set.alethia) == 1 && google_dns_record_set.alethia[0].type == "A" && google_dns_record_set.alethia[0].name == "alethia.example.com."
    error_message = "a zone creates the A record for domain."
  }
  assert {
    condition     = toset(google_dns_record_set.alethia[0].rrdatas) == toset(["203.0.113.10"])
    error_message = "the record points at the static IP."
  }
}

run "domain_outside_the_zone_is_refused" {
  command = plan

  variables {
    domain         = "alethia.other.org"
    cloud_dns_zone = "example-com"
  }

  expect_failures = [google_compute_instance.alethia]
}

run "zone_without_domain_is_refused" {
  command = plan

  variables {
    domain         = ""
    cloud_dns_zone = "example-com"
  }

  expect_failures = [google_compute_instance.alethia]
}

run "zone_outside_the_region_is_refused" {
  command = plan

  variables {
    gcp_zone = "us-central1-a"
  }

  expect_failures = [google_compute_instance.alethia]
}

# `apply` against the mocks (nothing real is created): the tunnel token is read from a data source
# that waits on the tunnel's ID, so a plan cannot show the user data yet.
run "tunnel_opens_nothing" {
  command = apply

  variables {
    ingress_mode = "cloudflare_tunnel"
    cloudflare = {
      account_id = "0123456789abcdef0123456789abcdef"
      zone_id    = "fedcba9876543210fedcba9876543210"
    }
  }

  assert {
    condition     = length(google_compute_firewall.web) == 0
    error_message = "tunnel mode must open no web port."
  }
  assert {
    condition     = length(module.tunnel) == 1
    error_message = "tunnel mode creates the tunnel."
  }
  assert {
    condition     = strcontains(google_compute_instance.alethia.metadata["user-data"], "cloudflared-alethia.service")
    error_message = "tunnel mode runs cloudflared as a host service."
  }
}

run "tunnel_without_cloudflare_is_refused" {
  command = plan

  variables {
    ingress_mode = "cloudflare_tunnel"
  }

  expect_failures = [var.cloudflare]
}

# Decoupled from the hosted service: the VM is pointed at no hosted domain. The file-level half
# (state key, hosted resources) is tests/source.tftest.hcl.
run "decoupled_from_the_hosted_service" {
  command = plan

  assert {
    condition     = !can(regex("(^|[^@])alethialabs\\.io", google_compute_instance.alethia.metadata["user-data"]))
    error_message = "the VM must not be pointed at a hosted Alethia domain."
  }
}
