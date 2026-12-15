# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# Source of testdata/corpus/alibaba_fail_user_admin_attach.json. Captured by scripts/ci/capture-plan-fixtures.sh.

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

resource "alicloud_ram_user" "ops" {
  name = "alethia-ops"
}

resource "alicloud_ram_user_policy_attachment" "admin" {
  policy_name = "AdministratorAccess"
  policy_type = "System"
  user_name   = alicloud_ram_user.ops.name
}
