# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# Managed Civo Kubernetes (k3s) for one Alethia environment.
#
# Applied, converged and destroyed on a real Civo account by hand on 2026-12-27 (README.md, "Floor
# proof"). The catalog still keeps `civo` hidden (packages/core/catalog/catalog.json), so no picker
# offers it until the product's own run on Civo is proven.

terraform {
  required_version = "~> 1.13.0"

  # Console HTTP state proxy — the runner supplies address/lock/unlock at
  # `tofu init -backend-config=...` (per-job token via TF_HTTP_PASSWORD). Do NOT
  # add attributes here.
  backend "http" {}

  required_providers {
    civo = {
      source = "civo/civo"
      # 1.5.0 is the newest release at the time of writing (2026-12-09). The ceiling keeps the next
      # major a deliberate move.
      version = ">= 1.5.0, < 2.0.0"
    }
  }
}

# The provider reads the API key from CIVO_TOKEN in the runner environment (the runner exports it
# from the cloud identity, apps/runner/internal/agent/token_cloud_credentials.go). The template
# declares NO token variable on purpose: the provider's own `token` argument is deprecated because
# it lands in state.
provider "civo" {
  region = var.region
}
