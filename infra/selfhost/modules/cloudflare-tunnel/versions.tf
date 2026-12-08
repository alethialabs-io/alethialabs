# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only

terraform {
  required_version = ">= 1.10"
  required_providers {
    cloudflare = {
      source = "cloudflare/cloudflare"
      # v5, as infra/e2e-issuer: v4 is the line the old cp-* stacks pinned and is superseded.
      version = "~> 5.25"
    }
    random = {
      source  = "hashicorp/random"
      version = "~> 3.6"
    }
  }
}
