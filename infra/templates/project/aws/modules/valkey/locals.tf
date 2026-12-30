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
  name_stem = "${local.region_code}-${var.environment}-${var.product_name}"

  # Each name is used as it is when it fits ElastiCache's 40 characters. A longer one is cut to 32
  # characters, trailing hyphens dropped, and given "-" and the first 7 hex characters of the full
  # name's sha256, the fallback the root uses for the Redis names (checks_naming.tf, NAMING-004).
  # The digest is of the FULL name, so two environments that share a 32-character prefix do not
  # land on one cache.
  #
  # No live name changes. ElastiCache itself refuses all three over 40: the serverless cache name is
  # at most 40 characters, and the API reference gives CreateUser's UserId and CreateUserGroup's
  # UserGroupId as "up to 40 characters long by default". So no such name was ever created (the
  # preconditions in network.tf and auth.tf, added later, refuse them at plan too), and every name
  # that exists today fits and keeps its bytes.
  name_max             = 40
  cache_name_full      = "${local.name_stem}-valkey"
  user_name_full       = "${local.name_stem}-valkey-user"
  user_group_name_full = "${local.name_stem}-valkey-grp"

  cache_name      = length(local.cache_name_full) <= local.name_max ? local.cache_name_full : format("%s-%s", replace(substr(local.cache_name_full, 0, 32), "/-+$/", ""), substr(sha256(local.cache_name_full), 0, 7))
  user_name       = length(local.user_name_full) <= local.name_max ? local.user_name_full : format("%s-%s", replace(substr(local.user_name_full, 0, 32), "/-+$/", ""), substr(sha256(local.user_name_full), 0, 7))
  user_group_name = length(local.user_group_name_full) <= local.name_max ? local.user_group_name_full : format("%s-%s", replace(substr(local.user_group_name_full, 0, 32), "/-+$/", ""), substr(sha256(local.user_group_name_full), 0, 7))

  create_user = var.create_valkey_user_and_secret
}
