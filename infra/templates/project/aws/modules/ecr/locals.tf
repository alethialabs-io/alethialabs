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

  # Empty when the region has no code; the `repository_names` output refuses to plan then.
  region_code = var.aws_region_code != null ? var.aws_region_code : lookup(local.region_codes, var.aws_region, "")

  name_tag = "${local.region_code}-${var.environment}-${var.project_name}"

  # Deployed repository names. A changed name replaces the repository and loses its images.
  repository_names = {
    for key, base in var.ecr_names_map :
    key => var.ecr_prefix_with_projectname ? "${var.project_name}-${base}" : base
  }

  # Checked by the repository_names output, only for repositories that will be created.
  invalid_repository_names = [
    for key, name in local.repository_names : "${key} = \"${name}\""
    if var.ecr_create_repository && (length(name) < 2 || length(name) > 256 || !can(regex("^(?:[a-z0-9]+(?:[._-][a-z0-9]+)*/)*[a-z0-9]+(?:[._-][a-z0-9]+)*$", name)))
  ]

  # One instance per logical key, and none while the create switch is off.
  repositories = var.ecr_create_repository ? var.ecr_names_map : {}

  # Image settings per repository. A repository named in ecr_repo_settings takes both settings from
  # its entry (an omitted field is true); any other repository takes the project-wide defaults.
  image_settings = {
    for key in keys(var.ecr_names_map) : key => (
      contains(keys(var.ecr_repo_settings), key)
      ? {
        image_tag_mutability = var.ecr_repo_settings[key].immutable_tags ? "IMMUTABLE" : "MUTABLE"
        image_scan_on_push   = var.ecr_repo_settings[key].vulnerability_scanning
      }
      : {
        image_tag_mutability = var.ecr_repository_image_tag_mutability == "IMMUTABLE" ? "IMMUTABLE" : "MUTABLE"
        image_scan_on_push   = var.ecr_repository_image_scan_on_push
      }
    )
  }

  # The built-in lifecycle policy. Rule 1 expires untagged images 14 days after they were pushed.
  # Rule 2 counts ALL images, tagged or untagged, and expires everything but the newest 30.
  default_lifecycle_policy = jsonencode({
    rules = [
      {
        rulePriority = 1
        description  = "Expire untagged images 14 days after they were pushed"
        selection = {
          tagStatus   = "untagged"
          countType   = "sinceImagePushed"
          countUnit   = "days"
          countNumber = 14
        }
        action = { type = "expire" }
      },
      {
        rulePriority = 2
        description  = "Keep the newest 30 images, tagged or untagged"
        selection = {
          tagStatus   = "any"
          countType   = "imageCountMoreThan"
          countNumber = 30
        }
        action = { type = "expire" }
      },
    ]
  })

  lifecycle_policy = (
    var.ecr_repository_lifecycle_policy == null ? local.default_lifecycle_policy :
    var.ecr_repository_lifecycle_policy == "" ? local.default_lifecycle_policy :
    var.ecr_repository_lifecycle_policy
  )
}
