# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# Source of testdata/corpus/alibaba_pass.json. Captured by scripts/ci/capture-plan-fixtures.sh.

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
  role_name            = "alethia-demo-extsecrets"
  description          = "external-secrets operator RRSA role (keyless)."
  max_session_duration = 3600
  assume_role_policy_document = jsonencode({
    Version = "1"
    Statement = [{
      Action = "sts:AssumeRole"
      Condition = {
        StringEquals = {
          "oidc:aud" = "sts.aliyuncs.com"
          "oidc:iss" = "https://oidc-eu-central-1.oss-eu-central-1.aliyuncs.com/cluster-demo"
          "oidc:sub" = "system:serviceaccount:external-secrets-operator:external-secrets-operator-sa"
        }
      }
      Effect    = "Allow"
      Principal = { Federated = ["acs:ram::1234567890123456:oidc-provider/ack-rrsa-cluster-demo"] }
    }]
  })
}

resource "alicloud_ram_policy" "external_secrets_read" {
  policy_name = "alethia-demo-extsecrets-read"
  description = "Read-only access to the alethia-demo-* KMS secrets."
  policy_document = jsonencode({
    Version = "1"
    Statement = [{
      Action   = ["kms:GetSecretValue", "kms:DescribeSecret"]
      Effect   = "Allow"
      Resource = ["acs:kms:eu-central-1:1234567890123456:secret/alethia-demo-*"]
    }]
  })
}

resource "alicloud_ram_role_policy_attachment" "external_secrets_read" {
  policy_name = alicloud_ram_policy.external_secrets_read.policy_name
  policy_type = "Custom"
  role_name   = alicloud_ram_role.external_secrets.id
}
