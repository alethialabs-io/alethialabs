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

variable "labels" {
  type        = map(string)
  default     = {}
  description = "Tags to apply to all resources"
}

################################################################################
# Networking variables
################################################################################

variable "vnet_cidr" {
  type        = string
  description = "CIDR block for the virtual network"
  default     = "10.0.0.0/16"
}

variable "single_nat_gateway" {
  type        = bool
  description = "Whether to use a single NAT gateway for all private subnets"
  default     = true
}

# #1987. ADDITIVE, never restrictive: admitted alongside the module's own rules, so the empty
# default is behaviour-preserving. Consumed by azurerm_network_security_group.private.
variable "allowed_cidr_blocks" {
  type        = list(string)
  default     = []
  description = "Extra source CIDRs permitted inbound to the private subnet, on top of the module's own rules. Empty (the default) adds nothing."
}

# #1450. Which Flexible Server service the dedicated database subnet is delegated to. Azure refuses a
# server whose subnet carries the other engine's delegation, so this must match azure_db_engine.
variable "database_engine" {
  type        = string
  default     = "postgres"
  description = "Engine of the Flexible Server that uses the database subnet (postgres or mysql); selects the subnet's service delegation."

  validation {
    condition     = contains(["postgres", "mysql"], var.database_engine)
    error_message = "database_engine must be \"postgres\" or \"mysql\"."
  }
}
