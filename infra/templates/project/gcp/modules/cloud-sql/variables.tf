################################################################################
# Provider variables
################################################################################

variable "project_id" {
  type        = string
  description = "GCP project ID"
}

variable "region" {
  type        = string
  description = "GCP region to deploy to"
}

################################################################################
# Naming variables
################################################################################

variable "environment" {
  type        = string
  description = "Environment in which resources are deployed (e.g. staging, production)"
}

variable "project_name" {
  type        = string
  description = "Application name used as a prefix for resource names"
}

################################################################################
# Networking
################################################################################

variable "network_self_link" {
  type        = string
  description = "Self-link of the VPC network for private IP connectivity"
}

################################################################################
# Engine configuration
################################################################################

variable "engine" {
  type        = string
  description = "Database engine: POSTGRES or MYSQL"
  default     = "POSTGRES"

  validation {
    condition     = contains(["POSTGRES", "MYSQL"], var.engine)
    error_message = "engine must be POSTGRES or MYSQL"
  }
}

variable "engine_version" {
  type        = string
  description = <<-EOT
    Bare database engine version, WITHOUT the engine prefix — "16" for PostgreSQL 16, "8.0" or "8_0"
    for MySQL 8.0. The module composes the Cloud SQL `database_version` enum token from it and
    normalizes the separator to the enum's underscore grain, so either form is accepted (#1381).
  EOT
  default     = "15"

  # Catches the two shapes that produce an invalid database_version: a version that already carries
  # its engine prefix ("POSTGRES_16" → "POSTGRES_POSTGRES_16", the outage this module's comment
  # records) and anything that isn't a dotted/underscored numeric version. Failing at plan time beats
  # the API's opaque "Invalid value at 'body.database_version'".
  validation {
    condition     = can(regex("^[0-9]+([._][0-9]+)*$", var.engine_version))
    error_message = "engine_version must be the BARE version (16, 8.0, 8_0) — never prefixed with the engine name."
  }
}

variable "tier" {
  type        = string
  description = "Cloud SQL machine tier (e.g. db-f1-micro, db-custom-2-8192)"
  default     = "db-f1-micro"
}

variable "disk_size" {
  type        = number
  description = "Disk size in GB"
  default     = 20
}

variable "high_availability" {
  type        = bool
  description = "Enable regional high availability (automatic failover)"
  default     = false
}

################################################################################
# Backup configuration
################################################################################

variable "backup_enabled" {
  type        = bool
  description = "Enable automated backups"
  default     = true
}

variable "backup_retention_days" {
  type        = number
  description = "Number of backups to retain"
  default     = 7
}

variable "deletion_protection" {
  type        = bool
  description = "Whether OpenTofu refuses to delete the instance. Null (the default) turns it on when environment is production and off otherwise. To tear down a protected instance, set it false and apply first."
  default     = null
}

variable "final_backup_retention_days" {
  type        = number
  description = "Days Cloud SQL keeps the final backup it takes when the instance is deleted, from 1 to 365; 0 takes no final backup."
  default     = 30

  validation {
    condition     = var.final_backup_retention_days >= 0 && var.final_backup_retention_days <= 365 && floor(var.final_backup_retention_days) == var.final_backup_retention_days
    error_message = "final_backup_retention_days must be a whole number of days from 0 to 365."
  }
}

################################################################################
# Authentication
################################################################################

variable "iam_auth" {
  type        = bool
  description = "Enable Cloud IAM authentication for the database"
  default     = false
}

variable "database_flags" {
  type = list(object({
    name  = string
    value = string
  }))
  description = "Extra Cloud SQL database flags. Appended after the IAM-auth flag, which always wins a name collision."
  default     = []
}

variable "query_insights_enabled" {
  type        = bool
  description = "Query Insights. null (the default) renders no insights_config block, which is what every instance built before #5532 has, and leaves the instance's current setting alone; true turns it on; false renders the block with query_insights_enabled = false, which turns it off."
  default     = null
  nullable    = true
}

variable "query_insights_record_application_tags" {
  type        = bool
  description = "Record application tags with Query Insights. Refused at the root (cloud-sql.tf) unless query_insights_enabled is true."
  default     = false
}

variable "query_insights_record_client_address" {
  type        = bool
  description = "Record client addresses with Query Insights. Refused at the root (cloud-sql.tf) unless query_insights_enabled is true."
  default     = false
}

variable "app_iam_sa_email" {
  type        = string
  description = "Email of the app-workload Google service account granted keyless Cloud SQL IAM access (#722). When set, a CLOUD_IAM_SERVICE_ACCOUNT database user is created for it so the workload authenticates with a short-lived IAM token instead of a password. null → no keyless app user."
  default     = null
}

variable "port" {
  type        = number
  description = "Database port (defaults to 5432 for PostgreSQL, 3306 for MySQL)"
  default     = null
}

variable "authorized_networks" {
  type = list(object({
    name  = string
    value = string
  }))
  description = "List of authorized networks that can connect to Cloud SQL (each entry has a name and a CIDR value)"
  default     = []
}

################################################################################
# Labels
################################################################################

variable "labels" {
  type        = map(string)
  description = "Labels to apply to all resources"
  default     = {}
}

variable "edition" {
  type        = string
  default     = "ENTERPRISE"
  description = "Cloud SQL edition. Must be ENTERPRISE for the standard/shared-core tier family (db-f1-micro, db-g1-small, db-custom-*); ENTERPRISE_PLUS only accepts db-perf-optimized-N-* tiers."

  validation {
    condition     = contains(["ENTERPRISE", "ENTERPRISE_PLUS"], var.edition)
    error_message = "edition must be ENTERPRISE or ENTERPRISE_PLUS."
  }
}

# The BUILT_IN admin login. Null keeps the derived `<project_name>-user`, which is what every
# instance built before #4320 has, and what the bootstrap Job (#722) reads out of the credentials
# secret. Changing it on an existing instance REPLACES the user — see google_sql_user.default.
variable "default_username" {
  type        = string
  default     = null
  description = "Name of the BUILT_IN admin database user. Null derives it as \"<project_name>-user\" — the historical name, and the one the credentials secret and the keyless bootstrap Job carry."
}
