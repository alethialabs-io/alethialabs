# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only

variable "region" {
  type        = string
  description = "AWS region the tables are created in, for example `us-east-1`. Used only for the three-character region code in regional table names. It must be a region the module's code table knows, unless region_code is given."

  validation {
    condition     = var.region_code != null || contains(keys(local.region_codes), var.region)
    error_message = "region has no code in the module's region table. Pass region_code, the three-character code used in regional table names."
  }
}

variable "region_code" {
  type        = string
  default     = null
  description = "Three-character region code used in regional table names, for example `ue1`. When null, the module looks the code up from region in its own table. The root passes its own code so that the table is kept in one place."

  validation {
    condition     = var.region_code == null || can(regex("^[a-z0-9]{3}$", var.region_code))
    error_message = "region_code must be three lower-case letters or digits, for example `ue1`."
  }
}

variable "environment" {
  type        = string
  description = "Environment name, for example `production`. Part of every table name."

  validation {
    condition     = trimspace(var.environment) != ""
    error_message = "environment must not be empty."
  }
}

variable "assume_role_arn" {
  type        = string
  default     = ""
  description = "Not used. Accepted so that existing callers keep planning; the tables are created with the caller's provider configuration."
}

variable "table_configuration" {
  type = list(object({
    table_name_suffix = string
    table_type        = optional(string, "regional")
    hash_key          = string
    hash_key_type     = string
    range_key         = string
    range_key_type    = string
    enable_autoscaler = optional(bool, false)
    dynamodb_attributes = optional(list(object({
      name = string
      type = string
    })), [])
    global_secondary_index_map = optional(list(object({
      hash_key           = string
      name               = string
      projection_type    = string
      range_key          = string
      non_key_attributes = optional(list(string), [])
      read_capacity      = optional(number, 0)
      write_capacity     = optional(number, 0)
    })), [])
    local_secondary_index_map = optional(list(object({
      name               = string
      projection_type    = string
      range_key          = string
      non_key_attributes = optional(list(string), [])
    })), [])
    replicas                      = optional(list(string), [])
    tags_enabled                  = optional(bool, true)
    billing_mode                  = optional(string, "PAY_PER_REQUEST")
    enable_point_in_time_recovery = optional(bool, false)
    ttl_enabled                   = optional(bool, false)
    ttl_attribute                 = optional(string, "")
    deletion_protection_enabled   = optional(bool, false)
    custom_kms_key_create         = optional(bool, false)
    custom_kms_key_use            = optional(bool, false)
    trusted_principal_arns        = optional(list(string))
  }))
  nullable    = false
  description = <<-EOT
    One entry per table. A regional table is named `ddb-<region code>-<environment>-<table_name_suffix>`;
    a global table is named `ddb-global-<environment>-<table_name_suffix>`. table_name_suffix is also the
    table's key in state, so changing it, or changing table_type, replaces the table.

    Fields:
    - table_name_suffix: last part of the table name. Must be unique and not empty.
    - table_type (default `regional`): `regional`, or `global` for a table with replicas. A global table
      has a stream of new and old images, which replication needs, and at least one replica.
    - hash_key, hash_key_type: partition key name and type (`S`, `N` or `B`).
    - range_key, range_key_type: sort key name and type. An empty range_key means no sort key.
    - enable_autoscaler (default false): scale PROVISIONED capacity between 5 and 20 at a 50 percent target.
    - dynamodb_attributes: further attributes, for the indexes.
    - global_secondary_index_map, local_secondary_index_map: secondary indexes.
    - replicas: regions holding a replica. Only for a global table. Replicas use the AWS-managed key in
      their region, have no point-in-time recovery and do not copy tags.
    - tags_enabled (default true): tag the table.
    - billing_mode (default `PAY_PER_REQUEST`): or `PROVISIONED`, which starts at 5 read and 5 write units.
    - enable_point_in_time_recovery (default false).
    - ttl_enabled, ttl_attribute: time to live; takes effect only when ttl_attribute is not empty.
    - deletion_protection_enabled (default false): refuse DeleteTable on the table. It is not set on replicas.
    - custom_kms_key_create (default false): create a customer-managed key with the alias `alias/<table name>`.
    - custom_kms_key_use (default false): encrypt the table with that key. Needs custom_kms_key_create.
      Without it the table uses the AWS-managed DynamoDB key.
    - trusted_principal_arns: principals, usually in other accounts, given item read and write access by
      a table resource policy and use of the customer-managed key through DynamoDB. Null or empty means none.
  EOT

  validation {
    condition     = alltrue([for t in var.table_configuration : can(regex("^[A-Za-z0-9_.-]+$", t.table_name_suffix))])
    error_message = "table_name_suffix must not be empty and may hold only letters, digits, '_', '.' and '-'."
  }

  validation {
    condition     = length(distinct([for t in var.table_configuration : t.table_name_suffix])) == length(var.table_configuration)
    error_message = "Each table_name_suffix must be unique: two tables with one suffix would have the same name."
  }

  validation {
    condition     = alltrue([for t in var.table_configuration : contains(["regional", "global"], t.table_type)])
    error_message = "table_type must be 'regional' or 'global'."
  }

  validation {
    condition = alltrue(flatten([
      for t in var.table_configuration : concat(
        [contains(["S", "N", "B"], t.hash_key_type), contains(["S", "N", "B"], t.range_key_type)],
        [for a in t.dynamodb_attributes : contains(["S", "N", "B"], a.type)],
      )
    ]))
    error_message = "hash_key_type, range_key_type and every dynamodb_attributes type must be S, N or B."
  }

  validation {
    condition     = alltrue([for t in var.table_configuration : trimspace(t.hash_key) != ""])
    error_message = "hash_key must not be empty: every table needs a partition key."
  }

  validation {
    condition     = alltrue([for t in var.table_configuration : contains(["PAY_PER_REQUEST", "PROVISIONED"], t.billing_mode)])
    error_message = "billing_mode must be PAY_PER_REQUEST or PROVISIONED."
  }

  # A replica turns on the table's stream, and only a global table is given a stream view type, so a
  # regional table with replicas would be refused by the provider.
  validation {
    condition     = alltrue([for t in var.table_configuration : t.table_type == "global" || length(t.replicas) == 0])
    error_message = "replicas need table_type = \"global\". Set table_type to \"global\" on every table that lists replicas."
  }

  validation {
    condition     = alltrue([for t in var.table_configuration : t.table_type != "global" || length(t.replicas) > 0])
    error_message = "A table with table_type = \"global\" needs at least one region in replicas."
  }

  validation {
    condition     = alltrue([for t in var.table_configuration : !t.custom_kms_key_use || t.custom_kms_key_create])
    error_message = "custom_kms_key_use needs custom_kms_key_create: the key the table is encrypted with is the one this module creates."
  }

  validation {
    condition = alltrue([
      for t in var.table_configuration :
      length(t.table_type == "global" ? "ddb-global-${var.environment}-${t.table_name_suffix}" : "ddb-xxx-${var.environment}-${t.table_name_suffix}") <= 255
    ])
    error_message = "A table name must be at most 255 characters. Shorten table_name_suffix."
  }
}
