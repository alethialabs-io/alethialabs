# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# Source of testdata/corpus/alibaba_fail_group_ramfull_attach.json. Captured by scripts/ci/capture-plan-fixtures.sh.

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

resource "alicloud_ram_group" "platform" {
  name = "alethia-platform"
}

resource "alicloud_ram_group_policy_attachment" "ram_full" {
  group_name  = alicloud_ram_group.platform.name
  policy_name = "AliyunRAMFullAccess"
  policy_type = "System"
}
