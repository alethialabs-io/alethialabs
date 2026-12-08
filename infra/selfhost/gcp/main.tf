# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# Alethia, self-hosted on one Compute Engine VM in YOUR GCP project. The VM boots
# infra/selfhost/modules/bootstrap's cloud-init, which installs the pinned release with
# deploy/install.sh and waits until it is healthy. This file owns only what is GCP's:
#   · the VM (Shielded VM, OS Login, project SSH keys blocked, NO service account: nothing on it
#     calls a Google API, so it holds no identity at all);
#   · the boot disk, a separate pd-balanced disk resource, always encrypted at rest (Google-managed
#     key, or your Cloud KMS key): resizing it is in place, and nothing about the VM can delete it;
#   · a dedicated VPC and firewall: 80 and 443 in direct mode, nothing from the internet in tunnel
#     mode, and port 22 ONLY from Google's IAP range (admin access is `gcloud compute ssh
#     --tunnel-through-iap`, never a world-open port);
#   · a static external IP: the DNS target in direct mode, egress in both (no Cloud NAT);
#   · optional DNS: an A record in your own Cloud DNS managed zone.

locals {
  tunnel = var.ingress_mode == "cloudflare_tunnel"

  labels = {
    project = "alethia"
    role    = "selfhost-gcp"
    managed = "opentofu"
  }

  # Google's Identity-Aware Proxy TCP-forwarding range, the only source port 22 accepts.
  # https://cloud.google.com/iap/docs/using-tcp-forwarding#create-firewall-rule
  iap_range = "35.235.240.0/20"

  # The tag both firewall rules target, so they reach this VM and nothing else in the network.
  target_tag = var.name

  dns_zone_name = var.cloud_dns_zone == null ? "" : trimsuffix(data.google_dns_managed_zone.selected[0].dns_name, ".")
}

# Ubuntu 24.04 (noble) x86_64. The release images are linux/amd64.
data "google_compute_image" "ubuntu" {
  family  = "ubuntu-2404-lts-amd64"
  project = "ubuntu-os-cloud"
}

data "google_dns_managed_zone" "selected" {
  count = var.cloud_dns_zone == null ? 0 : 1
  name  = var.cloud_dns_zone
}

# ── Cloudflare tunnel (tunnel mode only) ──────────────────────────────────────
module "tunnel" {
  source = "../modules/cloudflare-tunnel"
  count  = local.tunnel ? 1 : 0

  account_id = var.cloudflare.account_id
  zone_id    = var.cloudflare.zone_id
  domain     = var.domain
  name       = "${var.name}-gcp"
}

module "bootstrap" {
  source = "../modules/bootstrap"

  alethia_version = var.alethia_version
  domain          = var.domain
  acme_email      = var.acme_email
  ingress_mode    = var.ingress_mode
  tunnel_token    = local.tunnel ? module.tunnel[0].tunnel_token : null
}

# ── Network ───────────────────────────────────────────────────────────────────
# A network of its own: the project's `default` network is often deleted by organization policy, and
# its pre-made rules (default-allow-ssh from 0.0.0.0/0) are exactly what this stack must not inherit.
# A new VPC denies all ingress until a rule below allows it.
resource "google_compute_network" "alethia" {
  name                    = var.name
  auto_create_subnetworks = false
}

resource "google_compute_subnetwork" "alethia" {
  name                     = var.name
  region                   = var.gcp_region
  network                  = google_compute_network.alethia.id
  ip_cidr_range            = "10.20.1.0/24"
  private_ip_google_access = true
}

# Public web ingress is the product in direct mode: Caddy serves HTTPS to the world and answers the
# ACME challenge on 80. Tunnel mode creates no such rule. The finding is accepted for exactly this
# rule, inline, so it keeps firing anywhere else.
#trivy:ignore:AVD-GCP-0027
resource "google_compute_firewall" "web" {
  count = local.tunnel ? 0 : 1

  name        = "${var.name}-web"
  network     = google_compute_network.alethia.id
  direction   = "INGRESS"
  description = "Alethia web (80, 443) for Caddy, direct mode only."

  allow {
    protocol = "tcp"
    ports    = ["80", "443"]
  }

  source_ranges = ["0.0.0.0/0"]
  target_tags   = [local.target_tag]
}

