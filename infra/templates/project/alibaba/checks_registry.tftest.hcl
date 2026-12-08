# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# Proof that a Container Registry repository is created at all, and that the canvas's "Immutable
# tags" switch reaches `alicloud_cr_ee_repo.tag_immutability` in BOTH positions.
#
# Until #1837 `modules/cr` created an `alicloud_cr_ee_instance` — `payment_type = "Subscription"`, a
# real monthly commitment — plus a namespace, and stopped. A namespace is not somewhere you can push
# an image, and `auto_create = false` means nothing appeared on first push either. So a native
# Alibaba registry bought a subscription and delivered nothing, and the switch could not be carried
# because `tag_immutability` is an argument on the repository and there was no repository.
#
# The OFF run is the one that earns this file. The offer-parity guard asks only whether some resource
# argument reads the name; a module that hardcoded `tag_immutability = true` would satisfy it, and
# would satisfy any test that asserted only the enabled case.
#
# At the ROOT on purpose: `modules/**/*.tftest.hcl` is silently never executed.
#
# Providers are mocked and the cluster is off, so this needs no credentials and runs on any PR.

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
}

mock_provider "random" {}

variables {
  project_name = "alethia-nl"
  region       = "eu-central-1"
  environment  = "production"

  # The registry is the subject; the cluster is not needed to decide any of it.
  provision_ack = false
  provision_cr  = true
}

# ON. `tag_immutability` must plan true on the repository resource.
run "immutable_tags_on_reaches_the_repository" {
  command = plan

  variables {
    cr_repos = {
      apps = { summary = "Container images for apps", immutable_tags = true }
    }
  }

  # The repository has to EXIST before its arguments can mean anything — this is #1837 itself, and
  # it is asserted rather than assumed because for the whole life of this module the answer was no.
  assert {
    condition     = length(module.cr[0].repository_paths) == 1
    error_message = "provision_cr with one repository must create one alicloud_cr_ee_repo; got ${jsonencode(module.cr[0].repository_paths)}."
  }

  assert {
    condition     = module.cr[0].repository_immutable_tags["apps"] == true
    error_message = "immutable_tags = true was not planned onto alicloud_cr_ee_repo.tag_immutability; got ${jsonencode(module.cr[0].repository_immutable_tags)}."
  }
}

# OFF — the half that distinguishes a wired switch from a hardcoded one.
run "immutable_tags_off_reaches_the_repository" {
  command = plan

  variables {
    cr_repos = {
      apps = { summary = "Container images for apps", immutable_tags = false }
    }
  }

  assert {
    condition     = module.cr[0].repository_immutable_tags["apps"] == false
    error_message = "immutable_tags = false was ignored — the switch's OFF position must plan differently from its ON position. Got ${jsonencode(module.cr[0].repository_immutable_tags)}."
  }
}

# An omitted switch takes the SAFE setting. A snapshot written before #1811 carries no value, and
# defaulting it off would turn tag immutability off on a repository nobody asked to change.
run "an_omitted_switch_defaults_to_immutable" {
  command = plan

  variables {
    cr_repos = {
      apps = {}
    }
  }

  assert {
    condition     = module.cr[0].repository_immutable_tags["apps"] == true
    error_message = "A repository configured with no immutable_tags value must default to immutable. Got ${jsonencode(module.cr[0].repository_immutable_tags)}."
  }
}

# The shape that used to be the ONLY shape: provisioning switched on with nothing to create. Here it
# is not merely useless — it buys a paid CR Enterprise Edition subscription for an empty namespace.
run "provisioning_with_no_repositories_is_refused" {
  command = plan

  variables {
    cr_repos = {}
  }

  expect_failures = [check.cr_repos_present_when_provisioned]
}

# The map key becomes the repository name, and Alibaba constrains it. The emitter does not normalise
# it (it is also the lookup key of the paths output), so a bad name has to be refused at plan rather
# than discovered mid-apply against a subscription that has already been bought.
run "an_illegal_repository_name_is_refused" {
  command = plan

  variables {
    cr_repos = {
      "Apps Prod" = {}
    }
  }

  expect_failures = [check.cr_repo_names_valid]
}

