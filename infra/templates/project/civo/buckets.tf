# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# Civo Object Store (S3-compatible). One credential is created for the environment and every bucket
# is bound to it, so the environment's workloads use one key pair rather than one per bucket. The
# credential's secret key lives in state, like every other generated secret on the other clouds.

resource "civo_object_store_credential" "this" {
  count = length(var.buckets) > 0 ? 1 : 0

  name   = "${local.cluster_name}-objects"
  region = var.region
}

resource "civo_object_store" "bucket" {
  for_each = { for b in var.buckets : b.name => b }

  # Bucket names are global to the region, so namespace them by cluster like the other clouds do.
  name          = "${local.cluster_name}-${each.value.name}"
  max_size_gb   = each.value.max_size_gb
  region        = var.region
  access_key_id = one(civo_object_store_credential.this[*].access_key_id)
}
