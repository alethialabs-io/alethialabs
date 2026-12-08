# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only

# Partial backend: the bucket is the operator's own, given at init time from a gitignored
# backend.hcl (copy backend.hcl.example). Nothing here names a bucket or a project.
#   tofu init -backend-config=backend.hcl
terraform {
  backend "gcs" {}
}
