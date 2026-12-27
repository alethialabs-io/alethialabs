# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# The observable contract of modules/rds: the cluster identifier, the two keys, the two credential
# secrets and how each is encrypted, and the root outputs that read the module. The module has no
# other suite; checks_cluster_optional.tftest.hcl only proves a database plans without a cluster.
#
# The database cluster is created inside an upstream module, and a test can read a module's outputs
# but not its resources. So the cluster's identifier and its security group name are asserted (the
# upstream module exports them); storage encryption, the key the cluster is encrypted with, IAM
# database authentication, backup retention, log exports and deletion protection are inputs to that
# module and are not reachable here.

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
    aws_region           = "us-east-1"
    environment          = "production"
    project_name         = "alethia-nl"
    aws_account_id       = "270587882865"
    rds_vpc_id           = "vpc-0123456789abcdef0"
    rds_subnets          = ["subnet-0123456789abcdef0", "subnet-0123456789abcdef1"]
    rds_security_groups  = ["sg-0123456789abcdef0"]
    rds_logs_exports     = ["postgresql"]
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
    aws_region           = "us-east-1"
    environment          = "production"
    project_name         = "alethia-nl"
    aws_account_id       = "270587882865"
    rds_vpc_id           = "vpc-0123456789abcdef0"
    rds_subnets          = ["subnet-0123456789abcdef0", "subnet-0123456789abcdef1"]
    rds_logs_exports     = ["postgresql"]
    rds_default_username = "postgres"
    rds_cluster_name     = "orders-db"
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
