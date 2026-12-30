# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# Civo Object Store (S3-compatible). One credential is created for the environment and every bucket
# is bound to it, so the environment's workloads use one key pair rather than one per bucket. The
# credential's secret key lives in state, like every other generated secret on the other clouds.

locals {
  # "<cluster>-objects". The civo provider refuses a credential name over 63 characters at plan, so a
  # longer one is cut to 55, trailing separators dropped, and given "-" and the first 7 hex
  # characters of the full name's sha256. A name that fits is used as it is.
  object_store_credential_name = (
    length("${local.cluster_name}-objects") <= 63
    ? "${local.cluster_name}-objects"
    : format("%s-%s", replace(substr("${local.cluster_name}-objects", 0, 55), "/[-._]+$/", ""), substr(sha256("${local.cluster_name}-objects"), 0, 7))
  )
}

resource "civo_object_store_credential" "this" {
  count = length(var.buckets) > 0 ? 1 : 0

  name   = local.object_store_credential_name
  region = var.region
}

locals {
  # "<cluster>-<bucket>". S3 caps a bucket name at 63 characters and the Object Store is
  # S3-compatible, so a longer name is taken as one that cannot be created: it is cut to 55, trailing
  # separators dropped, and given "-" and the first 7 hex characters of the full name's sha256. A
  # name that fits is used as it is.
  bucket_names = {
    for b in var.buckets : b.name => (
      length("${local.cluster_name}-${b.name}") <= 63
      ? "${local.cluster_name}-${b.name}"
      : format("%s-%s", replace(substr("${local.cluster_name}-${b.name}", 0, 55), "/[-.]+$/", ""), substr(sha256("${local.cluster_name}-${b.name}"), 0, 7))
    )
  }
}

resource "civo_object_store" "bucket" {
  for_each = { for b in var.buckets : b.name => b }

  # Bucket names are global to the region, so namespace them by cluster like the other clouds do.
  name          = local.bucket_names[each.key]
  max_size_gb   = each.value.max_size_gb
  region        = var.region
  access_key_id = one(civo_object_store_credential.this[*].access_key_id)
}
