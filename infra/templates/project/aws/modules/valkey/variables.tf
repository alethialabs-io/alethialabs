# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only

################################################################################
# Naming
################################################################################

variable "aws_region" {
  type        = string
  description = "AWS region the cache lives in, for example `us-east-1`. Only its short code is used, in deployed names. It must be a region of the short-code table in locals.tf unless `aws_region_code` is given."

  validation {
    condition     = can(regex("^[a-z]{2}(-[a-z]+)+-[0-9]+$", var.aws_region))
    error_message = "aws_region must be an AWS region name such as us-east-1."
  }
}

variable "aws_region_code" {
  type        = string
  default     = null
  description = "Short code of `aws_region` used in deployed names, for example `ue1`. Null means it is looked up in the module's short-code table. A caller that keeps its own table passes its code here, so one table decides it."

  validation {
    condition     = var.aws_region_code == null || can(regex("^[a-z0-9]{3}$", var.aws_region_code))
    error_message = "aws_region_code must be three lower-case letters or digits, for example ue1."
  }
}

variable "environment" {
  type        = string
  description = "Environment name, for example `production`. Part of every deployed name."

  validation {
    condition     = length(var.environment) > 0
    error_message = "environment must not be empty."
  }
}

variable "product_name" {
  type        = string
  description = "Project name, for example `demo`. Part of every deployed name."

  validation {
    condition     = length(var.product_name) > 0
    error_message = "product_name must not be empty."
  }
}

################################################################################
# Network
################################################################################

variable "vpc_id" {
  type        = string
  description = "ID of the VPC the cache's security group is created in, for example `vpc-0123456789abcdef0`."

  validation {
    condition     = can(regex("^vpc-[0-9a-f]+$", var.vpc_id))
    error_message = "vpc_id must be a VPC ID such as vpc-0123456789abcdef0."
  }
}

variable "subnet_ids" {
  type        = list(string)
  description = "Subnets the cache's endpoint is placed in, all in `vpc_id` and each in a different Availability Zone."

  validation {
    condition     = length(var.subnet_ids) > 0 && alltrue([for id in var.subnet_ids : can(regex("^subnet-[0-9a-f]+$", id))])
    error_message = "subnet_ids must name at least one subnet, each a subnet ID such as subnet-0123456789abcdef0."
  }

  validation {
    condition     = length(distinct(var.subnet_ids)) == length(var.subnet_ids)
    error_message = "subnet_ids must not name a subnet twice."
  }
}

variable "redis_allowed_security_group_ids" {
  type        = list(string)
  description = "Security groups whose members may connect to the cache port. Empty admits nobody. The name is shared with the replication-group cache module, which reads the same root list."

  validation {
    condition     = alltrue([for id in var.redis_allowed_security_group_ids : can(regex("^sg-[0-9a-f]+$", id))])
    error_message = "Each redis_allowed_security_group_ids entry must be a security group ID such as sg-0123456789abcdef0."
  }
}

variable "security_group_name" {
  type        = string
  default     = "valkey-serverless-sg"
  description = "Name of the cache's security group. The default is a fixed name, so two caches in one VPC collide on it; set a distinct name (for example `<region code>-<environment>-<product>-valkey-sg`) for the second. Changing the name of an existing group replaces it."

  validation {
    condition     = length(var.security_group_name) > 0 && length(var.security_group_name) <= 255 && !startswith(lower(var.security_group_name), "sg-")
    error_message = "security_group_name must be 1 to 255 characters and must not start with sg-."
  }
}

################################################################################
# Cache
################################################################################

variable "engine_version" {
  type        = string
  default     = "7"
  description = "Major Valkey version, for example `7` or `8`."

  validation {
    condition     = can(regex("^[0-9]+$", var.engine_version))
    error_message = "engine_version must be a major version number such as 7 or 8, without a minor part."
  }
}

variable "data_storage_max" {
  type        = number
  default     = 2
  description = "Most data the cache may hold, in GB."

  validation {
    condition     = var.data_storage_max >= 1 && floor(var.data_storage_max) == var.data_storage_max
    error_message = "data_storage_max must be a whole number of GB, at least 1."
  }
}

variable "ecpu_per_second_max" {
  type        = number
  default     = 1000
  description = "Most ElastiCache Processing Units the cache may use per second."

  validation {
    condition     = var.ecpu_per_second_max >= 1 && floor(var.ecpu_per_second_max) == var.ecpu_per_second_max
    error_message = "ecpu_per_second_max must be a positive whole number."
  }
}

variable "snapshot_time" {
  type        = string
  default     = "05:00"
  description = "Time of the daily snapshot, `HH:MM` in UTC."

  validation {
    condition     = can(regex("^([01][0-9]|2[0-3]):[0-5][0-9]$", var.snapshot_time))
    error_message = "snapshot_time must be HH:MM in 24-hour UTC, for example 05:00."
  }
}

variable "snapshot_retention_limit" {
  type        = number
  default     = null
  description = "Days to keep automatic snapshots, 0 to 35. Null leaves it unset, so the service default applies."

  validation {
    condition     = var.snapshot_retention_limit == null || (try(var.snapshot_retention_limit >= 0 && var.snapshot_retention_limit <= 35 && floor(var.snapshot_retention_limit) == var.snapshot_retention_limit, false))
    error_message = "snapshot_retention_limit must be a whole number of days from 0 to 35, or null."
  }
}

################################################################################
# User and credentials
################################################################################

variable "create_valkey_user_and_secret" {
  type        = bool
  default     = true
  description = "Create a cache user with a generated password, a user group holding it (attached to the cache), and a Secrets Manager secret with the credentials. False creates none of them and attaches no user group."
}

variable "user_access_string" {
  type        = string
  default     = "on ~* +@all"
  description = "Access string of the cache user. The default enables the user with every key and every command."

  validation {
    condition     = can(regex("\\S", var.user_access_string))
    error_message = "user_access_string must not be blank."
  }
}

variable "secret_recovery_window_in_days" {
  type        = number
  default     = 0
  description = "Days Secrets Manager keeps the credential secret after it is deleted: 0 deletes it at once, so the environment can be destroyed and created again under the same name; otherwise 7 to 30."

  validation {
    condition     = var.secret_recovery_window_in_days == 0 || (var.secret_recovery_window_in_days >= 7 && var.secret_recovery_window_in_days <= 30)
    error_message = "secret_recovery_window_in_days must be 0, or from 7 to 30."
  }
}
