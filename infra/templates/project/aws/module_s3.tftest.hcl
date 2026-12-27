# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# The observable contract of modules/s3: the bucket names it derives, the optional per-bucket IAM
# user, where that user's access key is kept, and what the root passes in. The module has no other
# suite.
#
# The bucket is created inside an upstream module, and a test can read a module's outputs but not
# its resources. Under a mocked provider the bucket's id and ARN are mock values, so the bucket
# NAME is read where the upstream module restates it: the IAM user's name and the SSM parameter
# paths, both of which are built from the same name. That is why the naming assertions use buckets
# with `create_s3_user = true`.
#
# NOT reachable from a test, and so not asserted: the four public-access-block settings, the
# encryption algorithm, versioning, the ACL, access logging and CORS. They are inputs to the
# upstream module and it exports none of them.

mock_provider "aws" {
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
  provision_ecr = false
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
# The module on its own
################################################################################

# One run carries every bucket shape, because each module-level run installs its own copy of the
# upstream bucket module.
run "bucket_names_users_and_access_key_storage" {
  command = plan

  module {
    source = "./modules/s3"
  }

  variables {
    region       = "us-east-1"
    environment  = "production"
    project_name = "alethia-nl"
    bucket_configuration = [
      {
        bucket_name_suffix      = "assets"
        acl_type                = "private"
        create_s3_user          = true
        versioning_enabled      = true
        sse_algorithm           = "AES256"
        store_access_key_in_ssm = true
        cors_configuration      = []
      },
      {
        bucket_name_suffix      = "exports"
        acl_type                = "private"
        create_s3_user          = true
        versioning_enabled      = true
        sse_algorithm           = "AES256"
        store_access_key_in_ssm = false
        cors_configuration      = []
      },
      {
        bucket_name_suffix      = "logs"
        acl_type                = "log-delivery-write"
        create_s3_user          = false
        versioning_enabled      = false
        sse_algorithm           = "aws:kms"
        store_access_key_in_ssm = true
        cors_configuration      = []
      },
    ]
  }

  assert {
    condition     = toset(keys(module.s3_bucket)) == toset(["assets", "exports", "logs"])
    error_message = "Buckets are keyed by bucket_name_suffix; that key is the state address."
  }

  assert {
    condition     = module.s3_bucket["assets"].user_name == "alethia-nl-s3-ue1-production-assets"
    error_message = "A bucket is named '<project>-s3-<region short>-<environment>-<suffix>', and its user takes the same name. Got ${module.s3_bucket["assets"].user_name}."
  }

  assert {
    condition     = output.user_name == { assets = "alethia-nl-s3-ue1-production-assets", exports = "alethia-nl-s3-ue1-production-exports", logs = "" }
    error_message = "user_name carries the user's name per bucket, and an empty string for a bucket with no user."
  }

  assert {
    condition     = output.user_enabled == { assets = true, exports = true, logs = false }
    error_message = "create_s3_user must reach the upstream module per bucket."
  }

  assert {
    condition     = length(output.bucket_name) == 3 && length(output.bucket_arn) == 3 && length(output.regional_domain_name) == 3
    error_message = "bucket_name, bucket_arn and regional_domain_name each carry one entry per bucket."
  }

  # Key storage: with store_access_key_in_ssm the key goes to SSM under the module's base path and
  # the plaintext secret is NOT exported; without it the secret is exported and there is no path.
  assert {
    condition = alltrue([
      output.access_key_id_ssm_path["assets"] == "/alethia-nl-s3-ue1-production-s3-user/alethia-nl-s3-ue1-production-assets/access_key_id",
      output.secret_access_key_ssm_path["assets"] == "/alethia-nl-s3-ue1-production-s3-user/alethia-nl-s3-ue1-production-assets/secret_access_key",
    ])
    error_message = "A stored key lives under '/<project>-s3-<region short>-<environment>-s3-user/<bucket name>/'."
  }

  assert {
    condition     = nonsensitive(module.s3_bucket["assets"].secret_access_key) == null
    error_message = "With store_access_key_in_ssm the upstream module must not export the secret access key."
  }

  assert {
    condition     = output.access_key_id_ssm_path["exports"] == null && output.secret_access_key_ssm_path["exports"] == null
    error_message = "With store_access_key_in_ssm = false there is no SSM path."
  }

  assert {
    condition     = nonsensitive(module.s3_bucket["exports"].secret_access_key != null && module.s3_bucket["exports"].secret_access_key != "")
    error_message = "With store_access_key_in_ssm = false the key is held in state and exported by the upstream module."
  }

  assert {
    condition     = output.access_key_id_ssm_path["logs"] == null && output.user_arn["logs"] == ""
    error_message = "A bucket with no user has no key path and no user ARN."
  }
}

################################################################################
# Through the root
################################################################################

run "the_root_builds_no_bucket_by_default" {
  command = plan

  assert {
    condition     = length(module.s3_bucket) == 0
    error_message = "s3_create defaults to false."
  }
}

run "the_root_passes_region_environment_and_project_to_the_bucket_module" {
  command = plan

  variables {
    s3_create = true
    region    = "eu-west-1"
    bucket_configuration = [
      {
        bucket_name_suffix      = "assets"
        acl_type                = "private"
        create_s3_user          = true
        versioning_enabled      = true
        sse_algorithm           = "AES256"
        store_access_key_in_ssm = true
        cors_configuration      = []
      },
    ]
  }

  assert {
    condition     = module.s3_bucket[0].user_name == { assets = "alethia-nl-s3-ew1-production-assets" }
    error_message = "The root's project, region and environment must reach the bucket name. Got ${jsonencode(module.s3_bucket[0].user_name)}."
  }

  assert {
    condition     = module.s3_bucket[0].secret_access_key_ssm_path == { assets = "/alethia-nl-s3-ew1-production-s3-user/alethia-nl-s3-ew1-production-assets/secret_access_key" }
    error_message = "store_access_key_in_ssm set at the root must reach the bucket's user."
  }
}

run "the_roots_default_bucket_has_no_user" {
  command = plan

  variables {
    s3_create = true
  }

  assert {
    condition     = module.s3_bucket[0].user_enabled == { bkt = false }
    error_message = "With s3_create and nothing else, the root builds one bucket with suffix 'bkt' and no IAM user."
  }
}

################################################################################
# Inputs, defaults and plan-time refusals of the module
################################################################################

run "the_module_builds_nothing_by_default" {
  command = plan

  module {
    source = "./modules/s3"
  }

  variables {
    region       = "us-east-1"
    environment  = "production"
    project_name = "alethia-nl"
  }

  assert {
    condition     = length(module.s3_bucket) == 0 && output.bucket_name == []
    error_message = "With no bucket_configuration the module builds no bucket."
  }
}

run "a_given_region_code_names_the_bucket_and_the_key_defaults_to_ssm" {
  command = plan

  module {
    source = "./modules/s3"
  }

  variables {
    region       = "ap-southeast-5"
    region_code  = "as5"
    environment  = "production"
    project_name = "alethia-nl"
    bucket_configuration = [
      {
        bucket_name_suffix = "assets"
        acl_type           = "private"
        create_s3_user     = true
        versioning_enabled = true
        sse_algorithm      = "aws:kms"
        cors_configuration = []
      },
    ]
  }

  assert {
    condition     = output.user_name == { assets = "alethia-nl-s3-as5-production-assets" }
    error_message = "region_code, when given, is the code in the bucket name. Got ${jsonencode(output.user_name)}."
  }

  assert {
    condition     = output.access_key_id_ssm_path["assets"] == "/alethia-nl-s3-as5-production-s3-user/alethia-nl-s3-as5-production-assets/access_key_id"
    error_message = "store_access_key_in_ssm defaults to true when an entry leaves it out."
  }

  assert {
    condition = alltrue([
      keys(output.bucket_name_by_suffix) == ["assets"],
      keys(output.bucket_arn_by_suffix) == ["assets"],
      keys(output.regional_domain_name_by_suffix) == ["assets"],
    ])
    error_message = "The *_by_suffix outputs are keyed by bucket_name_suffix."
  }
}

run "a_region_without_a_code_is_refused" {
  command = plan

  module {
    source = "./modules/s3"
  }

  variables {
    region       = "ap-southeast-5"
    environment  = "production"
    project_name = "alethia-nl"
  }

  expect_failures = [var.region]
}

run "an_empty_suffix_is_refused" {
  command = plan

  module {
    source = "./modules/s3"
  }

  variables {
    region       = "us-east-1"
    environment  = "production"
    project_name = "alethia-nl"
    bucket_configuration = [
      { bucket_name_suffix = "", acl_type = "private", create_s3_user = false, versioning_enabled = true, sse_algorithm = "AES256", cors_configuration = [] },
    ]
  }

  expect_failures = [var.bucket_configuration]
}

run "a_repeated_suffix_is_refused" {
  command = plan

  module {
    source = "./modules/s3"
  }

  variables {
    region       = "us-east-1"
    environment  = "production"
    project_name = "alethia-nl"
    bucket_configuration = [
      { bucket_name_suffix = "assets", acl_type = "private", create_s3_user = false, versioning_enabled = true, sse_algorithm = "AES256", cors_configuration = [] },
      { bucket_name_suffix = "assets", acl_type = "private", create_s3_user = false, versioning_enabled = true, sse_algorithm = "AES256", cors_configuration = [] },
    ]
  }

  expect_failures = [var.bucket_configuration]
}

run "a_name_over_63_characters_is_refused" {
  command = plan

  module {
    source = "./modules/s3"
  }

  variables {
    region       = "us-east-1"
    environment  = "production"
    project_name = "alethia-nl"
    bucket_configuration = [
      { bucket_name_suffix = "a-suffix-long-enough-to-push-the-name-past-the-limit", acl_type = "private", create_s3_user = false, versioning_enabled = true, sse_algorithm = "AES256", cors_configuration = [] },
    ]
  }

  expect_failures = [var.bucket_configuration]
}

run "an_unknown_acl_or_algorithm_is_refused" {
  command = plan

  module {
    source = "./modules/s3"
  }

  variables {
    region       = "us-east-1"
    environment  = "production"
    project_name = "alethia-nl"
    bucket_configuration = [
      { bucket_name_suffix = "assets", acl_type = "Private", create_s3_user = false, versioning_enabled = true, sse_algorithm = "SHA256", cors_configuration = [] },
    ]
  }

  expect_failures = [var.bucket_configuration]
}

run "privileged_principals_without_actions_are_refused" {
  command = plan

  module {
    source = "./modules/s3"
  }

  variables {
    region       = "us-east-1"
    environment  = "production"
    project_name = "alethia-nl"
    bucket_configuration = [
      {
        bucket_name_suffix        = "assets"
        acl_type                  = "private"
        create_s3_user            = false
        versioning_enabled        = true
        sse_algorithm             = "AES256"
        cors_configuration        = []
        privileged_principal_arns = [{ "arn:aws:iam::111122223333:role/reader" = ["reports/"] }]
      },
    ]
  }

  expect_failures = [var.bucket_configuration]
}
