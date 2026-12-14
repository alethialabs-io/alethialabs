# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# Source of testdata/corpus/alibaba_not_evaluable_system_attach.json. Captured by scripts/ci/capture-plan-fixtures.sh.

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

resource "alicloud_ram_user" "reader" {
  name = "alethia-reader"
}

resource "alicloud_ram_user_policy_attachment" "oss_ro" {
  policy_name = "AliyunOSSReadOnlyAccess"
  policy_type = "System"
  user_name   = alicloud_ram_user.reader.name
}
