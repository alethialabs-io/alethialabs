# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only

variable "gcp_project" {
  # Required: the project is yours, and no default could name it.
  description = "Your GCP project ID. The Compute Engine API (and Cloud DNS, when cloud_dns_zone is set) must be enabled."
  type        = string
}

variable "gcp_region" {
  description = "GCP region the VM and its static IP live in."
  type        = string
  default     = "europe-west3"
}

variable "gcp_zone" {
  description = "Zone of gcp_region the VM and its boot disk live in."
  type        = string
  default     = "europe-west3-a"
}

variable "alethia_version" {
  # Required: the release is the operator's decision, never a default that goes stale.
  description = "Platform release to install, without the leading v (for example 1.0.0). The VM checks out tag v<version> and runs every image at <version>."
  type        = string
}

variable "domain" {
  # Required, and "" is a valid answer: it decides whether Caddy requests a certificate, so a fresh
  # checkout must not decide it silently (infra/README.md, "a default is a decision").
  description = "Hostname the instance serves (for example alethia.example.com). Pass \"\" to serve plain HTTP on the VM's IP address. Required in cloudflare_tunnel mode."
  type        = string
}

variable "acme_email" {
  description = "Email address Caddy registers with Let's Encrypt in direct mode. Optional."
  type        = string
  default     = ""
}

variable "ingress_mode" {
  description = "`direct` (default): ports 80 and 443 open, Caddy obtains the certificate. `cloudflare_tunnel`: no web port at all; cloudflared on the VM dials out to Cloudflare."
  type        = string
  default     = "direct"

  validation {
    condition     = contains(["direct", "cloudflare_tunnel"], var.ingress_mode)
    error_message = "ingress_mode must be \"direct\" or \"cloudflare_tunnel\"."
  }
}

variable "cloud_dns_zone" {
  # Required, and null is a valid answer. Not defaulted: a default of null would decide whether
  # the record EXISTS, so an apply from a checkout without your tfvars would delete it.
  description = "Direct mode only: the NAME of a Cloud DNS managed zone in gcp_project (your own) to create the A record for domain in. domain must be the zone apex or inside it. Pass null to create no record; the public_ip output is then where to point your DNS."
  type        = string
  nullable    = true
}

variable "cloudflare" {
  description = "Tunnel mode only: your Cloudflare account ID and the zone ID that holds domain. Export CLOUDFLARE_API_TOKEN (Tunnel edit and DNS edit) before plan. Ignored in direct mode."
  type = object({
    account_id = string
    zone_id    = string
  })
  default = null

  validation {
    condition     = var.ingress_mode != "cloudflare_tunnel" || var.cloudflare != null
    error_message = "ingress_mode = \"cloudflare_tunnel\" needs cloudflare = { account_id, zone_id }."
  }
}

variable "name" {
  description = "Name of the VM and prefix of every resource this stack creates. Change it to run more than one instance in one project."
  type        = string
  default     = "alethia-selfhost"

  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{2,30}$", var.name))
    error_message = "name must be 3-31 lowercase letters, digits or hyphens, starting with a letter."
  }
}

variable "machine_type" {
  # x86: the release images are linux/amd64. e2-standard-2 is 2 vCPU and 8 GiB, the size the bundle
  # and a provisioning run need together; the AWS and Azure stacks use the same shape.
  description = "Compute Engine machine type (x86_64; the images are amd64). At least 8 GiB of memory."
  type        = string
  default     = "e2-standard-2"
}

variable "boot_disk_size" {
  description = "pd-balanced boot disk size in GiB. It holds Docker's data: Postgres and the object store. Growing it is applied in place; shrinking it would replace the disk, and the data with it."
  type        = number
  default     = 40

  validation {
    condition     = var.boot_disk_size >= 30
    error_message = "boot_disk_size must be at least 30 GiB."
  }
}

variable "boot_disk_kms_key" {
  # Required, and null is a valid answer (Google's key). Not defaulted: the key is part of the disk,
  # so an apply from a checkout without your tfvars would REPLACE the disk, and the data on it.
  # Compute Engine encrypts every disk at rest whatever this is; the variable only chooses whose key.
  # A customer-SUPPLIED raw key is not offered, because it would be written to the state file.
  description = "A Cloud KMS key self link (projects/<p>/locations/<region>/keyRings/<r>/cryptoKeys/<k>) to encrypt the boot disk with instead of Google's key, or null for Google's key. Changing it later replaces the disk. The Compute Engine service agent needs roles/cloudkms.cryptoKeyEncrypterDecrypter on it."
  type        = string
  nullable    = true

  validation {
    condition     = var.boot_disk_kms_key == null || can(regex("^projects/[^/]+/locations/[^/]+/keyRings/[^/]+/cryptoKeys/[^/]+$", var.boot_disk_kms_key))
    error_message = "boot_disk_kms_key must be a Cloud KMS key self link: projects/<p>/locations/<l>/keyRings/<r>/cryptoKeys/<k>."
  }
}
