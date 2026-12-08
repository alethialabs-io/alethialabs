# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only

variable "location" {
  description = "Hetzner location the server runs in (nbg1, fsn1, hel1, ash, hil, sin)."
  type        = string
  default     = "nbg1"
}

variable "alethia_version" {
  # Required: the release is the operator's decision, never a default that goes stale.
  description = "Platform release to install, without the leading v (for example 1.0.0). The server checks out tag v<version> and runs every image at <version>."
  type        = string
}

variable "domain" {
  # Required, and "" is a valid answer: it decides whether Caddy requests a certificate, so a fresh
  # checkout must not decide it silently (infra/README.md, "a default is a decision").
  description = "Hostname the instance serves (for example alethia.example.com). Pass \"\" to serve plain HTTP on the server's IPv4 address. Required in cloudflare_tunnel mode."
  type        = string
}

variable "acme_email" {
  description = "Email address Caddy registers with Let's Encrypt in direct mode. Optional."
  type        = string
  default     = ""
}

variable "ingress_mode" {
  description = "`direct` (default): ports 80 and 443 open, Caddy obtains the certificate. `cloudflare_tunnel`: no web port at all; cloudflared on the server dials out to Cloudflare."
  type        = string
  default     = "direct"

  validation {
    condition     = contains(["direct", "cloudflare_tunnel"], var.ingress_mode)
    error_message = "ingress_mode must be \"direct\" or \"cloudflare_tunnel\"."
  }
}

variable "ssh_public_key" {
  description = "Your SSH public key, installed for root. It is reachable only from ssh_allowed_cidrs."
  type        = string

  validation {
    condition     = can(regex("^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(256|384|521)|sk-ssh-ed25519@openssh.com|sk-ecdsa-sha2-nistp256@openssh.com) [A-Za-z0-9+/=]+( .*)?$", var.ssh_public_key))
    error_message = "ssh_public_key must be an OpenSSH public key line (ssh-ed25519 AAAA..., ssh-rsa AAAA..., ...)."
  }
}

variable "ssh_allowed_cidrs" {
  # Required, and [] is a valid answer (no port at all). Not defaulted: whether port 22 is open is
  # the operator's decision, and a default would make it silently.
  description = "Ranges port 22 accepts, for example [\"198.51.100.7/32\"]. Each must be no wider than a /16 (IPv4) or a /32 (IPv6): SSH is never open to the world. [] opens no port; reset the root password with `hcloud server reset-password` and use the Hetzner console instead."
  type        = list(string)

  validation {
    condition     = alltrue([for c in var.ssh_allowed_cidrs : can(cidrhost(c, 0))])
    error_message = "every ssh_allowed_cidrs entry must be a CIDR range such as 198.51.100.7/32."
  }
  validation {
    condition = alltrue([
      for c in var.ssh_allowed_cidrs :
      try(tonumber(split("/", c)[1]) >= (strcontains(c, ":") ? 32 : 16), false)
    ])
    error_message = "ssh_allowed_cidrs refuses any range wider than a /16 (IPv4) or a /32 (IPv6): SSH must never be open to the world. List your own address or network."
  }
}

variable "hetzner_dns_zone" {
  # Required, and null is a valid answer. Not defaulted: a default of null would decide whether
  # the record EXISTS, so an apply from a checkout without your tfvars would delete it.
  description = "Direct mode only: the name of your own zone in Hetzner DNS (Cloud Console), for example example.com, to create the A record for domain in. domain must be the zone apex or inside it. Pass null to create no record; the public_ip output is then where to point your DNS."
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
  description = "Name of the server and of every resource this stack creates. Change it to run more than one instance in one project."
  type        = string
  default     = "alethia-selfhost"

  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{2,30}$", var.name))
    error_message = "name must be 3-31 lowercase letters, digits or hyphens, starting with a letter."
  }
}

variable "server_type" {
  # x86: the release images are linux/amd64, so the Arm (cax) types cannot run them. cx33 is 4 vCPU
  # and 8 GB, the type the weekly self-host install proof boots (scripts/ci/selfhost-hcloud-vm.sh).
  description = "Hetzner server type (x86_64; the images are amd64, so no cax type). At least 8 GB of memory."
  type        = string
  default     = "cx33"

  validation {
    condition     = !startswith(var.server_type, "cax")
    error_message = "server_type must be x86_64: the release images are linux/amd64, and cax types are Arm."
  }
}

variable "backups" {
  # The local disk holds Postgres and the object store, and nothing else in this stack copies it off
  # the host. Hetzner's daily backups cost 20% of the server price.
  description = "Hetzner's daily server backups (seven kept, +20% of the server price). Keep them on unless you run deploy/selfhost/backup.sh to storage of your own."
  type        = bool
  default     = true
}
