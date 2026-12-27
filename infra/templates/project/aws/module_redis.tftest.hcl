# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# The observable contract of modules/redis: the security group in front of the replication group,
# the users and user group, the two keys, the credential secret, log delivery, and the two root
# outputs that read the module.
#
# checks_naming.tftest.hcl already pins how the root derives the four names it passes in (and their
# 40-character budget). This file pins what the module does with them. The module has no other
# suite.
#
# The replication group itself is created inside an upstream module, and a test can read a module's
# outputs but not its resources. So its port and endpoints are asserted (upstream outputs); the
# replication group id, at-rest and in-transit encryption, the key it is encrypted with, cluster
# mode, failover and the log delivery configuration it receives are inputs to that module and are
# not reachable here.
#
# What a mocked plan cannot show: a tenant's connect policy comes from an
# `aws_iam_policy_document` data source, which returns the mock's JSON.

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
  mock_data "aws_region" {
    defaults = {
      region = "us-east-1"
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
  mock_resource "aws_iam_policy" {
    defaults = {
      arn = "arn:aws:iam::270587882865:policy/mock"
    }
  }
  mock_resource "aws_elasticache_user" {
    defaults = {
      arn = "arn:aws:elasticache:us-east-1:270587882865:user:mock"
    }
  }
  mock_resource "aws_elasticache_replication_group" {
    defaults = {
      arn = "arn:aws:elasticache:us-east-1:270587882865:replicationgroup:mock"
    }
  }

  # Endpoints are provider-computed; fixed here so the endpoint outputs can be told apart.
  mock_resource "aws_elasticache_serverless_cache" {
    defaults = {
      endpoint        = [{ address = "primary.valkey.mock", port = 6379 }]
      reader_endpoint = [{ address = "reader.valkey.mock", port = 6380 }]
    }
  }
}

mock_provider "aws" {
  alias = "virginia"
}

# The provider refuses an ElastiCache user password shorter than 16 characters at plan time, and the
# mock's generated value is shorter.
mock_provider "random" {
  mock_resource "random_password" {
    defaults = {
      result = "0123456789abcdefghij"
    }
  }
}

# Root inputs, used by the runs that plan the whole template. A run that loads the module on its own
# sets the module's inputs in its own `variables` block.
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

run "security_group_users_keys_and_secret" {
  command = plan

  module {
    source = "./modules/redis"
  }

  variables {
    aws_region                 = "us-east-1"
    environment                = "production"
    product_name               = "alethia-nl"
    redis_name                 = "redis-ue1-production-alethia-nl"
    redis_user_name            = "redis-ue1-production-alethia-nl"
    redis_user_group_name      = "ue1-production-alethia-nl"
    redis_default_user_id      = "restricted-production-default-user"
    vpc_id                     = "vpc-0123456789abcdef0"
    subnet_ids                 = ["subnet-0123456789abcdef0", "subnet-0123456789abcdef1"]
    allowed_cidr_blocks        = ["10.0.0.0/16"]
    allowed_security_group_ids = ["sg-0123456789abcdef0"]
    redis_tags                 = { team = "platform" }
  }

  # Network.
  assert {
    condition     = aws_security_group.redis_cluster_sg.name == "ue1-production-alethia-nl-redis-cluster" && aws_security_group.redis_cluster_sg.vpc_id == "vpc-0123456789abcdef0"
    error_message = "The security group is '<region short>-<environment>-<product>-redis-cluster' in the given VPC. Got ${aws_security_group.redis_cluster_sg.name}."
  }

  assert {
    condition     = output.redis_security_group_name == "ue1-production-alethia-nl-redis-cluster"
    error_message = "The module reports the security group's name."
  }

  assert {
    condition     = length(aws_security_group.redis_cluster_sg.ingress) == 2
    error_message = "One ingress rule for the allowed CIDR ranges and one for the allowed security groups."
  }

  assert {
    condition = alltrue([
      for rule in aws_security_group.redis_cluster_sg.ingress :
      rule.from_port == 6379 && rule.to_port == 6379 && rule.protocol == "tcp"
    ])
    error_message = "Every ingress rule is TCP on the Redis port and nothing wider."
  }

  assert {
    condition     = toset(flatten([for rule in aws_security_group.redis_cluster_sg.ingress : coalesce(rule.cidr_blocks, [])])) == toset(["10.0.0.0/16"])
    error_message = "The only CIDR ranges admitted are the caller's allowed_cidr_blocks."
  }

  assert {
    condition     = toset(flatten([for rule in aws_security_group.redis_cluster_sg.ingress : tolist(coalesce(rule.security_groups, []))])) == toset(["sg-0123456789abcdef0"])
    error_message = "The only security groups admitted are the caller's allowed_security_group_ids."
  }

  assert {
    condition     = aws_security_group.redis_cluster_sg.tags == tomap({ team = "platform" })
    error_message = "redis_tags must reach the security group."
  }

  # Authentication.
  assert {
    condition = alltrue([
      aws_elasticache_user_group.redis_tenants.user_group_id == "ue1-production-alethia-nl",
      aws_elasticache_user_group.redis_tenants.engine == "redis",
      aws_elasticache_user_group.redis_tenants.user_ids == toset(["restricted-production-default-user"]),
    ])
    error_message = "The user group takes the given id and starts with the default user only."
  }

  assert {
    condition = alltrue([
      length(aws_elasticache_user.default_user) == 1,
      aws_elasticache_user.default_user[0].user_id == "restricted-production-default-user",
      aws_elasticache_user.default_user[0].user_name == "default",
      aws_elasticache_user.default_user[0].engine == "redis",
      aws_elasticache_user.default_user[0].access_string == "off -@all",
      aws_elasticache_user.default_user[0].no_password_required == true,
    ])
    error_message = "The mandatory 'default' user is created switched off with no permissions, so its lack of a password grants nothing."
  }

  assert {
    condition = alltrue([
      aws_elasticache_user.redis_password_user.user_id == "redis-ue1-production-alethia-nl",
      aws_elasticache_user.redis_password_user.user_name == "redis-ue1-production-alethia-nl",
      aws_elasticache_user.redis_password_user.engine == "redis",
      aws_elasticache_user.redis_password_user.access_string == "on ~* +@all",
      aws_elasticache_user.redis_password_user.authentication_mode[0].type == "password",
    ])
    error_message = "The application user takes the given name and authenticates with a password."
  }

  assert {
    condition     = nonsensitive(aws_elasticache_user.redis_password_user.authentication_mode[0].passwords == toset([random_password.redis_special_password.result]))
    error_message = "The application user's password is the one generated password."
  }

  assert {
    condition = alltrue([
      random_password.redis_special_password.length == 20,
      random_password.redis_special_password.special == true,
      random_password.redis_special_password.override_special == "!&#^<>-",
    ])
    error_message = "The password is 20 characters and draws its special characters from the set ElastiCache accepts."
  }

  assert {
    condition = alltrue([
      aws_elasticache_user_group_association.redis_associate_password_user_to_group.user_group_id == "ue1-production-alethia-nl",
      aws_elasticache_user_group_association.redis_associate_password_user_to_group.user_id == "redis-ue1-production-alethia-nl",
    ])
    error_message = "The application user is added to the user group by an association."
  }

  assert {
    condition     = length(aws_elasticache_user.iam_tenants) == 0 && length(aws_iam_policy.redis_authnz_policies) == 0 && length(aws_elasticache_user_group_association.redis_associate_users_to_tenants_group) == 0
    error_message = "With no tenants there is no IAM-authenticated user, policy or association."
  }

  # Encryption.
  assert {
    condition     = aws_kms_key.redis.enable_key_rotation == true && aws_kms_key.redis_secrets_kms_key.enable_key_rotation == true
    error_message = "Both the cache key and the secret key must rotate."
  }

  assert {
    condition     = output.redis_secret_kms_key_arn == aws_kms_key.redis_secrets_kms_key.arn
    error_message = "redis_secret_kms_key_arn is the SECRET key, the one a reader of the credentials must be able to decrypt with."
  }

  # The secret key's policy is an inline document, so it is real under a mocked provider.
  assert {
    condition     = length(jsondecode(aws_kms_key.redis_secrets_kms_key.policy).Statement) == 1
    error_message = "The secret key's policy holds exactly one statement."
  }

  assert {
    condition = alltrue([
      jsondecode(aws_kms_key.redis_secrets_kms_key.policy).Statement[0].Effect == "Allow",
      jsondecode(aws_kms_key.redis_secrets_kms_key.policy).Statement[0].Principal == { AWS = "arn:aws:iam::270587882865:root" },
      jsondecode(aws_kms_key.redis_secrets_kms_key.policy).Statement[0].Action == ["kms:*"],
      jsondecode(aws_kms_key.redis_secrets_kms_key.policy).Statement[0].Resource == "*",
    ])
    error_message = "The secret key delegates to IAM in the caller's own account and names no other principal."
  }

  assert {
    condition     = toset(keys(module.redis_additional_secrets.secret_arns)) == toset(["redis-ue1-production-alethia-nl"])
    error_message = "The credentials are stored in one secret, named after the application user."
  }

  # Logging and the replication group's exported values.
  assert {
    condition     = length(aws_cloudwatch_log_group.redis) == 1 && aws_cloudwatch_log_group.redis[0].name == "/aws/redis/redis-ue1-production-alethia-nl"
    error_message = "With CloudWatch log delivery on (the module's default), the log group is '/aws/redis/redis-<region short>-<environment>-<product>'."
  }

  assert {
    condition     = length(aws_iam_role.firehose_role) == 0 && length(aws_kinesis_firehose_delivery_stream.redis) == 0 && length(aws_iam_policy.s3_firehose_policy) == 0
    error_message = "Firehose and S3 log delivery are off unless asked for."
  }

  assert {
    condition     = output.redis_port == 6379
    error_message = "The replication group listens on 6379 unless told otherwise."
  }

  assert {
    condition     = time_sleep.wait_30_seconds.create_duration == "20s" && time_sleep.wait_30_seconds.destroy_duration == "40s"
    error_message = "The pause between the user group and its associations is 20s on create and 40s on destroy."
  }
}

run "log_delivery_off_and_an_empty_allow_list" {
  command = plan

  module {
    source = "./modules/redis"
  }

  variables {
    aws_region              = "us-east-1"
    environment             = "production"
    product_name            = "alethia-nl"
    redis_name              = "redis-ue1-production-alethia-nl"
    redis_user_name         = "redis-ue1-production-alethia-nl"
    redis_user_group_name   = "ue1-production-alethia-nl"
    redis_default_user_id   = "restricted-production-default-user"
    vpc_id                  = "vpc-0123456789abcdef0"
    subnet_ids              = ["subnet-0123456789abcdef0", "subnet-0123456789abcdef1"]
    allowed_cidr_blocks     = []
    cloudwatch_logs_enabled = false
  }

  assert {
    condition     = length(aws_cloudwatch_log_group.redis) == 0
    error_message = "cloudwatch_logs_enabled = false must create no log group."
  }

  assert {
    condition     = length(aws_security_group.redis_cluster_sg.ingress) == 0
    error_message = "With no allowed CIDR range and no allowed security group the security group admits nothing."
  }
}

run "tenants_get_an_iam_authenticated_user_and_a_connect_policy" {
  command = plan

  module {
    source = "./modules/redis"
  }

  variables {
    aws_region                = "us-east-1"
    environment               = "production"
    product_name              = "alethia-nl"
    redis_name                = "redis-ue1-production-alethia-nl"
    redis_user_name           = "redis-ue1-production-alethia-nl"
    redis_user_group_name     = "ue1-production-alethia-nl"
    redis_default_user_id     = "restricted-production-default-user"
    vpc_id                    = "vpc-0123456789abcdef0"
    subnet_ids                = ["subnet-0123456789abcdef0", "subnet-0123456789abcdef1"]
    allowed_cidr_blocks       = []
    aws_existing_default_user = true
    redis_tenants = {
      tenant-a = { access_string = "on ~a:* +@read", role_name = "tenant-a-role" }
      tenant-b = { access_string = "on ~b:* +@all", role_name = "tenant-b-role" }
    }
  }

  assert {
    condition     = toset(keys(aws_elasticache_user.iam_tenants)) == toset(["tenant-a", "tenant-b"])
    error_message = "Each tenant gets its own cache user, keyed by tenant."
  }

  assert {
    condition = alltrue([
      aws_elasticache_user.iam_tenants["tenant-a"].user_id == "tenant-a",
      aws_elasticache_user.iam_tenants["tenant-a"].user_name == "tenant-a",
      aws_elasticache_user.iam_tenants["tenant-a"].engine == "redis",
      aws_elasticache_user.iam_tenants["tenant-a"].access_string == "on ~a:* +@read",
      aws_elasticache_user.iam_tenants["tenant-a"].authentication_mode[0].type == "iam",
    ])
    error_message = "A tenant's user is named after the tenant, carries the tenant's access string and authenticates through IAM, not a password."
  }

  assert {
    condition     = toset(keys(aws_iam_policy.redis_authnz_policies)) == toset(["tenant-a", "tenant-b"]) && toset(keys(aws_iam_role_policy_attachment.redis_attach_to_tenant)) == toset(["tenant-a", "tenant-b"])
    error_message = "Each tenant gets a connect policy and an attachment to its role."
  }

  assert {
    condition     = aws_iam_role_policy_attachment.redis_attach_to_tenant["tenant-a"].role == "tenant-a-role" && aws_iam_role_policy_attachment.redis_attach_to_tenant["tenant-b"].role == "tenant-b-role"
    error_message = "A tenant's policy is attached to that tenant's role."
  }

  assert {
    condition     = toset(keys(aws_elasticache_user_group_association.redis_associate_users_to_tenants_group)) == toset(["tenant-a", "tenant-b"])
    error_message = "Each tenant's user is added to the user group."
  }

  assert {
    condition     = toset(keys(output.redis_policy_documents_for_tenants)) == toset(["tenant-a", "tenant-b"])
    error_message = "The module exports one policy document per tenant."
  }

  # An existing default user is referenced by id, not created.
  assert {
    condition     = length(aws_elasticache_user.default_user) == 0 && aws_elasticache_user_group.redis_tenants.user_ids == toset(["restricted-production-default-user"])
    error_message = "aws_existing_default_user = true must create no default user and still place the given id in the user group."
  }
}

################################################################################
# Through the root
################################################################################

run "the_root_exports_the_redis_endpoints" {
  command = plan

  variables {
    create_elasticache_redis = true
    provision_vpc            = false
    vpc_id                   = "vpc-0123456789abcdef0"
    vpc_private_subnet_ids   = ["subnet-0123456789abcdef0", "subnet-0123456789abcdef1", "subnet-0123456789abcdef2"]
  }

  assert {
    condition     = length(module.elasticache) == 1 && length(module.valey) == 0
    error_message = "create_elasticache_redis builds the replication group and not the serverless cache."
  }

  assert {
    condition     = output.redis_primary_endpoint_address == module.elasticache[0].redis_primary_endpoint_address && output.redis_primary_endpoint_address != null
    error_message = "redis_primary_endpoint_address is the module's primary endpoint."
  }

  assert {
    condition     = output.redis_reader_endpoint_address == module.elasticache[0].redis_reader_endpoint_address && output.redis_reader_endpoint_address != null
    error_message = "redis_reader_endpoint_address is the module's reader endpoint."
  }

  assert {
    condition     = module.elasticache[0].redis_security_group_name == "ue1-production-alethia-nl-redis-cluster"
    error_message = "The root's region, environment and project must reach the module's names. Got ${module.elasticache[0].redis_security_group_name}."
  }

  assert {
    condition     = module.elasticache[0].redis_port == 6379
    error_message = "The root builds the replication group on the default port."
  }
}
