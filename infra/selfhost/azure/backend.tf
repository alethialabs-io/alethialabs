# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only

# Partial backend: the storage account is your own, given at init time from a gitignored
# backend.hcl (copy backend.hcl.example). Nothing here names an account or a subscription.
#   tofu init -backend-config=backend.hcl
terraform {
  backend "azurerm" {}
}
