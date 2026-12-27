# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only

################################################################################
# Naming
################################################################################

variable "aws_region" {
  type        = string
  description = "AWS region the cache lives in, for example `us-east-1`. Used for its short code in deployed names (unless `aws_region_code` is given) and in the default S3 log prefix."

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
  description = "Environment name, for example `production`. Part of the deployed names."

  validation {
    condition     = length(var.environment) > 0
    error_message = "environment must not be empty."
  }
}

variable "product_name" {
  type        = string
  description = "Project name, for example `demo`. Part of the deployed names."

  validation {
    condition     = length(var.product_name) > 0
    error_message = "product_name must not be empty."
  }
}

# The four identifiers below are derived by the caller (the root derives them in checks_naming.tf)
# and used exactly as given. Each is fixed when the resource is created: a different value replaces
# the replication group, the user or the user group.

variable "redis_name" {
  type        = string
  description = "Replication group id, for example `redis-ue1-production-demo`. Also part of each tenant policy's name."

  validation {
    condition     = length(var.redis_name) <= 40 && can(regex("^[a-zA-Z][a-zA-Z0-9-]*$", var.redis_name)) && !strcontains(var.redis_name, "--") && !endswith(var.redis_name, "-")
    error_message = "redis_name must be 1 to 40 letters, digits and single hyphens, start with a letter and not end with a hyphen."
  }
}

variable "redis_user_name" {
  type        = string
  description = "User id and user name of the password user. The credential secret is named after it."

  validation {
    condition     = length(var.redis_user_name) <= 40 && can(regex("^[a-zA-Z][a-zA-Z0-9-]*$", var.redis_user_name)) && !strcontains(var.redis_user_name, "--") && !endswith(var.redis_user_name, "-")
    error_message = "redis_user_name must be 1 to 40 letters, digits and single hyphens, start with a letter and not end with a hyphen."
  }
}

variable "redis_user_group_name" {
  type        = string
  description = "User group id, for example `ue1-production-demo`."

  validation {
    condition     = length(var.redis_user_group_name) <= 40 && can(regex("^[a-zA-Z][a-zA-Z0-9-]*$", var.redis_user_group_name)) && !strcontains(var.redis_user_group_name, "--") && !endswith(var.redis_user_group_name, "-")
    error_message = "redis_user_group_name must be 1 to 40 letters, digits and single hyphens, start with a letter and not end with a hyphen."
  }
}