# Admin access: SSH through IAP only. The IAP range is Google's proxy, which authenticates the caller
# against IAM (roles/iap.tunnelResourceAccessor) before a packet reaches the VM; OS Login then maps
# the caller's Google identity to a Linux user. No key is managed here.
resource "google_compute_firewall" "iap_ssh" {
  name        = "${var.name}-iap-ssh"
  network     = google_compute_network.alethia.id
  direction   = "INGRESS"
  description = "SSH from Google's IAP TCP-forwarding range only."

  allow {
    protocol = "tcp"
    ports    = ["22"]
  }

  source_ranges = [local.iap_range]
  target_tags   = [local.target_tag]
}

resource "google_compute_address" "alethia" {
  name         = var.name
  region       = var.gcp_region
  address_type = "EXTERNAL"
  network_tier = "PREMIUM"
}

# ── The boot disk ─────────────────────────────────────────────────────────────
# Its own resource, attached with auto_delete = false, so it holds Postgres and the object store
# independently of the VM: a larger size is applied in place, and a replaced VM would not take the
# data with it. Compute Engine encrypts every disk at rest; boot_disk_kms_key swaps Google's key for
# yours.
resource "google_compute_disk" "boot" {
  name   = "${var.name}-boot"
  zone   = var.gcp_zone
  type   = "pd-balanced"
  image  = data.google_compute_image.ubuntu.self_link
  size   = var.boot_disk_size
  labels = local.labels

  dynamic "disk_encryption_key" {
    for_each = var.boot_disk_kms_key == null ? [] : [var.boot_disk_kms_key]
    content {
      kms_key_self_link = disk_encryption_key.value
    }
  }

  lifecycle {
    # The image family resolves to the newest Ubuntu build, and a different image replaces the disk,
    # which IS the data. Upgrades go through deploy/install.sh on the VM (README.md, "Upgrade").
    ignore_changes = [image]
  }
}

# ── The VM ────────────────────────────────────────────────────────────────────
resource "google_compute_instance" "alethia" {
  name         = var.name
  machine_type = var.machine_type
  zone         = var.gcp_zone
  tags         = [local.target_tag]
  labels       = local.labels

  # A machine_type change stops the VM for the resize instead of failing the apply.
  allow_stopping_for_update = true

  boot_disk {
    source      = google_compute_disk.boot.self_link
    auto_delete = false
  }

  network_interface {
    subnetwork = google_compute_subnetwork.alethia.id
    access_config {
      nat_ip       = google_compute_address.alethia.address
      network_tier = "PREMIUM"
    }
  }

  shielded_instance_config {
    enable_secure_boot          = true
    enable_vtpm                 = true
    enable_integrity_monitoring = true
  }

  # No service_account block: the VM runs with no Google identity, so a process on it can mint no
  # token for any Google API.

  # Ubuntu runs cloud-init from the `user-data` metadata key.
  metadata = {
    user-data              = module.bootstrap.cloud_init
    enable-oslogin         = "TRUE"
    block-project-ssh-keys = "true"
  }

  lifecycle {
    precondition {
      condition     = !local.tunnel || (var.cloudflare != null && var.domain != "")
      error_message = "ingress_mode = \"cloudflare_tunnel\" needs domain and cloudflare = { account_id, zone_id }."
    }
    precondition {
      condition     = var.cloud_dns_zone == null || (!local.tunnel && var.domain != "" && (var.domain == local.dns_zone_name || endswith(var.domain, ".${local.dns_zone_name}")))
      error_message = "cloud_dns_zone creates an A record for domain in direct mode: domain must be set and be the zone apex or inside the zone, or pass cloud_dns_zone = null (tunnel mode makes its own record at Cloudflare)."
    }
    precondition {
      condition     = startswith(var.gcp_zone, "${var.gcp_region}-")
      error_message = "gcp_zone must be a zone of gcp_region (for example europe-west3-a for europe-west3)."
    }

    # cloud-init runs once. An edited user-data would change nothing on a running VM, so it is not
    # applied; upgrades go through deploy/install.sh on the VM (README.md, "Upgrade").
    ignore_changes = [metadata["user-data"]]
  }
}

resource "google_dns_record_set" "alethia" {
  count = !local.tunnel && var.cloud_dns_zone != null ? 1 : 0

  managed_zone = var.cloud_dns_zone
  name         = "${var.domain}."
  type         = "A"
  ttl          = 300
  rrdatas      = [google_compute_address.alethia.address]
}
