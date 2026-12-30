# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# Providers and inputs of the unsupported event forwarder module (events.tf, README.md).

terraform {
  required_providers {
    azurerm = {
      source  = "hashicorp/azurerm"
      version = ">= 4.65, < 6.0"
    }
  }
}

provider "azurerm" {
  features {}
  subscription_id = var.subscription_id
}

variable "subscription_id" {
  type        = string
  description = "The Azure subscription the connector was set up in."
}

variable "location" {
  type        = string
  description = "Azure region for the forwarder's resource group."
  default     = "eastus"
}
