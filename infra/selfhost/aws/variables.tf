# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only

variable "aws_region" {
  description = "AWS region the instance runs in."
  type        = string
  default     = "eu-central-1"
}

variable "alethia_version" {
  # Required: the release is the operator's decision, never a default that goes stale.
  description = "Platform release to install, without the leading v (for example 1.0.0). The instance checks out tag v<version> and runs every image at <version>."
  type        = string
}

variable "domain" {
  # Required, and "" is a valid answer: it decides whether Caddy requests a certificate, so a fresh
  # checkout must not decide it silently (infra/README.md, "a default is a decision").
  description = "Hostname the instance serves (for example alethia.example.com). Pass \"\" to serve plain HTTP on the instance's IP address. Required in cloudflare_tunnel mode."
  type        = string
}

variable "acme_email" {
  description = "Email address Caddy registers with Let's Encrypt in direct mode. Optional."
  type        = string
  default     = ""
}

variable "ingress_mode" {
  description = "`direct` (default): ports 80 and 443 open, Caddy obtains the certificate. `cloudflare_tunnel`: no inbound port at all; cloudflared on the instance dials out to Cloudflare."
  type        = string
  default     = "direct"

  validation {
    condition     = contains(["direct", "cloudflare_tunnel"], var.ingress_mode)
    error_message = "ingress_mode must be \"direct\" or \"cloudflare_tunnel\"."
  }
}

variable "route53_zone_id" {
  # Required, and null is a valid answer. Not defaulted: a default of null would decide whether
  # the record EXISTS, so an apply from a checkout without your tfvars would delete it.
  description = "Direct mode only: a Route 53 hosted zone ID (your own) to create the A record for domain in. Pass null to create no record; the public_ip output is then where to point your DNS."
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
  description = "Name prefix for every resource this stack creates. Change it to run more than one instance in one account."
  type        = string
  default     = "alethia-selfhost"

  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{2,30}$", var.name))
    error_message = "name must be 3-31 lowercase letters, digits or hyphens, starting with a letter."
  }
}

variable "instance_type" {
  # x86: the release images are linux/amd64. t3.large is 2 vCPU and 8 GiB, the size the bundle and a
  # provisioning run need together; the one-click template uses the same.
  description = "EC2 instance type (x86_64; the images are amd64). At least 8 GiB of memory."
  type        = string
  default     = "t3.large"
}

variable "root_volume_size" {
  description = "Encrypted gp3 root volume size in GiB. It holds Docker's data: Postgres and the object store."
  type        = number
  default     = 40

  validation {
    condition     = var.root_volume_size >= 30
    error_message = "root_volume_size must be at least 30 GiB."
  }
}

variable "extra_tags" {
  # For a CI run (or an operator's own conventions): a scoped CI role can require its tag on every
  # create, and a teardown can sweep by it. The stack's own tags win on a clash.
  description = "Extra tags for every resource this stack creates. The stack's own tags (project, role, managed) win on a clash."
  type        = map(string)
  default     = {}
}

variable "iam_path" {
  # For a CI run under a role that may create IAM only on one path (the one-click CI role holds
  # /alethia-oneclick/). The default is IAM's own default.
  description = "IAM path for the instance role and instance profile, for example /alethia-oneclick/. Must start and end with /."
  type        = string
  default     = "/"

  validation {
    condition     = can(regex("^/([\\x21-\\x7e]*/)?$", var.iam_path))
    error_message = "iam_path must start and end with / (for example / or /alethia-oneclick/)."
  }
}
