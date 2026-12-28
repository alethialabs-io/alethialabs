# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only

# S3 buckets, one per entry of bucket_configuration.
module "s3_bucket" {
  count  = var.s3_create ? 1 : 0
  source = "./modules/s3"

  region               = var.region
  region_code          = local.aws_regions_short[var.region]
  environment          = var.environment
  project_name         = var.project_name
  bucket_configuration = var.bucket_configuration
}
