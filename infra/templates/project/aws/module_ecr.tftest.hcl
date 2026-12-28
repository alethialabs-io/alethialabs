# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# The observable contract of modules/ecr that the existing suites do not cover.
#
# checks_registry.tftest.hcl pins the per-repository image settings and
# checks_account_and_ecr.tftest.hcl the lifecycle policy document. This file pins the repository
# NAMES, the two root outputs the build job and the manifest renderer read, and when the root
# builds no repository at all.
#
# The repository is created inside an upstream module, and a test can read a module's outputs but
# not its resources. A repository's name is asserted (an upstream output); its encryption type,
# access policy and tags are inputs to that module and are not reachable here.

mock_provider "aws" {
  # module.ecr feeds a generated string into aws_ecr_repository_policy.this.policy, which the
  # provider parses as JSON before any API call.
  mock_data "aws_iam_policy_document" {
    defaults = {
      json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}"
    }
  }
  mock_data "aws_caller_identity" {
    defaults = {
      account_id = "270587882865"
    }
  }
  mock_data "aws_partition" {
    defaults = {
      partition = "aws"
    }
  }

  # A repository URL is provider-computed; fixed here so the URL map's values can be recognised.
  mock_resource "aws_ecr_repository" {
    defaults = {
      repository_url = "270587882865.dkr.ecr.us-east-1.amazonaws.com/mock"
    }
  }
}

mock_provider "aws" {
  alias = "virginia"
}

mock_provider "random" {}

# Root inputs, used by the runs that plan the whole template.
variables {
  aws_account_id = "270587882865"
  region         = "us-east-1"
  vpc_cidr       = "10.0.0.0/16"
  environment    = "production"
  project_name   = "alethia-nl"

  provision_eks = false
  provision_ecr = true
  ecr_names_map = { app = "app-images" }
  create_rds    = false

  sqs_queues                       = {}
  sns_topics                       = {}
  create_elasticache_redis         = false
  redis_cluster_size               = 1
  redis_cluster_mode_enabled       = false
  redis_instance_type              = "cache.t3.micro"
  redis_engine_version             = "7.1"
  redis_family                     = "redis7"
  redis_allowed_cidr_blocks        = []
  redis_allowed_security_group_ids = []
  redis_cloudwatch_logs_enabled    = false
  custom_secrets                   = []
  ddb_table_configuration          = []
  ddb_global_table_configuration   = []
  waf_logging_enabled              = false
  waf_log_retention_days           = 14
  waf_sampled_requests_enabled     = false
  waf_webacl_cloudwatch_enabled    = false
}

################################################################################
# Through the root
################################################################################

run "the_root_names_each_repository_with_the_project_prefix" {
  command = plan

  variables {
    ecr_names_map = { app = "app-images", worker = "worker-images" }
  }

  assert {
    condition     = toset(output.ecr_repository_names) == toset(["alethia-nl-app-images", "alethia-nl-worker-images"])
    error_message = "A repository is named '<project>-<base name>'. Got ${jsonencode(output.ecr_repository_names)}."
  }

  assert {
    condition     = toset(keys(output.ecr_repository_urls_map)) == toset(["app", "worker"])
    error_message = "ecr_repository_urls_map is keyed by the component's logical name, not by the repository name."
  }

  assert {
    condition     = alltrue([for url in values(output.ecr_repository_urls_map) : url == "270587882865.dkr.ecr.us-east-1.amazonaws.com/mock"])
    error_message = "Each value of ecr_repository_urls_map is that repository's URL."
  }
}

run "the_root_builds_no_repository_when_the_registry_is_off" {
  command = plan

  variables {
    provision_ecr = false
  }

  assert {
    condition     = length(output.ecr_repository_names) == 0 && length(output.ecr_repository_urls_map) == 0
    error_message = "provision_ecr = false must build no repository, whatever ecr_names_map holds."
  }
}

run "the_root_builds_no_repository_for_another_registry_provider" {
  command = plan

  variables {
    registry_provider = "ghcr"
  }

  assert {
    condition     = length(output.ecr_repository_names) == 0 && length(output.ecr_repository_urls_map) == 0
    error_message = "A non-native registry provider owns the repositories; the template must build none."
  }
}

################################################################################
# The module on its own
################################################################################

# The one position the root cannot reach: it never sets ecr_prefix_with_projectname, so the module's
# default (prefix on) is all the root can plan. The repository type is stated because the module's
# own default for it is null, which builds no repository; the root always passes one.
run "the_project_prefix_can_be_switched_off" {
  command = plan

  module {
    source = "./modules/ecr"
  }

  variables {
    aws_region                  = "us-east-1"
    environment                 = "production"
    project_name                = "alethia-nl"
    ecr_create_repository       = true
    ecr_repository_type         = "private"
    ecr_prefix_with_projectname = false
    ecr_names_map               = { app = "app-images" }
  }

  assert {
    condition     = toset(keys(module.ecr)) == toset(["app"])
    error_message = "Repositories are keyed by the logical name; that key is the state address."
  }

  assert {
    condition     = module.ecr["app"].repository_name == "app-images" && output.repository_names == ["app-images"]
    error_message = "With the prefix off a repository is named by its base name alone. Got ${coalesce(module.ecr["app"].repository_name, "null")}."
  }
}