# ── Vulnerability scanning (#1845, refused by #2283). ON is REFUSED; OFF and omitted plan nothing. ──
#
# The switch is a SIBLING resource, not a repository argument: OFF and omitted plan NO
# `alicloud_cr_scan_rule` — the template's pre-#1845 status quo, so an old snapshot changes nothing.
# The instance's own `image_scanner`/`vpc_quota` arguments stay untouched (#1933 — a change there
# applies "cleanly" and does nothing, or replaces a Subscription-billed registry).
#
# ON used to plan a REPO-scoped AUTO rule and assert its shape here — wiring without behaviour, since
# nobody has observed an AUTO rule scan on a Basic instance with no VPC endpoint
# (docs/research/alibaba-cr-scan-rule-vpc.md). Maintainer ruling 2026-09-23 (#2283): with the Alibaba
# account disabled and unfunded, refuse at plan instead of shipping a switch that may scan nothing.
#
# The refusal lives in modules/cr (`terraform_data.vulnerability_scanning_unproven`), and
# `expect_failures` cannot address a resource inside a module from a root run — OpenTofu rejects
# `module.cr[0].terraform_data…` as a reference. So these runs plan the MODULE directly (the
# `module {}` block, as aws/checks_acm.tftest.hcl does), which makes the guard a root-level address.
# They stay in this ROOT file on purpose: `modules/**/*.tftest.hcl` is silently never executed.

run "vulnerability_scanning_on_is_refused_at_plan" {
  command = plan

  module {
    source = "./modules/cr"
  }

  variables {
    instance_name  = "cr-demo-dev"
    namespace_name = "demo"
    repos = {
      apps = { summary = "Container images for apps", vulnerability_scanning = true }
    }
  }

  expect_failures = [terraform_data.vulnerability_scanning_unproven]
}

# The refusal is keyed on ANY repository asking — one ON among several OFF must still be refused,
# or adding a second registry component would be a way around it.
run "one_scanning_repository_among_several_is_still_refused" {
  command = plan

  module {
    source = "./modules/cr"
  }

  variables {
    instance_name  = "cr-demo-dev"
    namespace_name = "demo"
    repos = {
      apps = { summary = "Container images for apps" }
      jobs = { summary = "Batch images", vulnerability_scanning = true }
    }
  }

  expect_failures = [terraform_data.vulnerability_scanning_unproven]
}

# …and the guard is not merely always-on: with every switch OFF the module plans no guard and no
# rule, so the refusal cannot be what stops an ordinary registry from planning.
run "scanning_off_plans_neither_guard_nor_rule" {
  command = plan

  module {
    source = "./modules/cr"
  }

  variables {
    instance_name  = "cr-demo-dev"
    namespace_name = "demo"
    repos = {
      apps = { summary = "Container images for apps", vulnerability_scanning = false }
      jobs = { summary = "Batch images" }
    }
  }

  assert {
    condition     = length(terraform_data.vulnerability_scanning_unproven) == 0
    error_message = "With every vulnerability_scanning switch off the refusal guard must not be planned."
  }

  assert {
    condition     = length(alicloud_cr_scan_rule.this) == 0
    error_message = "With every vulnerability_scanning switch off no alicloud_cr_scan_rule may be planned."
  }
}

# OFF — the half that distinguishes a wired switch from a hardcoded one: the rule must be ABSENT.
run "vulnerability_scanning_off_plans_no_rule" {
  command = plan

  variables {
    cr_repos = {
      apps = { summary = "Container images for apps", vulnerability_scanning = false }
    }
  }

  assert {
    condition     = length(module.cr[0].repository_scan_rules) == 0
    error_message = "vulnerability_scanning = false must plan NO alicloud_cr_scan_rule at all; got ${jsonencode(module.cr[0].repository_scan_rules)}."
  }
}

# An omitted switch keeps the template's own default — no rule. The OPPOSITE default from
# immutable_tags, deliberately: "absent" means "leave the template default alone", and before
# #1845 this template created no rule, so an emitter that omits the key changes nothing for a
# project that already exists.
run "an_omitted_scanning_switch_plans_no_rule" {
  command = plan

  variables {
    cr_repos = {
      apps = {}
    }
  }

  assert {
    condition     = length(module.cr[0].repository_scan_rules) == 0
    error_message = "A repository configured with no vulnerability_scanning value must plan no scan rule — the template's pre-#1845 default. Got ${jsonencode(module.cr[0].repository_scan_rules)}."
  }
}
