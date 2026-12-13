# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only

variable "location" {
  description = "Azure region the VM runs in."
  type        = string
  default     = "westeurope"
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
  description = "`direct` (default): ports 80 and 443 open, Caddy obtains the certificate. `cloudflare_tunnel`: no inbound Allow rule at all; cloudflared on the VM dials out to Cloudflare."
  type        = string
  default     = "direct"

  validation {
    condition     = contains(["direct", "cloudflare_tunnel"], var.ingress_mode)
    error_message = "ingress_mode must be \"direct\" or \"cloudflare_tunnel\"."
  }
}

variable "dns_zone" {
  # Required, and null is a valid answer. Not defaulted: a default of null would decide whether
  # the record EXISTS, so an apply from a checkout without your tfvars would delete it.
  description = "Direct mode only: an Azure DNS zone (your own) to create the A record for domain in, as { name, resource_group_name }. domain must be the zone apex or inside it. Pass null to create no record; the public_ip output is then where to point your DNS."
  type = object({
    name                = string
    resource_group_name = string
  })
  nullable = true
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

variable "ssh_public_key" {
  # Azure refuses a Linux VM with neither a key nor a password. The key is for the Serial Console
  # only: no rule opens port 22, so it is never reachable over the network.
  description = "SSH public key set on the VM's admin user. Azure requires one; it is used only from the Serial Console, because no port is open for SSH."
  type        = string
}

variable "admin_username" {
  description = "Linux admin user."
  type        = string
  default     = "alethia"
}

variable "name" {
  description = "Name of the resource group this stack creates, and the prefix of every resource in it. Change it to run more than one instance in one subscription."
  type        = string
  default     = "alethia-selfhost"

  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{2,30}$", var.name))
    error_message = "name must be 3-31 lowercase letters, digits or hyphens, starting with a letter."
  }
}

variable "vm_size" {
  # x86 Gen2 (Trusted Launch capable): the release images are linux/amd64. D2s_v5 is 2 vCPU and
  # 8 GiB, the size the bundle and a provisioning run need together; the one-click template uses
  # the same.
  description = "Azure VM size (x86_64 Gen2, Trusted Launch capable). At least 8 GiB of memory."
  type        = string
  default     = "Standard_D2s_v5"
}

variable "os_disk_size" {
  # 64 GiB is the E6 tier; a 40 GiB disk is billed as E6 anyway.
  description = "OS disk size in GiB. It holds Docker's data: Postgres and the object store."
  type        = number
  default     = 64

  validation {
    condition     = var.os_disk_size >= 30
    error_message = "os_disk_size must be at least 30 GiB."
  }
}

variable "encryption_at_host" {
  # Managed disks are always encrypted at rest by the platform. Encryption at host also covers the
  # temp disk and the disk caches, which hold Postgres pages in flight. It needs the subscription
  # feature registered once (README.md); set false only if you cannot register it.
  description = "Encrypt the temp disk and disk caches on the host too. Needs `az feature register --namespace Microsoft.Compute --name EncryptionAtHost` once per subscription."
  type        = bool
  default     = true
}

variable "extra_tags" {
  # For a CI run (or an operator's own conventions): a scoped CI role can require its tag on every
  # create, and a teardown can sweep by it. The stack's own tags win on a clash.
  description = "Extra tags for every resource this stack creates. The stack's own tags (project, role, managed) win on a clash."
  type        = map(string)
  default     = {}
}

variable "existing_resource_group" {
  # Null (the default) keeps the stack self-contained: it creates the group named var.name. Set, the
  # stack creates no group and deploys into this one, taking its location; var.location is unused.
  description = "Deploy into this existing resource group instead of creating one named after `name`. Every resource takes the group's location. Teardown then deletes the resources, not the group."
  type        = string
  default     = null

  validation {
    condition     = var.existing_resource_group == null || can(regex("^[-\\w\\.\\(\\)]{1,90}$", var.existing_resource_group))
    error_message = "existing_resource_group must be a resource group name: 1-90 letters, digits, underscores, hyphens, periods or parentheses."
  }
}
