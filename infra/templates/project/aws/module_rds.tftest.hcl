# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# The observable contract of modules/rds: the cluster identifier, the two keys, the two credential
# secrets and how each is encrypted, and the root outputs that read the module. The module has no
# other suite; checks_cluster_optional.tftest.hcl only proves a database plans without a cluster.
#
# The database cluster is created inside an upstream module, and a test can read a module's outputs
# but not its resources. So the cluster's identifier and its security group name are asserted (the
# upstream module exports them), and every other setting the module hands the upstream module is
# pinned through `local.cluster`, the one object the call reads its settings from. What the upstream
# module then does with each setting is its own behaviour at the pinned version.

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

  # The provider parses these as ARNs at plan time.
  mock_resource "aws_kms_key" {
    defaults = {
      arn = "arn:aws:kms:us-east-1:270587882865:key/1a2b3c4d-5e6f-7081-92a3-b4c5d6e7f809"
    }
  }
  mock_resource "aws_iam_role" {
    defaults = {
      arn = "arn:aws:iam::270587882865:role/mock"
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

# One run carries the whole module, because each module-level run installs its own copy of the
# upstream cluster module.
run "cluster_identifier_keys_and_credential_secrets" {
  command = plan

  module {
    source = "./modules/rds"
  }

  variables {
    aws_region          = "us-east-1"
    environment         = "production"
    project_name        = "alethia-nl"
    aws_account_id      = "270587882865"
    rds_vpc_id          = "vpc-0123456789abcdef0"
    rds_subnets         = ["subnet-0123456789abcdef0", "subnet-0123456789abcdef1"]
    rds_security_groups = ["sg-0123456789abcdef0"]
    rds_logs_exports    = ["postgresql"]
    rds_config = {
      engine         = "aurora-postgresql"
      engine_version = "16.8"
      engine_mode    = "provisioned"
      cluster_family = "aurora-postgresql16"
      cluster_size   = 2
      db_port        = 5432
      db_name        = ""
    }
    rds_default_username = "postgres"
    rds_tags             = { team = "platform" }
    rds_extra_credentials = {
      username = "app"
      database = "appdb"
    }
  }

  # Names.
  assert {
    condition     = module.aurora_serverless_v2.cluster_identifier == "rds-ue1-production-alethia-nl"
    error_message = "The cluster is identified as 'rds-<region short>-<environment>-<project>'. Got ${module.aurora_serverless_v2.cluster_identifier}."
  }

  assert {
    condition     = module.aurora_serverless_v2.security_group_name == "rds-ue1-production-alethia-nl"
    error_message = "The cluster's security group takes the cluster's name. Got ${module.aurora_serverless_v2.security_group_name}."
  }

  assert {
    condition     = output.rds_cluster_identifier == "rds-ue1-production-alethia-nl"
    error_message = "rds_cluster_identifier is the upstream cluster identifier."
  }

  assert {
    condition = alltrue([
      aws_secretsmanager_secret.dbsecret.name == "rds-ue1-production-alethia-nl",
      aws_secretsmanager_secret.dbsecret_extra.name == "rds-ue1-production-alethia-nl-extra",
      aws_kms_alias.rds_secret_kms_key_alias.name == "alias/ue1-production-alethia-nl_rds_secret_key",
    ])
    error_message = "The master secret is 'rds-<stem>', the extra secret 'rds-<stem>-extra', and the secret key's alias 'alias/<stem>_rds_secret_key'."
  }

  assert {
    condition     = output.rds_master_credentials_secret_name == "rds-ue1-production-alethia-nl" && output.rds_extra_credentials_secret_name == "rds-ue1-production-alethia-nl-extra"
    error_message = "The two secret-name outputs must be the two secrets' names."
  }

  # Encryption.
  assert {
    condition     = aws_kms_key.rds.enable_key_rotation == true && aws_kms_key.rds_secret_kms_key.enable_key_rotation == true
    error_message = "Both the cluster key and the secret key must rotate."
  }

  assert {
    condition     = aws_secretsmanager_secret.dbsecret.kms_key_id == aws_kms_key.rds_secret_kms_key.arn && aws_secretsmanager_secret.dbsecret_extra.kms_key_id == aws_kms_key.rds_secret_kms_key.arn
    error_message = "Both credential secrets must be encrypted with the module's secret key, not the account default."
  }

  assert {
    condition     = aws_kms_alias.rds_secret_kms_key_alias.target_key_id == aws_kms_key.rds_secret_kms_key.key_id
    error_message = "The alias must point at the secret key."
  }

  assert {
    condition     = output.rds_credentials_kms_key_arn == aws_kms_key.rds_secret_kms_key.arn
    error_message = "rds_credentials_kms_key_arn is the SECRET key, the one a reader of the credentials must be able to decrypt with."
  }

  # The secret key's policy is an inline document, so it is real under a mocked provider.
  assert {
    condition     = length(jsondecode(aws_kms_key.rds_secret_kms_key.policy).Statement) == 1
    error_message = "The secret key's policy holds exactly one statement."
  }

  assert {
    condition = alltrue([
      jsondecode(aws_kms_key.rds_secret_kms_key.policy).Statement[0].Effect == "Allow",
      jsondecode(aws_kms_key.rds_secret_kms_key.policy).Statement[0].Principal == { AWS = "arn:aws:iam::270587882865:root" },
      jsondecode(aws_kms_key.rds_secret_kms_key.policy).Statement[0].Action == ["kms:*"],
      jsondecode(aws_kms_key.rds_secret_kms_key.policy).Statement[0].Resource == "*",
    ])
    error_message = "The secret key delegates to IAM in the given account and names no other principal."
  }

  # Secrets.
  assert {
    condition     = aws_secretsmanager_secret.dbsecret.recovery_window_in_days == 0 && aws_secretsmanager_secret.dbsecret_extra.recovery_window_in_days == 0
    error_message = "Both secrets are created with no recovery window, so a destroy frees the name at once."
  }

  assert {
    condition     = aws_secretsmanager_secret.dbsecret.tags == tomap({ team = "platform" }) && aws_secretsmanager_secret.dbsecret_extra.tags == tomap({ team = "platform" })
    error_message = "rds_tags must reach both secrets."
  }

  assert {
    condition = alltrue([
      random_password.dbpass.length == 32,
      random_password.dbpass.special == false,
      length(random_password.dbpass_extra) == 1,
      random_password.dbpass_extra[0].length == 32,
      random_password.dbpass_extra[0].special == false,
    ])
    error_message = "Both passwords are 32 characters with no special characters; the extra one is generated when the caller gives none."
  }

  assert {
    condition = alltrue([
      nonsensitive(jsondecode(aws_secretsmanager_secret_version.dbsecret_version.secret_string).username) == "postgres",
      nonsensitive(jsondecode(aws_secretsmanager_secret_version.dbsecret_version.secret_string).password == random_password.dbpass.result),
      nonsensitive(length(keys(jsondecode(aws_secretsmanager_secret_version.dbsecret_version.secret_string)))) == 2,
    ])
    error_message = "The master secret is a JSON object with exactly 'username' and 'password': the admin user and the generated password."
  }

  assert {
    condition = alltrue([
      nonsensitive(jsondecode(aws_secretsmanager_secret_version.dbsecret_extra_version.secret_string).username) == "app",
      nonsensitive(jsondecode(aws_secretsmanager_secret_version.dbsecret_extra_version.secret_string).database) == "appdb",
      nonsensitive(jsondecode(aws_secretsmanager_secret_version.dbsecret_extra_version.secret_string).password == random_password.dbpass_extra[0].result),
      nonsensitive(length(keys(jsondecode(aws_secretsmanager_secret_version.dbsecret_extra_version.secret_string)))) == 3,
    ])
    error_message = "The extra secret is a JSON object with exactly 'username', 'password' and 'database'."
  }

  assert {
    condition     = nonsensitive(module.aurora_serverless_v2.master_username) == "postgres"
    error_message = "rds_default_username must reach the cluster as its admin user."
  }
}

run "a_given_extra_password_is_used_and_none_is_generated" {
  command = plan

  module {
    source = "./modules/rds"
  }

  variables {
    aws_region       = "us-east-1"
    environment      = "production"
    project_name     = "alethia-nl"
    aws_account_id   = "270587882865"
    rds_vpc_id       = "vpc-0123456789abcdef0"
    rds_subnets      = ["subnet-0123456789abcdef0", "subnet-0123456789abcdef1"]
    rds_logs_exports = ["postgresql"]
    rds_config = {
      engine         = "aurora-postgresql"
      engine_version = "16.8"
      engine_mode    = "provisioned"
      cluster_family = "aurora-postgresql16"
      cluster_size   = 2
      db_port        = 5432
      db_name        = ""
    }
    rds_default_username    = "postgres"
    rds_cluster_name        = "orders-db"
    rds_allowed_cidr_blocks = ["10.20.0.0/16"]
    rds_extra_credentials = {
      username = "app"
      password = "caller-supplied-password"
      database = "appdb"
    }
  }

  assert {
    condition     = length(random_password.dbpass_extra) == 0
    error_message = "A caller-supplied extra password must not generate one."
  }

  assert {
    condition     = nonsensitive(jsondecode(aws_secretsmanager_secret_version.dbsecret_extra_version.secret_string).password) == "caller-supplied-password"
    error_message = "A caller-supplied extra password must be the one stored."
  }

  assert {
    condition     = module.aurora_serverless_v2.cluster_identifier == "orders-db"
    error_message = "rds_cluster_name replaces the derived cluster identifier. Got ${module.aurora_serverless_v2.cluster_identifier}."
  }

  assert {
    condition     = aws_secretsmanager_secret.dbsecret.name == "rds-ue1-production-alethia-nl"
    error_message = "rds_cluster_name renames the cluster only; the secrets keep the derived name."
  }

  assert {
    condition     = jsonencode(local.cluster.allowed_cidr_blocks) == jsonencode(["10.20.0.0/16"])
    error_message = "rds_allowed_cidr_blocks must reach the cluster module."
  }

  assert {
    condition     = output.rds_cluster_security_group_id != null && output.rds_cluster_reader_endpoint != null
    error_message = "The cluster's security group id and reader endpoint are outputs."
  }
}

# The settings the root's call hands the module when every root default is kept. Several of them
# cannot change on an existing cluster without replacing the cluster or one of its parts (the
# identifier, engine, family, admin user, database name, subnet group, cluster key), and the names
# and descriptions of the keys and secrets are pinned with them.
run "the_root_default_call_keeps_every_deployed_setting" {
  command = plan

  module {
    source = "./modules/rds"
  }

  variables {
    aws_region          = "us-east-1"
    aws_region_code     = "ue1"
    environment         = "production"
    project_name        = "alethia-nl"
    aws_account_id      = "270587882865"
    rds_vpc_id          = "vpc-0123456789abcdef0"
    rds_subnets         = ["subnet-0123456789abcdef0", "subnet-0123456789abcdef1"]
    rds_security_groups = ["sg-0123456789abcdef0"]
    rds_config = {
      engine         = "aurora-postgresql"
      engine_version = "16.8"
      engine_mode    = "provisioned"
      cluster_family = "aurora-postgresql16"
      cluster_size   = 1
      db_port        = 5432
      db_name        = ""
    }
    rds_scaling_config = {
      min_capacity = 0.5
      max_capacity = 2.0
    }
    rds_instance_type           = "db.serverless"
    rds_iam_auth_enabled        = false
    rds_default_username        = "postgres"
    rds_logs_exports            = ["postgresql"]
    rds_tags                    = { team = "platform" }
    rds_backup_retention_period = 5
    rds_cluster_parameters      = []
  }

  assert {
    condition = jsonencode(local.cluster) == jsonencode({
      name                                  = "rds-ue1-production-alethia-nl"
      engine                                = "aurora-postgresql"
      engine_mode                           = "provisioned"
      engine_version                        = "16.8"
      cluster_family                        = "aurora-postgresql16"
      cluster_size                          = 1
      db_port                               = 5432
      db_name                               = ""
      vpc_id                                = "vpc-0123456789abcdef0"
      subnets                               = ["subnet-0123456789abcdef0", "subnet-0123456789abcdef1"]
      security_groups                       = ["sg-0123456789abcdef0"]
      allowed_cidr_blocks                   = []
      storage_encrypted                     = true
      kms_key_arn                           = aws_kms_key.rds.arn
      admin_user                            = "postgres"
      iam_database_authentication_enabled   = false
      retention_period                      = 5
      deletion_protection                   = true
      skip_final_snapshot                   = false
      final_snapshot_identifier             = "rds-ue1-production-alethia-nl-final-${random_id.final_snapshot.hex}"
      copy_tags_to_snapshot                 = true
      rds_monitoring_interval               = 10
      enhanced_monitoring_role_enabled      = true
      performance_insights_enabled          = true
      performance_insights_kms_key_id       = aws_kms_key.rds.arn
      performance_insights_retention_period = 7
    })
    error_message = "A setting the module hands the cluster module changed for the root's default call. Several of them replace the cluster or one of its parts on an existing deployment."
  }

  assert {
    condition = alltrue([
      module.aurora_serverless_v2.cluster_identifier == "rds-ue1-production-alethia-nl",
      module.aurora_serverless_v2.security_group_name == "rds-ue1-production-alethia-nl",
      nonsensitive(module.aurora_serverless_v2.master_username) == "postgres",
      module.aurora_serverless_v2.database_name == "",
      output.rds_cluster_port == 5432,
    ])
    error_message = "The cluster module must be given the derived identifier, the admin user postgres, no initial database and port 5432."
  }

  assert {
    condition = alltrue([
      aws_kms_key.rds.description == "RDS cluster encryption key",
      aws_kms_key.rds_secret_kms_key.description == "KMS key to be used to encrypt the RDS secret values",
      jsondecode(aws_kms_key.rds_secret_kms_key.policy).Statement[0].Sid == "Full Access for root account",
      aws_kms_alias.rds_secret_kms_key_alias.name == "alias/ue1-production-alethia-nl_rds_secret_key",
      aws_secretsmanager_secret.dbsecret.name == "rds-ue1-production-alethia-nl",
      aws_secretsmanager_secret.dbsecret.description == "RDS Master credentials",
      aws_secretsmanager_secret.dbsecret_extra.name == "rds-ue1-production-alethia-nl-extra",
      aws_secretsmanager_secret.dbsecret_extra.description == "RDS Extra credentials",
    ])
    error_message = "The keys' descriptions, the secret key's policy statement id, the alias and the secrets' names and descriptions are deployed values and must not change."
  }

  # The stored text is exactly the JSON encoding of the members, so a value with a quote or a
  # backslash still decodes.
  assert {
    condition = alltrue([
      nonsensitive(aws_secretsmanager_secret_version.dbsecret_version.secret_string == jsonencode({ username = "postgres", password = random_password.dbpass.result })),
      nonsensitive(aws_secretsmanager_secret_version.dbsecret_extra_version.secret_string == jsonencode({ username = "demouser", password = random_password.dbpass_extra[0].result, database = "demodb" })),
    ])
    error_message = "Each secret's value must be exactly the JSON encoding of its members."
  }
}

# The root passes a one-element list holding null when the database is in state but the Kubernetes
# cluster is not, which happens only in a refresh-only plan. The first run applies a database with
# no admitted group (against mocked providers); the second refreshes it with the null element.
run "a_database_without_an_admitted_group_is_applied" {
  command = apply

  module {
    source = "./modules/rds"
  }

  variables {
    aws_region          = "us-east-1"
    environment         = "production"
    project_name        = "alethia-nl"
    aws_account_id      = "270587882865"
    rds_vpc_id          = "vpc-0123456789abcdef0"
    rds_subnets         = ["subnet-0123456789abcdef0", "subnet-0123456789abcdef1"]
    rds_security_groups = []
    rds_logs_exports    = ["postgresql"]
    rds_config = {
      engine         = "aurora-postgresql"
      engine_version = "16.8"
      engine_mode    = "provisioned"
      cluster_family = "aurora-postgresql16"
      cluster_size   = 1
      db_port        = 5432
      db_name        = "app"
    }
  }
}

run "a_null_security_group_plans_in_a_refresh_only_plan" {
  command = plan

  plan_options {
    mode = refresh-only
  }

  module {
    source = "./modules/rds"
  }

  variables {
    aws_region          = "us-east-1"
    environment         = "production"
    project_name        = "alethia-nl"
    aws_account_id      = "270587882865"
    rds_vpc_id          = "vpc-0123456789abcdef0"
    rds_subnets         = ["subnet-0123456789abcdef0", "subnet-0123456789abcdef1"]
    rds_security_groups = [null]
    rds_logs_exports    = ["postgresql"]
    rds_config = {
      engine         = "aurora-postgresql"
      engine_version = "16.8"
      engine_mode    = "provisioned"
      cluster_family = "aurora-postgresql16"
      cluster_size   = 1
      db_port        = 5432
      db_name        = "app"
    }
  }

  assert {
    condition     = length(local.cluster.security_groups) == 1 && local.cluster.security_groups[0] == null
    error_message = "A null admitted security group must reach the cluster module as one element."
  }

}

run "an_empty_extra_password_and_unencrypted_storage_are_refused" {
  command = plan

  module {
    source = "./modules/rds"
  }

  variables {
    aws_region            = "us-east-1"
    environment           = "production"
    project_name          = "alethia-nl"
    aws_account_id        = "270587882865"
    rds_vpc_id            = "vpc-0123456789abcdef0"
    rds_subnets           = ["subnet-0123456789abcdef0", "subnet-0123456789abcdef1"]
    rds_logs_exports      = ["postgresql"]
    rds_storage_encrypted = false
    rds_extra_credentials = {
      username = "app"
      password = ""
      database = "appdb"
    }
    rds_config = {
      engine         = "aurora-postgresql"
      engine_version = "16.8"
      engine_mode    = "provisioned"
      cluster_family = "aurora-postgresql16"
      cluster_size   = 1
      db_port        = 5432
      db_name        = ""
    }
  }

  expect_failures = [
    var.rds_extra_credentials,
    var.rds_storage_encrypted,
  ]
}

# The derived identifier fits 44 characters, with or without the Enhanced Monitoring role: the role
# is "<identifier>-enhanced-monitoring" and IAM allows 64. A longer one is cut to 36, "-" and 7 hex
# characters of the full identifier's sha256 (locals.tf). The AWS provider refused
# such a role at plan, so no cluster has a longer identifier, and one that fits is never changed.
# The digests are literals computed outside tofu.

run "a_44_character_identifier_is_unchanged" {
  command = plan

  module {
    source = "./modules/rds"
  }

  variables {
    aws_region       = "us-east-1"
    environment      = "production"
    project_name     = "a-project-name-twenty-fiv"
    aws_account_id   = "270587882865"
    rds_vpc_id       = "vpc-0123456789abcdef0"
    rds_subnets      = ["subnet-0123456789abcdef0", "subnet-0123456789abcdef1"]
    rds_logs_exports = ["postgresql"]
    rds_config = {
      engine         = "aurora-postgresql"
      engine_version = "16.8"
      engine_mode    = "provisioned"
      cluster_family = "aurora-postgresql16"
      cluster_size   = 1
      db_port        = 5432
      db_name        = ""
    }
  }

  assert {
    condition     = module.aurora_serverless_v2.cluster_identifier == "rds-ue1-production-a-project-name-twenty-fiv"
    error_message = "A 44-character identifier must be used as it is. Got ${module.aurora_serverless_v2.cluster_identifier}."
  }
}

run "a_45_character_identifier_is_shortened" {
  command = plan

  module {
    source = "./modules/rds"
  }

  variables {
    aws_region       = "us-east-1"
    environment      = "production"
    project_name     = "a-project-name-twenty-five"
    aws_account_id   = "270587882865"
    rds_vpc_id       = "vpc-0123456789abcdef0"
    rds_subnets      = ["subnet-0123456789abcdef0", "subnet-0123456789abcdef1"]
    rds_logs_exports = ["postgresql"]
    rds_config = {
      engine         = "aurora-postgresql"
      engine_version = "16.8"
      engine_mode    = "provisioned"
      cluster_family = "aurora-postgresql16"
      cluster_size   = 1
      db_port        = 5432
      db_name        = ""
    }
  }

  assert {
    condition     = module.aurora_serverless_v2.cluster_identifier == "rds-ue1-production-a-project-name-tw-2ace1ee"
    error_message = "A 45-character identifier is cut to 36 and given a 7-character digest. Got ${module.aurora_serverless_v2.cluster_identifier}."
  }

  assert {
    condition     = aws_secretsmanager_secret.dbsecret.name == "rds-ue1-production-a-project-name-twenty-five"
    error_message = "The credential secrets keep the full stem; only the identifier is shortened."
  }
}

run "the_identifier_does_not_depend_on_the_monitoring_role" {
  command = plan

  module {
    source = "./modules/rds"
  }

  variables {
    aws_region                  = "us-east-1"
    environment                 = "production"
    project_name                = "a-project-name-twenty-five"
    rds_monitoring_role_enabled = false
    aws_account_id              = "270587882865"
    rds_vpc_id                  = "vpc-0123456789abcdef0"
    rds_subnets                 = ["subnet-0123456789abcdef0", "subnet-0123456789abcdef1"]
    rds_logs_exports            = ["postgresql"]
    rds_config = {
      engine         = "aurora-postgresql"
      engine_version = "16.8"
      engine_mode    = "provisioned"
      cluster_family = "aurora-postgresql16"
      cluster_size   = 1
      db_port        = 5432
      db_name        = ""
    }
  }

  assert {
    condition     = module.aurora_serverless_v2.cluster_identifier == "rds-ue1-production-a-project-name-tw-2ace1ee"
    error_message = "With the Enhanced Monitoring role off, the identifier must be the same as with it on (a_45_character_identifier_is_shortened): switching the role must never replace the cluster. Got ${module.aurora_serverless_v2.cluster_identifier}."
  }
}

run "a_caller_cluster_name_over_the_limit_is_refused" {
  command = plan

  module {
    source = "./modules/rds"
  }

  variables {
    aws_region       = "us-east-1"
    environment      = "production"
    project_name     = "alethia-nl"
    rds_cluster_name = "a-caller-chosen-cluster-name-of-45-characters"
    aws_account_id   = "270587882865"
    rds_vpc_id       = "vpc-0123456789abcdef0"
    rds_subnets      = ["subnet-0123456789abcdef0", "subnet-0123456789abcdef1"]
    rds_logs_exports = ["postgresql"]
    rds_config = {
      engine         = "aurora-postgresql"
      engine_version = "16.8"
      engine_mode    = "provisioned"
      cluster_family = "aurora-postgresql16"
      cluster_size   = 1
      db_port        = 5432
      db_name        = ""
    }
  }

  expect_failures = [aws_kms_key.rds]
}

################################################################################
# Through the root
################################################################################

run "the_root_exports_nothing_without_a_database" {
  command = plan

  assert {
    condition = alltrue([
      length(module.rds_maindb) == 0,
      output.rds_cluster_endpoint == null,
      output.rds_cluster_identifier == null,
      output.rds_cluster_arn == null,
      output.rds_cluster_resource_id == null,
      output.rds_master_credentials_secret_arn == null,
      output.rds_master_credentials_secret_name == null,
      output.rds_extra_credentials_secret_arn == null,
      output.rds_extra_credentials_secret_name == null,
      output.rds_credentials_kms_key_arn == null,
      output.rds_database_name == null,
    ])
    error_message = "With create_rds = false every database output is null."
  }
}

run "the_root_exports_the_database_it_builds" {
  command = plan

  variables {
    create_rds = true
    rds_config = {
      engine         = "aurora-postgresql"
      engine_version = "16.8"
      engine_mode    = "provisioned"
      cluster_family = "aurora-postgresql16"
      cluster_size   = 1
      db_port        = 5432
      db_name        = "alethia"
    }
  }

  assert {
    condition     = output.rds_cluster_identifier == "rds-ue1-production-alethia-nl"
    error_message = "The root's region, environment and project must reach the cluster identifier. Got ${coalesce(output.rds_cluster_identifier, "null")}."
  }

  assert {
    condition     = output.rds_master_credentials_secret_name == "rds-ue1-production-alethia-nl" && output.rds_extra_credentials_secret_name == "rds-ue1-production-alethia-nl-extra"
    error_message = "The root exports both credential secrets by name."
  }

  assert {
    condition     = output.rds_database_name == "alethia"
    error_message = "rds_database_name is the configured initial database."
  }

  assert {
    condition     = output.rds_credentials_kms_key_arn == "arn:aws:kms:us-east-1:270587882865:key/1a2b3c4d-5e6f-7081-92a3-b4c5d6e7f809"
    error_message = "The root exports the secret key's ARN."
  }

  assert {
    condition = alltrue([
      output.rds_cluster_endpoint != null,
      output.rds_cluster_arn != null,
      output.rds_cluster_resource_id != null,
      output.rds_master_credentials_secret_arn != null,
      output.rds_extra_credentials_secret_arn != null,
    ])
    error_message = "With a database every provider-computed output must resolve."
  }
}

# Destroying an environment must not delete its database without a snapshot, and a production
# database must refuse deletion until protection is turned off with a reviewed apply.
run "a_production_database_is_protected_and_keeps_a_final_snapshot" {
  command = plan

  module {
    source = "./modules/rds"
  }

  variables {
    aws_region          = "us-east-1"
    aws_region_code     = "ue1"
    environment         = "production"
    project_name        = "alethia-nl"
    aws_account_id      = "270587882865"
    rds_vpc_id          = "vpc-0123456789abcdef0"
    rds_subnets         = ["subnet-0123456789abcdef0", "subnet-0123456789abcdef1"]
    rds_security_groups = ["sg-0123456789abcdef0"]
    rds_config = {
      engine         = "aurora-postgresql"
      engine_version = "16.8"
      engine_mode    = "provisioned"
      cluster_family = "aurora-postgresql16"
      cluster_size   = 1
      db_port        = 5432
      db_name        = ""
    }
    rds_scaling_config = {
      min_capacity = 0.5
      max_capacity = 2.0
    }
    rds_instance_type           = "db.serverless"
    rds_iam_auth_enabled        = false
    rds_default_username        = "postgres"
    rds_logs_exports            = ["postgresql"]
    rds_tags                    = { team = "platform" }
    rds_backup_retention_period = 5
    rds_cluster_parameters      = []
  }

  assert {
    condition     = local.cluster.deletion_protection == true && local.cluster.skip_final_snapshot == false
    error_message = "A production-stage database must have deletion protection on and take a final snapshot when deleted."
  }

  # The snapshot name is the cluster identifier, "-final-" and the per-cluster random suffix, so a
  # re-created cluster of the same name gets a different one. It must also be a valid RDS snapshot
  # identifier: a letter first, letters, digits and single hyphens, at most 255 characters.
  assert {
    condition = alltrue([
      startswith(local.cluster.final_snapshot_identifier, "rds-ue1-production-alethia-nl-final-"),
      local.cluster.final_snapshot_identifier == "rds-ue1-production-alethia-nl-final-${random_id.final_snapshot.hex}",
      random_id.final_snapshot.byte_length == 4,
      random_id.final_snapshot.keepers["cluster"] == "rds-ue1-production-alethia-nl",
    ])
    error_message = "The final snapshot must be named <cluster identifier>-final-<random_id hex>, the suffix kept per cluster identifier."
  }
}

# Outside production, protection is off by default so a teardown needs no extra step, and the
# final snapshot is still taken.
run "a_non_production_database_is_unprotected_and_still_keeps_a_final_snapshot" {
  command = plan

  module {
    source = "./modules/rds"
  }

  variables {
    aws_region          = "us-east-1"
    aws_region_code     = "ue1"
    environment         = "staging"
    project_name        = "alethia-nl"
    aws_account_id      = "270587882865"
    rds_vpc_id          = "vpc-0123456789abcdef0"
    rds_subnets         = ["subnet-0123456789abcdef0", "subnet-0123456789abcdef1"]
    rds_security_groups = ["sg-0123456789abcdef0"]
    rds_config = {
      engine         = "aurora-postgresql"
      engine_version = "16.8"
      engine_mode    = "provisioned"
      cluster_family = "aurora-postgresql16"
      cluster_size   = 1
      db_port        = 5432
      db_name        = ""
    }
    rds_scaling_config = {
      min_capacity = 0.5
      max_capacity = 2.0
    }
    rds_instance_type           = "db.serverless"
    rds_iam_auth_enabled        = false
    rds_default_username        = "postgres"
    rds_logs_exports            = ["postgresql"]
    rds_tags                    = { team = "platform" }
    rds_backup_retention_period = 5
    rds_cluster_parameters      = []
  }

  assert {
    condition     = local.cluster.deletion_protection == false && local.cluster.skip_final_snapshot == false
    error_message = "A non-production database must have deletion protection off by default and still take a final snapshot."
  }
}

# The reviewed step before a teardown of a protected database: the caller sets it false and applies.
run "the_caller_turns_protection_off_for_a_teardown" {
  command = plan

  module {
    source = "./modules/rds"
  }

  variables {
    aws_region          = "us-east-1"
    aws_region_code     = "ue1"
    environment         = "production"
    project_name        = "alethia-nl"
    aws_account_id      = "270587882865"
    rds_vpc_id          = "vpc-0123456789abcdef0"
    rds_subnets         = ["subnet-0123456789abcdef0", "subnet-0123456789abcdef1"]
    rds_security_groups = ["sg-0123456789abcdef0"]
    rds_config = {
      engine         = "aurora-postgresql"
      engine_version = "16.8"
      engine_mode    = "provisioned"
      cluster_family = "aurora-postgresql16"
      cluster_size   = 1
      db_port        = 5432
      db_name        = ""
    }
    rds_scaling_config = {
      min_capacity = 0.5
      max_capacity = 2.0
    }
    rds_instance_type           = "db.serverless"
    rds_iam_auth_enabled        = false
    rds_default_username        = "postgres"
    rds_logs_exports            = ["postgresql"]
    rds_tags                    = { team = "platform" }
    rds_backup_retention_period = 5
    rds_cluster_parameters      = []
    rds_deletion_protection     = false
  }

  assert {
    condition     = local.cluster.deletion_protection == false
    error_message = "rds_deletion_protection = false must turn protection off, whatever the stage."
  }
}
