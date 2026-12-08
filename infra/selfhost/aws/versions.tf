# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only

terraform {
  required_version = ">= 1.10"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.0"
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

# Credentials come from the operator's own AWS profile, SSO session or environment.
provider "aws" {
  region = var.aws_region

  default_tags {
    tags = local.tags
  }
}

# No `api_token` argument, on purpose: in tunnel mode the provider reads CLOUDFLARE_API_TOKEN from
# the environment, which keeps the token out of the plan file (as infra/e2e-issuer does).
