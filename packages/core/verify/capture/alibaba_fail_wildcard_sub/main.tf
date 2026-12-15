# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# Source of testdata/corpus/alibaba_fail_wildcard_sub.json. Captured by scripts/ci/capture-plan-fixtures.sh.

terraform {
  required_providers {
    alicloud = {
      source  = "aliyun/alicloud"
      version = "1.285.0"
    }
  }
}

# Dummy keys: a RAM create-plan makes no API call.
provider "alicloud" {
  access_key = "dummy-access-key-for-plan"
  secret_key = "dummy-secret-key-for-plan"
  region     = "eu-central-1"
}

resource "alicloud_ram_role" "external_secrets" {
  role_name = "alethia-demo-extsecrets"
  assume_role_policy_document = jsonencode({
    Version = "1"
    Statement = [{
      Action = "sts:AssumeRole"
      Condition = {
        StringEquals = { "oidc:aud" = "sts.aliyuncs.com" }
        StringLike   = { "oidc:sub" = "system:serviceaccount:*" }
      }
      Effect    = "Allow"
      Principal = { Federated = ["acs:ram::1234567890123456:oidc-provider/ack-rrsa-cluster-demo"] }
    }]
  })
}
