################################################################################
# Provider variables
################################################################################

variable "location" {
  type        = string
  description = "Azure region to deploy to"
}

################################################################################
# Utility variables
################################################################################

variable "environment" {
  type        = string
  description = "Environment in which resources are deployed"
}

variable "project_name" {
  type        = string
  description = "Name of the project / client / product to be used in naming convention"
}

variable "resource_group_name" {
  type        = string
  description = "Name of the Azure resource group"
}

variable "tags" {
  type        = map(string)
  default     = {}
  description = "Tags to apply to all resources"
}

################################################################################
# Database engine
################################################################################

variable "engine" {
  type        = string
  description = "Database engine type: postgres or mysql"
  default     = "postgres"

  validation {
    condition     = contains(["postgres", "mysql"], var.engine)
    error_message = "Engine must be either 'postgres' or 'mysql'."
  }
}

variable "engine_version" {
  type        = string
  description = "Database engine version"
  default     = "16"
}

################################################################################
# Server configuration
################################################################################

variable "sku_name" {
  type        = string
  description = "SKU name for the flexible server (e.g. B_Standard_B1ms, GP_Standard_D2s_v3)"
  default     = "B_Standard_B1ms"
}

variable "storage_mb" {
  type        = number
  description = "Max storage allowed for the server in megabytes"
  default     = 32768
}

variable "high_availability" {
  type        = bool
  description = "Whether to enable zone-redundant high availability"
  default     = false
}

# Unpinned by default (null): Azure places the server in a zone with capacity. A hard-coded "1" made
# the keyless e2e fail with RegionalAllocationFailed when swedencentral zone 1 had no Burstable
# capacity (run 47315731817). Set it to pin a zone, e.g. "1" for the previous behaviour.
variable "availability_zone" {
  type        = string
  description = "Availability zone to place the server in (\"1\", \"2\" or \"3\"). null (default) lets Azure choose."
  default     = null

  validation {
    condition     = var.availability_zone == null || contains(["1", "2", "3"], coalesce(var.availability_zone, "x"))
    error_message = "availability_zone must be null, \"1\", \"2\" or \"3\"."
  }
}

variable "backup_retention_days" {
  type        = number
  description = "Backup retention period in days"
  default     = 7
}

variable "port" {
  type        = number
  description = "Database port (informational, used in outputs)"
  default     = 5432
}

variable "iam_auth" {
  type        = bool
  description = "Whether to enable Azure Active Directory (AAD) authentication on the Flexible Server"
  default     = false
}

################################################################################
# Networking
################################################################################

variable "subnet_id" {
  type        = string
  description = "Subnet ID for private access (delegated subnet)"
}

# BYOC B4.1: source CIDRs allowed to reach the Flexible Server via public-endpoint
# firewall rules. Empty (default) creates NO firewall rules — the server stays private
# (VNet-integrated, public access disabled) exactly as before. Non-empty adds one
# allow rule per CIDR on the server's public endpoint. NB: Azure firewall rules apply
# to the PUBLIC endpoint only and are mutually exclusive with delegated-subnet-only
# private access, so this knob is intended for public-access DB topologies.
variable "allowed_cidrs" {
  type        = list(string)
  description = "Source CIDRs allow-listed on the DB public endpoint (one firewall rule each). Empty = no rules, server stays private (unchanged)."
  default     = []
}

variable "storage_auto_grow" {
  type        = bool
  description = "Grow storage automatically when it fills (MySQL only; forced on when high_availability is set, which the service requires)"
  default     = true
}

variable "aad_identity_id" {
  type        = string
  description = "Resource id of the user-assigned identity the MySQL server uses for Entra auth. Empty leaves Entra auth off. (PostgreSQL takes an inline authentication block instead and ignores this.)"
  default     = ""
}
