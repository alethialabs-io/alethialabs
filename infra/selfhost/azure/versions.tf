# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only

terraform {
  required_version = ">= 1.10"
  required_providers {
    azurerm = {
      source  = "hashicorp/azurerm"
      version = "~> 4.0"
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
    # Tunnel mode only: waits for the Key Vault role assignment to propagate before writing the secret.
    time = {
      source  = "hashicorp/time"
      version = "~> 0.12"
    }
  }
}

# Credentials come from your own `az login` session, a service principal or OIDC federation; the
# subscription from ARM_SUBSCRIPTION_ID.
provider "azurerm" {
  features {}
}

# No `api_token` argument, on purpose: in tunnel mode the provider reads CLOUDFLARE_API_TOKEN from
# the environment, which keeps the token out of the plan file (as infra/e2e-issuer does).
