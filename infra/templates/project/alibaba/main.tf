# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only

terraform {
  required_version = "~> 1.13.0"
  backend "http" {}

  required_providers {
    alicloud = {
      source = "aliyun/alicloud"
      # Major 2 (#9048): 1.x builds still ship but carry dependencies only 2.x has updated. The
      # version 2 upgrade guide's changes that touch these templates: `connections` on
      # alicloud_cs_managed_kubernetes is a list now (modules/cluster/outputs.tf).
      version = ">= 2.0, < 3.0"
    }
    random = {
      source  = "hashicorp/random"
      version = "~> 3.0"
    }
  }
}

# The provider reads credentials from the environment (ALICLOUD_ACCESS_KEY,
# ALICLOUD_SECRET_KEY, ALICLOUD_SECURITY_TOKEN) that the runner exports from the
# keyless OIDC identity (AssumeRoleWithOIDC). No access-key variables are declared.
provider "alicloud" {
  region = var.region
}
