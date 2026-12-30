# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only

locals {
  # Short region codes. They are part of deployed names, so an existing code never changes.
  # `ap-south-1` is `as0`, not a typo.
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

  # Empty when the region has no code; the cluster key refuses to plan then.
  region_code = var.aws_region_code != null ? var.aws_region_code : lookup(local.region_codes, var.aws_region, "")

  # Deployed names. The cluster identifier and the secret names cannot change in place: a changed
  # formula replaces the cluster (and with it the data) or the secrets.
  name_stem = "${local.region_code}-${var.environment}-${var.project_name}"

  # The derived identifier, "rds-<stem>", as the cluster module deploys it (see
  # deployed_cluster_identifier below). It caps at 63 characters, and the Enhanced Monitoring role,
  # "<identifier>-enhanced-monitoring", at IAM's 64, which leaves the identifier 44 while that role
  # is created. An identifier that fits is used as it is. A longer one is cut to the cap less 8
  # characters, trailing hyphens dropped, and given "-" and the first 7 hex characters of the full
  # identifier's sha256.
  #
  # No live cluster is renamed by this. The role has been created by default since the template
  # was written and nothing switches it off, the AWS provider refuses a role name over 64 characters
  # at plan, and the precondition in kms.tf refused an identifier over 63. So no identifier over 44
  # ever planned, and every one that exists keeps its bytes. A caller's rds_cluster_name is never
  # rewritten: it is checked by that precondition instead.
  derived_cluster_identifier_full     = "rds-${local.name_stem}"
  derived_cluster_identifier_deployed = lower(replace(local.derived_cluster_identifier_full, "/[^-a-zA-Z0-9]/", ""))
  cluster_identifier_max              = var.rds_monitoring_role_enabled ? 64 - length("-enhanced-monitoring") : 63
  derived_cluster_identifier = (
    length(local.derived_cluster_identifier_deployed) <= local.cluster_identifier_max
    ? local.derived_cluster_identifier_full
    : format("%s-%s", replace(substr(local.derived_cluster_identifier_deployed, 0, local.cluster_identifier_max - 8), "/-+$/", ""), substr(sha256(local.derived_cluster_identifier_deployed), 0, 7))
  )

  cluster_identifier = var.rds_cluster_name != "" ? var.rds_cluster_name : local.derived_cluster_identifier
  master_secret_name = "rds-${local.name_stem}"
  extra_secret_name  = "rds-${local.name_stem}-extra"
  secret_key_alias   = "alias/${local.name_stem}_rds_secret_key"

  # The cluster module derives every name it creates from `name` the way its label module does:
  # lower case, with every character other than a letter, a digit or a hyphen removed. This is the
  # identifier the service sees, and the one the length check reads.
  deployed_cluster_identifier = lower(replace(local.cluster_identifier, "/[^-a-zA-Z0-9]/", ""))

  # The caller's extra password when given, otherwise the generated one.
  extra_password = var.rds_extra_credentials.password != null ? var.rds_extra_credentials.password : one(random_password.dbpass_extra[*].result)
}
