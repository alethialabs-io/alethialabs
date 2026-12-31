# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only

################################################################################
# Naming and account
################################################################################

variable "aws_region" {
  type        = string
  description = "AWS region the cluster lives in, for example `us-east-1`. Only its short code is used, in deployed names. It must be a region of the short-code table in locals.tf unless `aws_region_code` is given."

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

variable "project_name" {
  type        = string
  description = "Project name, for example `demo`. Part of every deployed name."

  validation {
    condition     = length(var.project_name) > 0
    error_message = "project_name must not be empty."
  }
}

variable "aws_account_id" {
  type        = string
  description = "ID of the account the cluster lives in. Its root principal is the one principal of the secret key's policy, which delegates the key's use to IAM in that account."

  validation {
    condition     = can(regex("^[0-9]{12}$", var.aws_account_id))
    error_message = "aws_account_id must be a 12-digit AWS account ID."
  }
}

variable "rds_cluster_name" {
  type        = string
  default     = ""
  description = "Cluster identifier to use instead of the derived `rds-<region code>-<environment>-<project_name>`. Empty keeps the derived one. It names the cluster, its security group, its DB subnet group and its parameter groups; the credential secrets and the secret key's alias keep the derived stem. Changing it on an existing cluster replaces the cluster."
}

################################################################################
# Network
################################################################################

variable "rds_vpc_id" {
  type        = string
  description = "ID of the VPC the cluster's security group is created in."
}

variable "rds_subnets" {
  type        = list(string)
  description = "Subnets of the cluster's DB subnet group, in at least two Availability Zones of `rds_vpc_id`."
}

variable "rds_security_groups" {
  type        = list(string)
  default     = []
  description = "Security groups whose members may connect to the database port: one ingress rule per element. An element may be null (the caller does not know the group yet); its rule then has no source group. The number of rules follows the list's length, so the length must be known when the plan is made."
}

variable "rds_allowed_cidr_blocks" {
  type        = list(string)
  default     = []
  description = "IPv4 address ranges that may connect to the database port, in one ingress rule. Empty adds no rule."

  validation {
    condition     = alltrue([for c in var.rds_allowed_cidr_blocks : can(cidrhost(c, 0)) && !strcontains(c, ":")])
    error_message = "Each rds_allowed_cidr_blocks entry must be an IPv4 CIDR block such as 10.0.0.0/16."
  }
}

################################################################################
# Cluster
################################################################################

variable "rds_config" {
  type = object({
    engine         = string
    engine_version = string
    engine_mode    = string
    cluster_family = string
    cluster_size   = number
    db_port        = number
    db_name        = string
  })
  description = "Engine (`aurora-postgresql` or `aurora-mysql`), engine version, engine mode (`provisioned` for Serverless v2), parameter-group family (for example `aurora-postgresql16`), number of instances, database port and the name of the database created with the cluster (empty creates none). The caller decides every field. Changing the engine, the family or the database name of an existing cluster replaces it."

  validation {
    condition     = startswith(var.rds_config.engine, "aurora")
    error_message = "rds_config.engine must be an Aurora engine such as aurora-postgresql or aurora-mysql."
  }

  validation {
    condition     = length(var.rds_config.engine_version) > 0 && length(var.rds_config.engine_mode) > 0 && length(var.rds_config.cluster_family) > 0
    error_message = "rds_config.engine_version, rds_config.engine_mode and rds_config.cluster_family must not be empty."
  }

  validation {
    condition     = var.rds_config.cluster_size >= 1 && var.rds_config.cluster_size <= 16 && floor(var.rds_config.cluster_size) == var.rds_config.cluster_size
    error_message = "rds_config.cluster_size must be a whole number from 1 to 16 (one writer and up to 15 readers)."
  }

  validation {
    condition     = var.rds_config.db_port >= 1150 && var.rds_config.db_port <= 65535 && floor(var.rds_config.db_port) == var.rds_config.db_port
    error_message = "rds_config.db_port must be a whole number from 1150 to 65535."
  }

  validation {
    condition     = var.rds_config.db_name == "" || can(regex("^[A-Za-z][A-Za-z0-9_]{0,62}$", var.rds_config.db_name))
    error_message = "rds_config.db_name must be empty, or start with a letter and hold at most 63 letters, digits and underscores."
  }
}

variable "rds_scaling_config" {
  type = object({
    min_capacity = number
    max_capacity = number
  })
  default = {
    min_capacity = 1.0
    max_capacity = 4.0
  }
  description = "Serverless v2 capacity range of each instance, in Aurora capacity units (ACUs)."

  validation {
    condition     = var.rds_scaling_config.min_capacity >= 0 && var.rds_scaling_config.max_capacity >= var.rds_scaling_config.min_capacity && var.rds_scaling_config.max_capacity >= 1 && var.rds_scaling_config.max_capacity <= 256
    error_message = "rds_scaling_config needs 0 <= min_capacity <= max_capacity, and max_capacity from 1 to 256."
  }
}

variable "rds_instance_type" {
  type        = string
  default     = "db.serverless"
  description = "Instance class. While `rds_scaling_config` is set, which it always is, the instances are `db.serverless` whatever this says."

  validation {
    condition     = startswith(var.rds_instance_type, "db.")
    error_message = "rds_instance_type must be an instance class such as db.serverless or db.r6g.large."
  }
}

variable "rds_cluster_parameters" {
  type = list(object({
    name         = string
    value        = string
    apply_method = string
  }))
  default     = []
  description = "Parameters of the cluster parameter group. `apply_method` is `immediate` or `pending-reboot`."

  validation {
    condition     = alltrue([for p in var.rds_cluster_parameters : contains(["immediate", "pending-reboot"], p.apply_method)])
    error_message = "Each rds_cluster_parameters entry's apply_method must be immediate or pending-reboot."
  }
}

variable "rds_storage_encrypted" {
  type        = bool
  default     = true
  description = "Whether the cluster's storage is encrypted. The cluster is always given the module's key, which the service accepts only for encrypted storage, so this must stay true."

  validation {
    condition     = var.rds_storage_encrypted
    error_message = "rds_storage_encrypted must be true: the cluster is always encrypted with the module's key."
  }
}

variable "rds_default_username" {
  type        = string
  default     = "postgres"
  description = "Admin user name of the cluster, also stored in the master secret. Changing it on an existing cluster replaces the cluster."

  validation {
    condition     = can(regex("^[A-Za-z][A-Za-z0-9_]{0,62}$", var.rds_default_username))
    error_message = "rds_default_username must start with a letter and hold at most 63 letters, digits and underscores."
  }
}

variable "rds_iam_auth_enabled" {
  type        = bool
  default     = false
  description = "Whether IAM database authentication is on."
}

variable "rds_logs_exports" {
  type        = list(string)
  description = "Log types exported to CloudWatch Logs, for example `[\"postgresql\"]` for Aurora PostgreSQL, or `audit`, `error`, `general`, `slowquery` for Aurora MySQL."

  validation {
    condition     = alltrue([for l in var.rds_logs_exports : length(l) > 0])
    error_message = "rds_logs_exports must not hold an empty string."
  }
}

variable "rds_backup_retention_period" {
  type        = number
  default     = 5
  description = "Days of automated backups kept."

  validation {
    condition     = var.rds_backup_retention_period >= 1 && var.rds_backup_retention_period <= 35 && floor(var.rds_backup_retention_period) == var.rds_backup_retention_period
    error_message = "rds_backup_retention_period must be a whole number of days from 1 to 35."
  }
}

variable "rds_auto_minor_version_upgrade" {
  type        = bool
  default     = false
  description = "Whether the instances take minor engine upgrades automatically in the maintenance window."
}

variable "rds_deletion_protection" {
  type        = bool
  default     = null
  description = "Whether the cluster refuses deletion. Null (the default) turns it on when environment is `production` and off otherwise. To tear down a protected cluster, set it false and apply first."
}

variable "rds_skip_final_snapshot" {
  type        = bool
  default     = false
  description = "Whether deleting the cluster skips the final snapshot. False by default: every deletion keeps a final snapshot named `<cluster identifier>-final-<suffix>`, the suffix drawn once per cluster, which costs snapshot storage until it is deleted."
}

################################################################################
# Monitoring
################################################################################

variable "rds_monitoring_interval" {
  type        = number
  default     = 10
  description = "Enhanced Monitoring interval in seconds; 0 turns it off."

  validation {
    condition     = contains([0, 1, 5, 10, 15, 30, 60], var.rds_monitoring_interval)
    error_message = "rds_monitoring_interval must be one of 0, 1, 5, 10, 15, 30 or 60."
  }
}

variable "rds_monitoring_role_enabled" {
  type        = bool
  default     = true
  description = "Whether the module creates the IAM role Enhanced Monitoring uses."
}

variable "rds_performance" {
  type        = bool
  default     = true
  description = "Whether Performance Insights is on. Its data is encrypted with the cluster key."
}

variable "rds_performance_retention" {
  type        = number
  default     = 7
  description = "Days of Performance Insights data kept: 7, a multiple of 31 up to 713, or 731."

  validation {
    condition     = contains([7, 731], var.rds_performance_retention) || (var.rds_performance_retention >= 31 && var.rds_performance_retention <= 713 && var.rds_performance_retention % 31 == 0)
    error_message = "rds_performance_retention must be 7, a multiple of 31 up to 713, or 731."
  }
}

################################################################################
# Credentials and tags
################################################################################

variable "rds_extra_credentials" {
  type = object({
    username = string
    password = optional(string)
    database = string
  })
  default = {
    username = "demouser"
    database = "demodb"
  }
  description = "A second set of credentials stored in the extra secret: a user name, a password (null generates one) and a database name. The module only stores them; creating that user and database in the engine is a bootstrap step's job."

  validation {
    condition     = var.rds_extra_credentials.password == null || try(length(var.rds_extra_credentials.password) > 0, false)
    error_message = "rds_extra_credentials.password must be omitted (one is generated) or non-empty."
  }

  validation {
    condition     = length(var.rds_extra_credentials.username) > 0 && length(var.rds_extra_credentials.database) > 0
    error_message = "rds_extra_credentials.username and rds_extra_credentials.database must not be empty."
  }
}

variable "rds_tags" {
  type        = map(string)
  default     = {}
  description = "Tags for the cluster and the resources around it, and for both secrets. The provider's default tags are added to every taggable resource as well."
}
