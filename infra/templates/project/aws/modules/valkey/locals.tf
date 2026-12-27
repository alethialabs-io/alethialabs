# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only

locals {
  # Short region codes. They are part of deployed names and tags, so an existing code never
  # changes. `ap-south-1` is `as0`, not a typo.
  region_codes = {
    "af-south-1"     = "fs1"
    "ap-east-1"      = "ae1"
    "ap-northeast-1" = "an1"
    "ap-northeast-2" = "an2"
    "ap-northeast-3" = "an3"
    "ap-south-1"     = "as0"
    "ap-southeast-1" = "as1"
    "ap-southeast-2" = "as2"
    "ca-central-1"   = "cc1"
    "eu-central-1"   = "ec1"
    "eu-north-1"     = "en1"
    "eu-south-1"     = "es1"
    "eu-west-1"      = "ew1"
    "eu-west-2"      = "ew2"
    "eu-west-3"      = "ew3"
    "me-south-1"     = "ms1"
    "sa-east-1"      = "se1"
    "us-east-1"      = "ue1"
    "us-east-2"      = "ue2"
    "us-west-1"      = "uw1"
    "us-west-2"      = "uw2"
  }

  # Empty when the region has no code; the security group refuses to plan then.
  region_code = var.aws_region_code != null ? var.aws_region_code : lookup(local.region_codes, var.aws_region, "")

  # Deployed names. The cache name, the user id and the user group id cannot change in place: a
  # changed formula replaces them.
  name_stem       = "${local.region_code}-${var.environment}-${var.product_name}"
  cache_name      = "${local.name_stem}-valkey"
  user_name       = "${local.name_stem}-valkey-user"
  user_group_name = "${local.name_stem}-valkey-grp"

  create_user = var.create_valkey_user_and_secret
}
