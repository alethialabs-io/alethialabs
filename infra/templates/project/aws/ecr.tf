# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only

# The project's ECR repositories. The module is always instantiated and creates repositories only
# when ECR is asked for and the registry provider is native.
module "ecr" {
  source = "./modules/ecr"

  ecr_create_repository = var.provision_ecr && var.registry_provider == "native"

  aws_region      = var.region
  aws_region_code = local.aws_regions_short[var.region]
  environment     = var.environment
  project_name    = var.project_name

  ecr_names_map                         = var.ecr_names_map
  ecr_repository_type                   = var.ecr_repository_type
  ecr_repository_encryption_type        = var.ecr_repository_encryption_type
  ecr_repository_read_write_access_arns = var.ecr_repository_read_write_access_arns
  ecr_repository_read_access_arns       = var.ecr_repository_read_access_arns

  # Per-repository image settings by ecr_names_map key; a repository without an entry takes the two
  # project-wide defaults below.
  ecr_repo_settings                   = var.ecr_repo_settings
  ecr_repository_image_scan_on_push   = var.ecr_repository_image_scan_on_push
  ecr_repository_image_tag_mutability = var.ecr_repository_image_tag_mutability

  ecr_manage_registry_scanning_configuration = var.ecr_manage_registry_scanning_configuration
  ecr_registry_scan_type                     = var.ecr_registry_scan_type
  ecr_registry_scan_rules                    = var.ecr_registry_scan_rules

  ecr_create_lifecycle_policy     = var.ecr_create_lifecycle_policy
  ecr_repository_lifecycle_policy = var.ecr_repository_lifecycle_policy

  resources_tags = local.aws_default_tags
}
