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

# Two ways in, and no access-key variable for either:
#
#   keyless   A managed runner (apps/runner/internal/agent/alibaba_credentials.go) writes a
#             short-lived OIDC token to a file it keeps fresh, and the cloud provider passes that
#             file's path and the two ARNs here (packages/core/cloud/alibaba_provider.go). The
#             provider runs an anonymous AssumeRoleWithOIDC from the FILE and re-reads it before its
#             session expires, so an apply, refresh or destroy of any length stays authenticated —
#             the Alibaba twin of the AWS web_identity_token_file profile.
#   ambient   Nothing set: the provider reads its usual environment (ALICLOUD_ACCESS_KEY / _SECRET_KEY
#             / _SECURITY_TOKEN) — a self-operated runner's own credentials.
#
# The block MUST be conditional. The provider reads ALIBABA_CLOUD_OIDC_* only as defaults of this
# block, so without it the keyless env authenticated nothing ("no valid credential sources"); and an
# unconditional block with no token file is a hard configuration error for every ambient runner.
provider "alicloud" {
  region = var.region

  dynamic "assume_role_with_oidc" {
    for_each = var.alibaba_oidc_token_file == "" ? [] : [var.alibaba_oidc_token_file]
    content {
      oidc_token_file   = assume_role_with_oidc.value
      role_arn          = var.alibaba_oidc_role_arn
      oidc_provider_arn = var.alibaba_oidc_provider_arn
      role_session_name = "alethia-runner"
    }
  }
}
