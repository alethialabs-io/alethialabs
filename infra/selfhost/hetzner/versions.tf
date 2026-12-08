# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only

terraform {
  required_version = ">= 1.10"
  required_providers {
    hcloud = {
      # 1.54 is the first release with hcloud_zone_rrset (DNS in the Cloud Console).
      source  = "hetznercloud/hcloud"
      version = "~> 1.54"
    }
    # Used only in ingress_mode = "cloudflare_tunnel". A direct-mode plan holds no Cloudflare
    # resource, so the provider is never configured and needs no token.
    cloudflare = {
      source  = "cloudflare/cloudflare"
      version = "~> 5.25"
    }
    random = {
      source  = "hashicorp/random"
      version = "~> 3.6"
    }
  }
}

# No `token` argument, on purpose: the provider reads HCLOUD_TOKEN from the environment, which keeps
# the project token out of the plan file and out of terraform.tfvars.
provider "hcloud" {}

# Likewise CLOUDFLARE_API_TOKEN in tunnel mode (as infra/e2e-issuer does).
