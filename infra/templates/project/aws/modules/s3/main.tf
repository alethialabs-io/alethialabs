# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only

# S3 buckets, one per bucket_configuration entry, each built by the published bucket module.
#
# The module label and its for_each key (bucket_name_suffix) are part of every existing state
# address: every bucket, policy, user and parameter lives under module.s3_bucket["<suffix>"]. The
# upstream source and its 3.1 line are state too, because they decide the addresses inside.

locals {
  # Region name to the three-character code used in deployed names. These codes are inside existing
  # bucket names and must not change. Used only when the caller does not pass region_code.
  region_codes = {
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
    "af-south-1"     = "fs1"
    "me-south-1"     = "ms1"
    "sa-east-1"      = "se1"
    "us-east-1"      = "ue1"
    "us-east-2"      = "ue2"
    "us-west-1"      = "uw1"
    "us-west-2"      = "uw2"
  }

  region_code = coalesce(var.region_code, lookup(local.region_codes, var.region, null))

  # `<project>-s3-<region code>-<environment>`; a bucket appends `-<suffix>`.
  name_stem = "${var.project_name}-s3-${local.region_code}-${var.environment}"

  # The word `s3` appears twice in this path. That is the deployed path; keep it.
  ssm_base_path = "/${local.name_stem}-s3-user/"

  buckets = { for bucket in var.bucket_configuration : bucket.bucket_name_suffix => bucket }
}

module "s3_bucket" {
  source  = "cloudposse/s3-bucket/aws"
  version = "~> 3.1.2"

  for_each = local.buckets

  # The name goes through the module's naming convention, which lower-cases it and keeps letters,
  # digits and hyphens. The IAM user and the SSM parameter paths take the same name.
  name = "${local.name_stem}-${each.key}"

  acl                = each.value.acl_type
  versioning_enabled = each.value.versioning_enabled
  sse_algorithm      = each.value.sse_algorithm
  cors_configuration = each.value.cors_configuration

  logging = each.value.logging_bucket_name == null ? null : {
    bucket_name = each.value.logging_bucket_name
    prefix      = "${local.name_stem}-${each.key}/"
  }

  block_public_acls       = coalesce(each.value.block_public_acls, true)
  block_public_policy     = coalesce(each.value.block_public_policy, true)
  ignore_public_acls      = coalesce(each.value.ignore_public_acls, true)
  restrict_public_buckets = coalesce(each.value.restrict_public_buckets, true)

  user_enabled            = each.value.create_s3_user
  store_access_key_in_ssm = each.value.store_access_key_in_ssm
  ssm_base_path           = local.ssm_base_path

  privileged_principal_arns    = each.value.privileged_principal_arns == null ? [] : each.value.privileged_principal_arns
  privileged_principal_actions = each.value.privileged_principal_actions == null ? [] : each.value.privileged_principal_actions
}