variable "redis_default_user_id" {
  type        = string
  description = "User id of the switched-off user named `default` that every user group must hold, for example `restricted-production-default-user`. With `aws_existing_default_user` it names a user that already exists."

  validation {
    condition     = length(var.redis_default_user_id) <= 40 && can(regex("^[a-zA-Z][a-zA-Z0-9-]*$", var.redis_default_user_id)) && !strcontains(var.redis_default_user_id, "--") && !endswith(var.redis_default_user_id, "-")
    error_message = "redis_default_user_id must be 1 to 40 letters, digits and single hyphens, start with a letter and not end with a hyphen."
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
  default     = []
  description = "Subnets of the subnet group the module creates. Give these or `elasticache_subnet_group_name`. The list's length must be known at plan time."

  validation {
    condition     = alltrue([for id in var.subnet_ids : can(regex("^subnet-[0-9a-f]+$", id))])
    error_message = "Each subnet_ids entry must be a subnet ID such as subnet-0123456789abcdef0."
  }

  validation {
    condition     = length(distinct(var.subnet_ids)) == length(var.subnet_ids)
    error_message = "subnet_ids must not name a subnet twice."
  }
}

variable "elasticache_subnet_group_name" {
  type        = string
  default     = ""
  description = "Name of an existing ElastiCache subnet group to place the cache in. Empty means the module creates one from `subnet_ids`."
}

variable "allowed_cidr_blocks" {
  type        = list(string)
  description = "Address ranges admitted to the cache port. Empty adds no range rule."

  validation {
    condition     = alltrue([for cidr in var.allowed_cidr_blocks : can(cidrhost(cidr, 0))])
    error_message = "Each allowed_cidr_blocks entry must be a CIDR range such as 10.0.0.0/16."
  }
}

variable "allowed_security_group_ids" {
  type        = list(string)
  default     = []
  description = "Security groups whose members are admitted to the cache port. Empty adds no group rule."

  validation {
    condition     = alltrue([for id in var.allowed_security_group_ids : can(regex("^sg-[0-9a-f]+$", id))])
    error_message = "Each allowed_security_group_ids entry must be a security group ID such as sg-0123456789abcdef0."
  }
}

variable "additional_security_group_ids_to_associate" {
  type        = list(string)
  default     = []
  description = "Further security groups attached to the replication group, beside the module's own. They are not modified."

  validation {
    condition     = alltrue([for id in var.additional_security_group_ids_to_associate : can(regex("^sg-[0-9a-f]+$", id))])
    error_message = "Each additional_security_group_ids_to_associate entry must be a security group ID such as sg-0123456789abcdef0."
  }
}

variable "port" {
  type        = number
  default     = 6379
  description = "Port the cache listens on and the security group admits. Fixed when the replication group is created."

  validation {
    condition     = var.port >= 1 && var.port <= 65535 && floor(var.port) == var.port
    error_message = "port must be a whole number from 1 to 65535."
  }
}

################################################################################
# Replication group
################################################################################

variable "description" {
  type        = string
  default     = ""
  description = "Description of the replication group. Empty means `Redis instance <region code>-<environment>-<product_name>`."
}

variable "instance_type" {
  type        = string
  default     = "cache.t3.micro"
  description = "Node type, for example `cache.t3.micro`."

  validation {
    condition     = can(regex("^cache\\.[a-z0-9-]+\\.[a-z0-9]+$", var.instance_type))
    error_message = "instance_type must be an ElastiCache node type such as cache.t3.micro."
  }
}

variable "cluster_size" {
  type        = number
  default     = 1
  description = "Number of nodes when cluster mode is off. Ignored in cluster mode."

  validation {
    condition     = var.cluster_size >= 1 && floor(var.cluster_size) == var.cluster_size
    error_message = "cluster_size must be a whole number, at least 1."
  }
}

variable "cluster_mode_enabled" {
  type        = bool
  default     = true
  description = "Sharded cluster mode. Switching it on an existing replication group changes its topology."
}

variable "cluster_mode_num_node_groups" {
  type        = number
  default     = 1
  description = "Number of shards in cluster mode."

  validation {
    condition     = var.cluster_mode_num_node_groups >= 1 && floor(var.cluster_mode_num_node_groups) == var.cluster_mode_num_node_groups
    error_message = "cluster_mode_num_node_groups must be a whole number, at least 1."
  }
}

variable "cluster_mode_replicas_per_node_group" {
  type        = number
  default     = 1
  description = "Number of replicas per shard in cluster mode, 0 to 5."

  validation {
    condition     = var.cluster_mode_replicas_per_node_group >= 0 && var.cluster_mode_replicas_per_node_group <= 5 && floor(var.cluster_mode_replicas_per_node_group) == var.cluster_mode_replicas_per_node_group
    error_message = "cluster_mode_replicas_per_node_group must be a whole number from 0 to 5."
  }
}

variable "multi_az_enabled" {
  type        = bool
  default     = true
  description = "Place replicas in other Availability Zones and fail over across them."
}

variable "automatic_failover_enabled" {
  type        = bool
  default     = true
  description = "Promote a replica when the primary fails. Always on in cluster mode."
}

variable "engine_version" {
  type        = string
  default     = "7.0"
  description = "Redis engine version, for example `7.1`."

  validation {
    condition     = can(regex("^[0-9]+(\\.[0-9x]+)*$", var.engine_version))
    error_message = "engine_version must be a version such as 7.1."
  }
}

variable "family" {
  type        = string
  default     = "redis7"
  description = "Parameter group family matching `engine_version`, for example `redis7`. Part of the parameter group's name."

  validation {
    condition     = can(regex("^redis[0-9]", var.family))
    error_message = "family must be a Redis parameter group family such as redis7."
  }
}

variable "parameter" {
  type = list(object({
    name  = string
    value = string
  }))
  default     = []
  description = "Parameters set in the parameter group. Cluster mode adds `cluster-enabled = yes` itself."
}

variable "parameter_group_description" {
  type        = string
  default     = null
  description = "Description of the parameter group. Null means `Elasticache parameter group <parameter group name>`."
}

variable "at_rest_encryption_enabled" {
  type        = bool
  default     = true
  description = "Encrypt data at rest with the module's key. Fixed when the replication group is created."
}

variable "transit_encryption_enabled" {
  type        = bool
  default     = true
  description = "Encrypt traffic to and between nodes. No auth token is set; clients authenticate as a user of the user group."
}

variable "snapshot_retention_limit" {
  type        = number
  default     = 0
  description = "Days to keep automatic snapshots, 0 to 35. 0 takes no automatic snapshots."

  validation {
    condition     = var.snapshot_retention_limit >= 0 && var.snapshot_retention_limit <= 35 && floor(var.snapshot_retention_limit) == var.snapshot_retention_limit
    error_message = "snapshot_retention_limit must be a whole number of days from 0 to 35."
  }
}

variable "redis_tags" {
  type        = map(string)
  default     = {}
  description = "Tags on the security group, the replication group and its subnet and parameter groups, and the credential secret."
}

################################################################################
# Users
################################################################################

variable "aws_elasticache_user_name" {
  type        = string
  default     = "default"
  description = "User name of the switched-off default user. Every user group must hold a user named `default`, so any other value is accepted only with `aws_existing_default_user`."
}

variable "aws_elasticache_user_permission" {
  type        = string
  default     = "off -@all"
  description = "Access string of the default user. The default switches it off with no commands."

  validation {
    condition     = can(regex("\\S", var.aws_elasticache_user_permission))
    error_message = "aws_elasticache_user_permission must not be blank."
  }
}

variable "aws_existing_default_user" {
  type        = bool
  default     = false
  description = "The default user already exists: the module creates none and puts `redis_default_user_id` in the user group as it is."
}

variable "redis_user_access_string" {
  type        = string
  default     = "on ~* +@all"
  description = "Access string of the password user. The default enables the user with every key and every command."

  validation {
    condition     = can(regex("\\S", var.redis_user_access_string))
    error_message = "redis_user_access_string must not be blank."
  }
}

variable "redis_tenants" {
  type = map(object({
    access_string = string
    role_name     = string
  }))
  default     = {}
  description = "IAM-authenticated users, keyed by tenant name. Each key is the user's id and name; `access_string` is its access string and `role_name` the IAM role given a connect policy. The tenant associations are added to the user group concurrently, so the root does not pass this."

  validation {
    condition = alltrue([
      for tenant in keys(var.redis_tenants) :
      length(tenant) <= 40 && can(regex("^[a-zA-Z][a-zA-Z0-9-]*$", tenant)) && !strcontains(tenant, "--") && !endswith(tenant, "-")
    ])
    error_message = "Each redis_tenants key must be 1 to 40 letters, digits and single hyphens, start with a letter and not end with a hyphen."
  }

  validation {
    condition     = alltrue([for tenant in values(var.redis_tenants) : can(regex("\\S", tenant.access_string)) && length(tenant.role_name) > 0])
    error_message = "Each tenant needs a non-blank access_string and a role_name."
  }
}

variable "attach_policy_to_tenant_roles" {
  type        = bool
  default     = true
  description = "Create an IAM policy allowing `elasticache:Connect` for each tenant and attach it to the tenant's role."
}

################################################################################
# Logging
################################################################################

variable "cloudwatch_logs_enabled" {
  type        = bool
  default     = true
  description = "Deliver the slow log and the engine log to a CloudWatch log group the module creates. Takes precedence over Firehose delivery."
}

variable "cloudwatch_log_group_retention_in_days" {
  type        = number
  default     = 0
  description = "Days the log group keeps events. 0 keeps them forever."

  validation {
    condition     = contains([0, 1, 3, 5, 7, 14, 30, 60, 90, 120, 150, 180, 365, 400, 545, 731, 1096, 1827, 2192, 2557, 2922, 3288, 3653], var.cloudwatch_log_group_retention_in_days)
    error_message = "cloudwatch_log_group_retention_in_days must be 0 or a retention CloudWatch Logs accepts, such as 14, 30 or 365."
  }
}

variable "log_format" {
  type        = string
  default     = "text"
  description = "Format of the delivered log lines: `text` or `json`."

  validation {
    condition     = contains(["text", "json"], var.log_format)
    error_message = "log_format must be text or json."
  }
}

variable "firehose_logs_enabled" {
  type        = bool
  default     = false
  description = "Deliver the logs to a Kinesis Data Firehose stream that writes them to S3, when CloudWatch delivery is off. Needs `s3_logs_enabled` and `s3_log_bucket_name`."
}

variable "s3_logs_enabled" {
  type        = bool
  default     = false
  description = "Let the Firehose stream write to `s3_log_bucket_name`. Needs `firehose_logs_enabled`."
}

variable "s3_log_bucket_name" {
  type        = string
  default     = ""
  description = "Existing bucket the Firehose stream writes the logs to."
}

variable "s3_logs_prefix" {
  type        = string
  default     = ""
  description = "Key prefix of the log objects. Empty means `elasticachelogs/AWSLogs/<account id>/RedisLogs/<region>/`."
}

variable "log_delivery_configuration" {
  type        = list(map(any))
  default     = []
  description = "Log delivery entries passed to the replication group as they are (`destination`, `destination_type`, `log_format`, `log_type`). Non-empty replaces the module's own CloudWatch or Firehose entries; it does not stop the module creating the log group or the stream when those are switched on."
}
