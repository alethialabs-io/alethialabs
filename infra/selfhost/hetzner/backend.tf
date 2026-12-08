# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only

# Partial backend: the bucket is the operator's own S3-compatible store (Hetzner Object Storage or
# any other), given at init time from a gitignored backend.hcl (copy backend.hcl.example). Nothing
# here names a bucket or an endpoint.
#   tofu init -backend-config=backend.hcl
terraform {
  backend "s3" {}
}
