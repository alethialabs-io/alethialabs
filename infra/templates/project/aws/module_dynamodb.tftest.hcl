# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# The observable contract of modules/dynamodb and its nested modules/dynamodb/modules/kms-dynamodb,
# beyond the one thing checks_ddb_deletion_protection.tftest.hcl already pins (the deletion
# protection each table plans with).
#
# Covered here: the table names for regional and global tables, which tables get a customer-managed
# key, which get a resource policy, the replica marker for global tables, the key and alias the
# nested module creates, and what the root passes in.
#
# The table itself is created inside an upstream module, and a test can read a module's outputs but
# not its resources. So a table's name, id and ARN are asserted (they are upstream outputs); its
# billing mode, point-in-time recovery, stream settings and the key ARN it is encrypted with are
# not reachable here. `table_deletion_protection` is the module's own output for exactly that
# reason.
#
# What a mocked plan cannot show: the key policy and the table resource policy both come from
# `aws_iam_policy_document` data sources, which return the mock's JSON.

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

  # The provider parses these as ARNs at plan time.
  mock_resource "aws_kms_key" {
    defaults = {
      arn = "arn:aws:kms:us-east-1:270587882865:key/1a2b3c4d-5e6f-7081-92a3-b4c5d6e7f809"
    }
  }
  mock_resource "aws_dynamodb_table" {
    defaults = {
      arn = "arn:aws:dynamodb:us-east-1:270587882865:table/mock"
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

# One run carries every table shape, because each module-level run installs its own copy of the
# upstream table module.
run "tables_keys_policies_and_replica_markers" {
  command = plan

  module {
    source = "./modules/dynamodb"
  }

  variables {
    region      = "us-east-1"
    environment = "production"
    table_configuration = [
      {
        table_name_suffix             = "orders"
        hash_key                      = "id"
        range_key                     = ""
        hash_key_type                 = "S"
        range_key_type                = "S"
        enable_autoscaler             = false
        dynamodb_attributes           = []
        global_secondary_index_map    = []
        local_secondary_index_map     = []
        replicas                      = []
        tags_enabled                  = true
        billing_mode                  = "PAY_PER_REQUEST"
        enable_point_in_time_recovery = true
        ttl_enabled                   = false

      },
      {
        table_name_suffix             = "sessions"
        hash_key                      = "id"
        range_key                     = ""
        hash_key_type                 = "S"
        range_key_type                = "S"
        enable_autoscaler             = false
        dynamodb_attributes           = []
        global_secondary_index_map    = []
        local_secondary_index_map     = []
        replicas                      = ["eu-west-1", "eu-central-1"]
        tags_enabled                  = true
        billing_mode                  = "PAY_PER_REQUEST"
        enable_point_in_time_recovery = true
        ttl_enabled                   = false
        table_type                    = "global"
        deletion_protection_enabled   = true
      },
      {
        table_name_suffix             = "ledger"
        hash_key                      = "id"
        range_key                     = ""
        hash_key_type                 = "S"
        range_key_type                = "S"
        enable_autoscaler             = false
        dynamodb_attributes           = []
        global_secondary_index_map    = []
        local_secondary_index_map     = []
        replicas                      = []
        tags_enabled                  = true
        billing_mode                  = "PAY_PER_REQUEST"
        enable_point_in_time_recovery = true
        ttl_enabled                   = false
        custom_kms_key_create         = true
        custom_kms_key_use            = true
        trusted_principal_arns        = ["arn:aws:iam::111122223333:role/reader"]
      },
      {
        table_name_suffix             = "staged"
        hash_key                      = "id"
        range_key                     = ""
        hash_key_type                 = "S"
        range_key_type                = "S"
        enable_autoscaler             = false
        dynamodb_attributes           = []
        global_secondary_index_map    = []
        local_secondary_index_map     = []
        replicas                      = []
        tags_enabled                  = true
        billing_mode                  = "PAY_PER_REQUEST"
        enable_point_in_time_recovery = true
        ttl_enabled                   = false
        custom_kms_key_create         = true
        custom_kms_key_use            = false
      },
    ]
  }

  assert {
    condition     = toset(keys(module.dynamodb_table)) == toset(["orders", "sessions", "ledger", "staged"])
    error_message = "Tables are keyed by table_name_suffix; that key is the state address."
  }

  assert {
    condition     = module.dynamodb_table["orders"].table_name == "ddb-ue1-production-orders"
    error_message = "A regional table is named 'ddb-<region short>-<environment>-<suffix>'. Got ${module.dynamodb_table["orders"].table_name}."
  }

  assert {
    condition     = module.dynamodb_table["sessions"].table_name == "ddb-global-production-sessions"
    error_message = "A global table is named 'ddb-global-<environment>-<suffix>', with no region. Got ${module.dynamodb_table["sessions"].table_name}."
  }

  assert {
    condition = output.table_name == {
      orders   = "ddb-ue1-production-orders"
      sessions = "ddb-global-production-sessions"
      ledger   = "ddb-ue1-production-ledger"
      staged   = "ddb-ue1-production-staged"
    }
    error_message = "table_name maps every suffix to its full table name."
  }

  assert {
    condition     = toset(keys(output.table_arn)) == toset(["orders", "sessions", "ledger", "staged"]) && toset(keys(output.table_id)) == toset(["orders", "sessions", "ledger", "staged"])
    error_message = "table_arn and table_id carry one entry per table."
  }

  assert {
    condition     = output.table_deletion_protection == { orders = false, sessions = true, ledger = false, staged = false }
    error_message = "Deletion protection is off unless a table asks for it."
  }

  # A key is created for custom_kms_key_create, whether or not the table then uses it.
  assert {
    condition     = toset(keys(module.dynamodb_kms)) == toset(["ledger", "staged"])
    error_message = "Only a table with custom_kms_key_create gets a customer-managed key."
  }

  assert {
    condition     = module.dynamodb_kms["ledger"].kms_key_arn == "arn:aws:kms:us-east-1:270587882865:key/1a2b3c4d-5e6f-7081-92a3-b4c5d6e7f809"
    error_message = "The nested key module must report the key's ARN."
  }

  assert {
    condition     = toset(keys(aws_dynamodb_resource_policy.dynamodb_table)) == toset(["ledger"])
    error_message = "Only a table with trusted_principal_arns gets a resource policy."
  }

  assert {
    condition     = aws_dynamodb_resource_policy.dynamodb_table["ledger"].resource_arn == module.dynamodb_table["ledger"].table_arn
    error_message = "A table's resource policy must be attached to that table."
  }

  assert {
    condition     = toset(keys(null_resource.replica_deletion_protection)) == toset(["sessions"])
    error_message = "Only a global table gets a replica marker."
  }

  assert {
    condition = null_resource.replica_deletion_protection["sessions"].triggers == tomap({
      deletion_protection_enabled = "true"
      replicas                    = "eu-west-1,eu-central-1"
    })
    error_message = "The replica marker is replaced when the table's deletion protection or replica list changes."
  }
}

run "the_nested_key_module" {
  command = plan

  module {
    source = "./modules/dynamodb/modules/kms-dynamodb"
  }

  variables {
    kms_key_alias              = "alias/ddb-ue1-production-ledger"
    kms_trusted_principal_arns = ["arn:aws:iam::111122223333:role/reader"]
  }

  assert {
    condition     = aws_kms_key.kms_dynamodb.enable_key_rotation == true
    error_message = "The table key must rotate."
  }

  assert {
    condition     = aws_kms_key.kms_dynamodb.description == "DynamoDB encryption"
    error_message = "Got description '${aws_kms_key.kms_dynamodb.description}'."
  }

  assert {
    condition     = aws_kms_key.kms_dynamodb.policy == data.aws_iam_policy_document.kms_dynamodb.json
    error_message = "The key's policy is the module's own policy document."
  }

  assert {
    condition     = aws_kms_alias.kms_dynamodb.name == "alias/ddb-ue1-production-ledger" && aws_kms_alias.kms_dynamodb.target_key_id == aws_kms_key.kms_dynamodb.key_id
    error_message = "The alias carries the given name and points at this key."
  }

  assert {
    condition     = output.kms_key_arn == aws_kms_key.kms_dynamodb.arn
    error_message = "The module's output is the key's ARN."
  }
}

################################################################################
# Through the root
################################################################################

run "the_root_builds_no_table_by_default" {
  command = plan

  assert {
    condition     = length(module.dynamodb) == 0 && length(module.global_dynamodb) == 0
    error_message = "ddb_create and ddb_global_create default to false."
  }
}

run "the_root_passes_region_and_environment_to_both_table_modules" {
  command = plan

  variables {
    ddb_create        = true
    ddb_global_create = true
    region            = "eu-west-1"
    ddb_table_configuration = [
      {
        table_name_suffix             = "orders"
        hash_key                      = "id"
        range_key                     = ""
        hash_key_type                 = "S"
        range_key_type                = "S"
        enable_autoscaler             = false
        dynamodb_attributes           = []
        global_secondary_index_map    = []
        local_secondary_index_map     = []
        replicas                      = []
        tags_enabled                  = true
        billing_mode                  = "PAY_PER_REQUEST"
        enable_point_in_time_recovery = true
        ttl_enabled                   = false

      },
    ]
    ddb_global_table_configuration = [
      {
        table_name_suffix             = "sessions"
        hash_key                      = "id"
        range_key                     = ""
        hash_key_type                 = "S"
        range_key_type                = "S"
        enable_autoscaler             = false
        dynamodb_attributes           = []
        global_secondary_index_map    = []
        local_secondary_index_map     = []
        replicas                      = ["eu-central-1"]
        tags_enabled                  = true
        billing_mode                  = "PAY_PER_REQUEST"
        enable_point_in_time_recovery = true
        ttl_enabled                   = false
        table_type                    = "global"
      },
    ]
  }

  assert {
    condition     = module.dynamodb[0].table_name == { orders = "ddb-ew1-production-orders" }
    error_message = "The root's region and environment must reach the regional table module. Got ${jsonencode(module.dynamodb[0].table_name)}."
  }

  assert {
    condition     = module.global_dynamodb[0].table_name == { sessions = "ddb-global-production-sessions" }
    error_message = "The global table list must reach its own module call. Got ${jsonencode(module.global_dynamodb[0].table_name)}."
  }
}

run "each_table_switch_builds_only_its_own_module" {
  command = plan

  variables {
    ddb_create        = false
    ddb_global_create = true
    ddb_table_configuration = [
      {
        table_name_suffix             = "orders"
        hash_key                      = "id"
        range_key                     = ""
        hash_key_type                 = "S"
        range_key_type                = "S"
        enable_autoscaler             = false
        dynamodb_attributes           = []
        global_secondary_index_map    = []
        local_secondary_index_map     = []
        replicas                      = []
        tags_enabled                  = true
        billing_mode                  = "PAY_PER_REQUEST"
        enable_point_in_time_recovery = true
        ttl_enabled                   = false

      },
    ]
    ddb_global_table_configuration = [
      {
        table_name_suffix             = "sessions"
        hash_key                      = "id"
        range_key                     = ""
        hash_key_type                 = "S"
        range_key_type                = "S"
        enable_autoscaler             = false
        dynamodb_attributes           = []
        global_secondary_index_map    = []
        local_secondary_index_map     = []
        replicas                      = ["eu-central-1"]
        tags_enabled                  = true
        billing_mode                  = "PAY_PER_REQUEST"
        enable_point_in_time_recovery = true
        ttl_enabled                   = false
        table_type                    = "global"
      },
    ]
  }

  assert {
    condition     = length(module.dynamodb) == 0 && length(module.global_dynamodb) == 1
    error_message = "ddb_global_create must not build the regional tables, whatever ddb_table_configuration holds."
  }
}

# A global table with one replica, in exactly the keys packages/core/cloud/aws_provider.go's
# buildDDBTables emits for it and nothing more. The emitter used to send the replicas without
# `table_type`, which the root defaults to "regional", and modules/dynamodb refuses replicas on a
# regional table: no design with a replicated table could plan. The Go half of this pin is
# TestProviderTfvars_GlobalTableWithReplicasIsMarkedGlobal; this half proves the emitted shape plans.
run "the_emitted_shape_of_a_global_table_with_one_replica_plans" {
  command = plan

  variables {
    ddb_create        = false
    ddb_global_create = true
    ddb_global_table_configuration = [{
      table_name_suffix             = "sessions"
      hash_key                      = "pk"
      hash_key_type                 = "S"
      range_key                     = ""
      range_key_type                = "S"
      billing_mode                  = "PAY_PER_REQUEST"
      enable_point_in_time_recovery = false
      replicas                      = ["eu-west-1"]
      table_type                    = "global"
    }]
  }

  assert {
    condition     = module.global_dynamodb[0].table_name == { sessions = "ddb-global-production-sessions" }
    error_message = "The emitted global table must plan as a global table (named 'ddb-global-<environment>-<suffix>'). Got ${jsonencode(module.global_dynamodb[0].table_name)}."
  }

  assert {
    condition     = module.global_dynamodb[0].table_deletion_protection == { sessions = false }
    error_message = "The emitted global table plans with deletion protection off, as every emitted table does."
  }
}

################################################################################
# Inputs, defaults and plan-time refusals of the module
################################################################################

# Only the five key fields are given: every other field takes the same default the root gives it.
run "a_table_with_only_its_keys_and_a_given_region_code" {
  command = plan

  module {
    source = "./modules/dynamodb"
  }

  variables {
    region      = "ap-southeast-5"
    region_code = "as5"
    environment = "production"
    table_configuration = [
      { table_name_suffix = "orders", hash_key = "id", hash_key_type = "S", range_key = "", range_key_type = "S" },
      {
        table_name_suffix      = "shared"
        hash_key               = "id"
        hash_key_type          = "S"
        range_key              = ""
        range_key_type         = "S"
        trusted_principal_arns = []
      },
    ]
  }

  assert {
    condition     = output.table_name == { orders = "ddb-as5-production-orders", shared = "ddb-as5-production-shared" }
    error_message = "region_code, when given, is the code in a regional table name. Got ${jsonencode(output.table_name)}."
  }

  assert {
    condition     = output.table_deletion_protection == { orders = false, shared = false }
    error_message = "Deletion protection defaults to off."
  }

  assert {
    condition     = length(module.dynamodb_kms) == 0 && length(null_resource.replica_deletion_protection) == 0
    error_message = "By default a table gets no key and, being regional, no replica marker."
  }

  assert {
    condition     = length(aws_dynamodb_resource_policy.dynamodb_table) == 0
    error_message = "An empty trusted_principal_arns list makes no resource policy."
  }
}

run "a_region_without_a_code_is_refused" {
  command = plan

  module {
    source = "./modules/dynamodb"
  }

  variables {
    region              = "ap-southeast-5"
    environment         = "production"
    table_configuration = []
  }

  expect_failures = [var.region]
}

run "replicas_on_a_regional_table_are_refused" {
  command = plan

  module {
    source = "./modules/dynamodb"
  }

  variables {
    region      = "us-east-1"
    environment = "production"
    table_configuration = [
      { table_name_suffix = "orders", hash_key = "id", hash_key_type = "S", range_key = "", range_key_type = "S", replicas = ["eu-west-1"] },
    ]
  }

  expect_failures = [var.table_configuration]
}

run "a_global_table_without_replicas_is_refused" {
  command = plan

  module {
    source = "./modules/dynamodb"
  }

  variables {
    region      = "us-east-1"
    environment = "production"
    table_configuration = [
      { table_name_suffix = "sessions", table_type = "global", hash_key = "id", hash_key_type = "S", range_key = "", range_key_type = "S" },
    ]
  }

  expect_failures = [var.table_configuration]
}

run "using_a_key_that_is_not_created_is_refused" {
  command = plan

  module {
    source = "./modules/dynamodb"
  }

  variables {
    region      = "us-east-1"
    environment = "production"
    table_configuration = [
      { table_name_suffix = "ledger", hash_key = "id", hash_key_type = "S", range_key = "", range_key_type = "S", custom_kms_key_use = true },
    ]
  }

  expect_failures = [var.table_configuration]
}

run "a_repeated_suffix_is_refused" {
  command = plan

  module {
    source = "./modules/dynamodb"
  }

  variables {
    region      = "us-east-1"
    environment = "production"
    table_configuration = [
      { table_name_suffix = "orders", hash_key = "id", hash_key_type = "S", range_key = "", range_key_type = "S" },
      { table_name_suffix = "orders", hash_key = "id", hash_key_type = "S", range_key = "", range_key_type = "S" },
    ]
  }

  expect_failures = [var.table_configuration]
}

run "an_unknown_key_type_or_table_type_is_refused" {
  command = plan

  module {
    source = "./modules/dynamodb"
  }

  variables {
    region      = "us-east-1"
    environment = "production"
    table_configuration = [
      { table_name_suffix = "orders", table_type = "multi", hash_key = "id", hash_key_type = "string", range_key = "", range_key_type = "S" },
    ]
  }

  expect_failures = [var.table_configuration]
}

run "the_nested_key_module_without_trusted_principals" {
  command = plan

  module {
    source = "./modules/dynamodb/modules/kms-dynamodb"
  }

  variables {
    kms_key_alias = "alias/ddb-ue1-production-staged"
  }

  assert {
    condition     = aws_kms_alias.kms_dynamodb.name == "alias/ddb-ue1-production-staged" && aws_kms_key.kms_dynamodb.enable_key_rotation
    error_message = "The key module plans with no trusted principals."
  }
}

run "the_nested_key_module_refuses_an_aws_alias" {
  command = plan

  module {
    source = "./modules/dynamodb/modules/kms-dynamodb"
  }

  variables {
    kms_key_alias = "alias/aws/dynamodb"
  }

  expect_failures = [var.kms_key_alias]
}
