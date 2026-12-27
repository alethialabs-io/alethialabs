# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only

################################################################################
# Naming
################################################################################

variable "aws_region" {
  type        = string
  description = "AWS region the repositories live in, for example `us-east-1`. Only its short code is used, in the `name` tag. It must be a region of the short-code table in locals.tf unless `aws_region_code` is given."

  validation {
    condition     = can(regex("^[a-z]{2}(-[a-z]+)+-[0-9]+$", var.aws_region))
    error_message = "aws_region must be an AWS region name such as us-east-1."
  }
}

variable "aws_region_code" {
  type        = string
  default     = null
  description = "Short code of `aws_region` used in the `name` tag, for example `ue1`. Null means it is looked up in the module's short-code table. A caller that keeps its own table passes its code here, so one table decides it."

  validation {
    condition     = var.aws_region_code == null || can(regex("^[a-z0-9]{3}$", var.aws_region_code))
    error_message = "aws_region_code must be three lower-case letters or digits, for example ue1."
  }
}

variable "environment" {
  type        = string
  description = "Environment name, for example `production`. It appears in the `env` and `name` tags."

  validation {
    condition     = length(var.environment) > 0
    error_message = "environment must not be empty."
  }
}

variable "project_name" {
  type        = string
  description = "Project name, for example `demo`. With `ecr_prefix_with_projectname` on it is the first part of every repository name: `<project_name>-<base name>`."

  validation {
    condition     = length(var.project_name) > 0
    error_message = "project_name must not be empty."
  }
}

################################################################################
# Repositories
################################################################################

variable "ecr_create_repository" {
  type        = bool
  default     = false
  description = "Create the repositories in `ecr_names_map`. False creates none, whatever the map holds."
}

variable "ecr_names_map" {
  type        = map(string)
  default     = {}
  description = "Repositories to create: a logical key mapped to the repository's base name, for example `{ app = \"app-images\" }`. The key is the state address of the repository and the key of `repository_urls_map`. Each composed name is checked at plan time: 2 to 256 characters, lower-case letters and digits separated by single `.`, `_` or `-`."
}

variable "ecr_prefix_with_projectname" {
  type        = bool
  default     = true
  description = "Name each repository `<project_name>-<base name>`. False names it by the base name alone."
}

variable "ecr_repository_type" {
  type        = string
  default     = "private"
  description = "Repository type: `private` or `public`."

  validation {
    condition     = contains(["private", "public"], var.ecr_repository_type)
    error_message = "ecr_repository_type must be private or public."
  }
}

variable "ecr_repository_read_write_access_arns" {
  type        = list(string)
  default     = []
  description = "ARNs of the IAM principals that may push to and pull from every repository."
}

variable "ecr_repository_read_access_arns" {
  type        = list(string)
  default     = []
  description = "ARNs of the IAM principals that may pull from every repository. When both ARN lists are empty, pull access is granted to the account root, which defers to the account's IAM policies."
}

variable "ecr_repository_encryption_type" {
  type        = string
  default     = "AES256"
  description = "Encryption at rest: `AES256`, `KMS` or `KMS_DSSE`. With a KMS type no key is named, so the AWS-managed ECR key is used."

  validation {
    condition     = contains(["AES256", "KMS", "KMS_DSSE"], var.ecr_repository_encryption_type)
    error_message = "ecr_repository_encryption_type must be AES256, KMS or KMS_DSSE."
  }
}

variable "ecr_repository_force_delete" {
  type        = bool
  default     = false
  description = "Let a repository be deleted while it still holds images. Default false: destroying a repository that holds images fails, which protects the images."
}

################################################################################
# Image settings
################################################################################

variable "ecr_repo_settings" {
  type = map(object({
    immutable_tags         = optional(bool, true)
    vulnerability_scanning = optional(bool, true)
  }))
  default     = {}
  description = <<-EOT
    Per-repository image settings, keyed like `ecr_names_map`. A repository named here takes BOTH
    settings from its entry, and a field the entry leaves out is true; the project-wide defaults
    below do not apply to it. Entries for keys that are not in `ecr_names_map` are ignored.

    - `immutable_tags`: true makes tags `IMMUTABLE`, false `MUTABLE`.
    - `vulnerability_scanning`: scan each image when it is pushed.
  EOT
}

variable "ecr_repository_image_scan_on_push" {
  type        = bool
  default     = true
  description = "Scan on push for every repository that `ecr_repo_settings` does not name."
}

variable "ecr_repository_image_tag_mutability" {
  type        = string
  default     = "IMMUTABLE"
  description = "Tag mutability, `IMMUTABLE` or `MUTABLE`, for every repository that `ecr_repo_settings` does not name."

  validation {
    condition     = contains(["MUTABLE", "IMMUTABLE"], var.ecr_repository_image_tag_mutability)
    error_message = "ecr_repository_image_tag_mutability must be MUTABLE or IMMUTABLE."
  }
}

################################################################################
# Registry scanning
################################################################################

variable "ecr_manage_registry_scanning_configuration" {
  type        = bool
  default     = false
  description = "Manage the registry scanning configuration. That configuration is one setting per account and region, so it can be managed for at most one repository of this module."

  validation {
    condition     = !var.ecr_manage_registry_scanning_configuration || !var.ecr_create_repository || length(var.ecr_names_map) <= 1
    error_message = "ecr_manage_registry_scanning_configuration manages one account-wide setting, and every repository would manage it again. Turn it on only with a single repository in ecr_names_map."
  }
}

variable "ecr_registry_scan_type" {
  type        = string
  default     = "BASIC"
  description = "Registry scan type when the scanning configuration is managed: `BASIC` or `ENHANCED`."

  validation {
    condition     = contains(["BASIC", "ENHANCED"], var.ecr_registry_scan_type)
    error_message = "ecr_registry_scan_type must be BASIC or ENHANCED."
  }
}

variable "ecr_registry_scan_rules" {
  type        = any
  default     = []
  description = "Registry scanning rules when the scanning configuration is managed. Each rule is an object with `scan_frequency` and a `filter` list of `{ filter, filter_type }` objects."
}

################################################################################
# Lifecycle policy
################################################################################

variable "ecr_create_lifecycle_policy" {
  type        = bool
  default     = true
  description = "Attach the lifecycle policy to every repository."
}

variable "ecr_repository_lifecycle_policy" {
  type        = string
  default     = null
  description = "Lifecycle policy document (JSON) for every repository. Null or an empty string means the built-in policy: untagged images expire 14 days after they were pushed, and of all images, tagged or untagged, only the newest 30 are kept."

  validation {
    condition = (
      var.ecr_repository_lifecycle_policy == null ? true :
      var.ecr_repository_lifecycle_policy == "" ? true :
      can(jsondecode(var.ecr_repository_lifecycle_policy).rules) && length(var.ecr_repository_lifecycle_policy) >= 100
    )
    error_message = "ecr_repository_lifecycle_policy must be a JSON document with a rules list, at least 100 characters long (the service refuses a shorter one), or null to use the built-in policy."
  }
}

################################################################################
# Tags
################################################################################

variable "resources_tags" {
  type        = map(string)
  default     = {}
  description = "Tags placed on every repository. The module's own `component`, `env`, `name` and `repo-base` tags win a shared key."
}
