# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# Source of testdata/corpus/alibaba_fail_wildcard_policy.json. Captured by scripts/ci/capture-plan-fixtures.sh.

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

resource "alicloud_ram_policy" "godmode" {
  policy_name = "alethia-demo-godmode"
  policy_document = jsonencode({
    Version = "1"
    Statement = [{
      Action   = ["*"]
      Effect   = "Allow"
      Resource = ["*"]
    }]
  })
}
