# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# The provider's two ways in (main.tf, provider "alicloud"): KEYLESS, where the runner passes the
# OIDC token file it keeps fresh and the provider runs AssumeRoleWithOIDC from it, and AMBIENT, where
# nothing is passed and the provider reads its usual environment. Both must plan; a half-configured
# keyless identity must be refused at the variable, before the provider can fall back to the block's
# environment defaults and assume nothing.
#
# The tfvars side — which runner state produces which of these — is
# packages/core/cloud/alibaba_provider_test.go (TestAlibabaKeylessTfvars*).
#
# The mock is copied from checks_naming.tftest.hcl, whose header explains each part. Providers are
# mocked, so this needs no credentials and runs on any PR.

mock_provider "alicloud" {
  # ACK's create API resolves a ROS component by EXACT version string, so ack-version.tf resolves the
  # declared MINOR against what the region offers. Same trap the alicloud_zones mock above documents:
  # the mock's default for a computed LIST is an EMPTY list, so without this every plan fails the
  # terraform_data.ack_version_resolvable precondition — which is the guard doing its job, not a bug.
  # The patch numbers are the ones eu-central-1 actually offered on 2026-08-25.
  # `support_policy` is a field of each `metadata` element in the 2.5.0 schema (#9048), so a mock must
  # carry it. The template never reads it, so it stays empty.
  mock_data "alicloud_cs_kubernetes_version" {
    defaults = {
      metadata = [
        { version = "1.36.2-aliyun.1", runtime = [], support_policy = "" },
        { version = "1.35.7-aliyun.1", runtime = [], support_policy = "" },
        { version = "1.34.10-aliyun.1", runtime = [], support_policy = "" },
      ]
    }
  }

  # PLAN-OUT SAFETY (#621) keeps the zone COUNT static, but the zone IDS still come from this data
  # source, and modules/network calls element(local.zones, count.index) on them. The mock's default
  # for a computed LIST is an empty list, and element() on an empty list is a hard error — so the
  # zones have to be populated for any plan to complete. Two are enough for the vswitch wrap.
  mock_data "alicloud_zones" {
    defaults = {
      zones = [
        {
          id                          = "eu-central-1a"
          local_name                  = "eu-central-1a"
          available_disk_categories   = ["cloud_essd"]
          available_instance_types    = ["ecs.g6.large"]
          available_resource_creation = ["VSwitch"]
          multi_zone_ids              = []
          slb_slave_zone_ids          = []
        },
        {
          id                          = "eu-central-1b"
          local_name                  = "eu-central-1b"
          available_disk_categories   = ["cloud_essd"]
          available_instance_types    = ["ecs.g6.large"]
          available_resource_creation = ["VSwitch"]
          multi_zone_ids              = []
          slb_slave_zone_ids          = []
        },
      ]
    }
  }

  # The ACK resource validates the FORMAT of the vswitch ids it is handed ("should start with
  # 'vsw-'") before any API call, and the mock's generated string does not. Needed only by the
  # cluster-ful runs below.
  mock_resource "alicloud_vswitch" {
    defaults = {
      id = "vsw-0123456789abcdefghijklmn"
    }
  }

  # The mock leaves computed NESTED BLOCKS as empty lists, and modules/cluster/outputs.tf reads
  # rrsa_metadata[0] for both RRSA values — so without this the cluster reports NO OIDC provider and
  # checks_secrets.tf's ack_rrsa_provider_present fires. That check is the subject of the suite, not
  # collateral: it must fail for a real missing provider, never for a mocking gap.
  mock_resource "alicloud_cs_managed_kubernetes" {
    defaults = {
      rrsa_metadata = [{
        enabled                = true
        rrsa_oidc_issuer_url   = "https://oidc-ack-eu-central-1.oss-eu-central-1.aliyuncs.com/cluster/mock"
        ram_oidc_provider_arn  = "acs:ram::100000000000000:oidc-provider/ack-rrsa-mock"
        ram_oidc_provider_name = "ack-rrsa-mock"
      }]
    }
  }
}
mock_provider "random" {}

variables {
  region       = "eu-central-1"
  environment  = "production"
  project_name = "alethia-nl"

  # Provider authentication is decided before any resource exists; no store is needed to reach it.
  create_ots = false
}

################################################################################
# Both ways in plan
################################################################################

# Ambient: a self-operated runner passes nothing, and the block must not appear — an unconditional
# block with no token file is a configuration error for every such runner.
run "ambient_credentials_plan_without_the_block" {
  command = plan
}

# Keyless: what a managed runner passes after ActivateAlibabaOIDC.
run "keyless_identity_plans" {
  command = plan

  variables {
    alibaba_oidc_token_file   = "/tmp/alethia-alibaba-0001/oidc-token"
    alibaba_oidc_role_arn     = "acs:ram::5123456789012345:role/alethia-deployer"
    alibaba_oidc_provider_arn = "acs:ram::5123456789012345:oidc-provider/alethia"
  }
}

################################################################################
# A half-configured keyless identity is refused
################################################################################

run "a_token_file_without_its_arns_is_refused" {
  command = plan

  variables {
    alibaba_oidc_token_file = "/tmp/alethia-alibaba-0001/oidc-token"
  }

  expect_failures = [var.alibaba_oidc_token_file]
}

run "a_token_file_without_the_provider_arn_is_refused" {
  command = plan

  variables {
    alibaba_oidc_token_file = "/tmp/alethia-alibaba-0001/oidc-token"
    alibaba_oidc_role_arn   = "acs:ram::5123456789012345:role/alethia-deployer"
  }

  expect_failures = [var.alibaba_oidc_token_file]
}

# The sandbox mounts the token's directory at its own absolute path; a relative path would resolve
# against the stage's working directory, where no token is.
run "a_relative_token_path_is_refused" {
  command = plan

  variables {
    alibaba_oidc_token_file   = "oidc-token"
    alibaba_oidc_role_arn     = "acs:ram::5123456789012345:role/alethia-deployer"
    alibaba_oidc_provider_arn = "acs:ram::5123456789012345:oidc-provider/alethia"
  }

  expect_failures = [var.alibaba_oidc_token_file]
}

run "a_role_that_is_not_a_ram_arn_is_refused" {
  command = plan

  variables {
    alibaba_oidc_token_file   = "/tmp/alethia-alibaba-0001/oidc-token"
    alibaba_oidc_role_arn     = "arn:aws:iam::123456789012:role/x"
    alibaba_oidc_provider_arn = "acs:ram::5123456789012345:oidc-provider/alethia"
  }

  expect_failures = [var.alibaba_oidc_role_arn]
}
