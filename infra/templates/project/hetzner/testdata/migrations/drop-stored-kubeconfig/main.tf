# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# Migration fixture: a state written BEFORE the hetzner template stopped storing an admin kubeconfig.
# scripts/ci/migration-plans.sh copies this directory, appends the template's own `removed` block
# (extracted from ../../../talos.tf, so the block under test is the shipped one, not a copy), plans
# against terraform.tfstate with -refresh=false, and asserts the resource is FORGOTTEN — never
# deleted, never re-created — and that nothing else changes. See expect.json.

terraform {
  required_providers {
    talos = {
      source  = "siderolabs/talos"
      version = ">= 0.11.0, < 0.13.0"
    }
  }
}