# The module's own default type is private, so a caller that sets only the create switch and a
# names map gets a repository.
run "the_default_repository_type_builds_a_private_repository" {
  command = plan

  module {
    source = "./modules/ecr"
  }

  variables {
    aws_region            = "us-east-1"
    environment           = "production"
    project_name          = "alethia-nl"
    ecr_create_repository = true
    ecr_names_map         = { app = "app-images" }
  }

  assert {
    condition     = output.repository_names == ["alethia-nl-app-images"] && output.repository_names_map == { app = "alethia-nl-app-images" }
    error_message = "Without an explicit type the module builds a private repository named '<project>-<base name>'."
  }
}

# A settings entry that names one field takes true for the other, whatever the project default.
run "a_settings_entry_with_one_field_takes_true_for_the_other" {
  command = plan

  module {
    source = "./modules/ecr"
  }

  variables {
    aws_region                          = "us-east-1"
    environment                         = "production"
    project_name                        = "alethia-nl"
    ecr_create_repository               = true
    ecr_names_map                       = { app = "app-images", api = "api-images" }
    ecr_repo_settings                   = { app = { immutable_tags = false } }
    ecr_repository_image_scan_on_push   = false
    ecr_repository_image_tag_mutability = "MUTABLE"
  }

  assert {
    condition     = output.image_settings["app"] == { image_tag_mutability = "MUTABLE", image_scan_on_push = true }
    error_message = "A settings entry that leaves out vulnerability_scanning scans on push, regardless of the project default."
  }

  assert {
    condition     = output.image_settings["api"] == { image_tag_mutability = "MUTABLE", image_scan_on_push = false }
    error_message = "A repository without a settings entry takes the project defaults."
  }
}

run "a_caller_region_code_needs_no_table_entry" {
  command = plan

  module {
    source = "./modules/ecr"
  }

  variables {
    aws_region            = "ap-southeast-7"
    aws_region_code       = "as7"
    environment           = "production"
    project_name          = "alethia-nl"
    ecr_create_repository = true
    ecr_names_map         = { app = "app-images" }
  }

  assert {
    condition     = output.repository_names == ["alethia-nl-app-images"]
    error_message = "A region outside the module's table plans when the caller passes its code."
  }
}

run "a_region_without_a_code_is_refused" {
  command = plan

  module {
    source = "./modules/ecr"
  }

  variables {
    aws_region            = "ap-southeast-7"
    environment           = "production"
    project_name          = "alethia-nl"
    ecr_create_repository = true
    ecr_names_map         = { app = "app-images" }
  }

  expect_failures = [output.repository_names]
}

run "an_invalid_repository_name_is_refused_at_plan_time" {
  command = plan

  module {
    source = "./modules/ecr"
  }

  variables {
    aws_region            = "us-east-1"
    environment           = "production"
    project_name          = "alethia-nl"
    ecr_create_repository = true
    ecr_names_map         = { app = "App__Images" }
  }

  expect_failures = [output.repository_names]
}

run "an_invalid_name_is_not_checked_while_creation_is_off" {
  command = plan

  module {
    source = "./modules/ecr"
  }

  variables {
    aws_region            = "us-east-1"
    environment           = "production"
    project_name          = "alethia-nl"
    ecr_create_repository = false
    ecr_names_map         = { app = "App__Images" }
  }

  assert {
    condition     = length(output.repository_names) == 0
    error_message = "With the create switch off nothing is built and the names are not checked."
  }
}

run "module_inputs_outside_their_allowed_values_are_refused" {
  command = plan

  module {
    source = "./modules/ecr"
  }

  variables {
    aws_region                          = "us-east-1"
    environment                         = "production"
    project_name                        = "alethia-nl"
    ecr_create_repository               = true
    ecr_names_map                       = { app = "app-images" }
    ecr_repository_type                 = "shared"
    ecr_repository_encryption_type      = "aes256"
    ecr_repository_image_tag_mutability = "immutable"
    ecr_registry_scan_type              = "FULL"
    ecr_repository_lifecycle_policy     = "{\"rules\":[]}"
  }

  expect_failures = [
    var.ecr_repository_type,
    var.ecr_repository_encryption_type,
    var.ecr_repository_image_tag_mutability,
    var.ecr_registry_scan_type,
    var.ecr_repository_lifecycle_policy,
  ]
}

# The registry scanning configuration is one setting per account and region; each repository
# instance would manage it again.
run "registry_scanning_is_refused_with_more_than_one_repository" {
  command = plan

  module {
    source = "./modules/ecr"
  }

  variables {
    aws_region                                 = "us-east-1"
    environment                                = "production"
    project_name                               = "alethia-nl"
    ecr_create_repository                      = true
    ecr_names_map                              = { app = "app-images", api = "api-images" }
    ecr_manage_registry_scanning_configuration = true
  }

  expect_failures = [var.ecr_manage_registry_scanning_configuration]
}
