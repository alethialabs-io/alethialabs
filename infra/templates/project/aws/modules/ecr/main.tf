# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only

# One repository per logical key. The repository, its policy and its lifecycle policy live inside
# this module call at addresses the upstream module chooses, so its source and version are part of
# the state layout: changing either moves or replaces every repository.
module "ecr" {
  source  = "terraform-aws-modules/ecr/aws"
  version = "2.4.0"

  for_each = local.repositories

  create_repository = true
  repository_type   = var.ecr_repository_type
  repository_name   = local.repository_names[each.key]

  repository_read_write_access_arns = var.ecr_repository_read_write_access_arns
  repository_read_access_arns       = var.ecr_repository_read_access_arns
  repository_encryption_type        = var.ecr_repository_encryption_type

  # Null rather than false when off, so the attribute stays unset as it always was.
  repository_force_delete = var.ecr_repository_force_delete ? true : null

  repository_image_scan_on_push   = local.image_settings[each.key].image_scan_on_push
  repository_image_tag_mutability = local.image_settings[each.key].image_tag_mutability

  # One account-wide setting; the switch's validation allows it with a single repository only.
  manage_registry_scanning_configuration = var.ecr_manage_registry_scanning_configuration
  registry_scan_type                     = var.ecr_registry_scan_type
  registry_scan_rules                    = var.ecr_registry_scan_rules

  create_lifecycle_policy     = var.ecr_create_lifecycle_policy
  repository_lifecycle_policy = local.lifecycle_policy

  tags = merge(var.resources_tags, {
    component   = "ecr"
    env         = var.environment
    name        = local.name_tag
    "repo-base" = each.value
  })
}
