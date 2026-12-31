# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# Providers and inputs of the unsupported event forwarder module (events.tf, README.md).

terraform {
  required_providers {
    alicloud = {
      source  = "aliyun/alicloud"
      version = ">= 1.252, < 3.0"
    }
    archive = {
      source  = "hashicorp/archive"
      version = ">= 2.0, < 3.0"
    }
  }
}

provider "alicloud" {
  region = var.region
}

variable "region" {
  type        = string
  default     = "eu-central-1"
  description = "The Alibaba Cloud region to create the forwarder in."
}
