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

################################################################################
# What is fixed when the resources are created
################################################################################

# The module with the inputs the root passes by default (cluster mode and CloudWatch delivery off,
# the console's engine and node type). Every value pinned here is part of a deployed name or an
# attribute that cannot change in place, or a text whose change shows as a diff on every cache.
# The replication group's own arguments are read from `local.redis_upstream_inputs`, the one map
# the upstream module call is fed from.
run "the_root_default_call_keeps_every_creation_time_value" {
  command = plan

  module {
    source = "./modules/redis"
  }

  variables {
    aws_region                 = "us-east-1"
    aws_region_code            = "ue1"
    environment                = "production"
    product_name               = "alethia-nl"
    redis_name                 = "redis-ue1-production-alethia-nl"
    redis_user_name            = "redis-ue1-production-alethia-nl"
    redis_user_group_name      = "ue1-production-alethia-nl"
    redis_default_user_id      = "restricted-production-default-user"
    aws_elasticache_user_name  = "default"
    vpc_id                     = "vpc-0123456789abcdef0"
    subnet_ids                 = ["subnet-0123456789abcdef0", "subnet-0123456789abcdef1"]
    cluster_size               = 1
    instance_type              = "cache.t3.micro"
    cluster_mode_enabled       = false
    cloudwatch_logs_enabled    = false
    automatic_failover_enabled = true
    multi_az_enabled           = true
    engine_version             = "7.1"
    family                     = "redis7"
    allowed_cidr_blocks        = ["10.0.0.0/16"]
    allowed_security_group_ids = []
    redis_tags                 = { team = "platform" }
  }

  # The upstream module's naming labels: the subnet group is `<namespace>-<environment>-<stage>-<name>`
  # and the parameter group that, a dash, and the family with dots turned into dashes.
  assert {
    condition = alltrue([
      local.redis_upstream_inputs.namespace == "alethia",
      local.redis_upstream_inputs.environment == "ue1",
      local.redis_upstream_inputs.stage == "production",
      local.redis_upstream_inputs.name == "alethia-nl",
      join("-", [local.redis_upstream_inputs.namespace, local.redis_upstream_inputs.environment, local.redis_upstream_inputs.stage, local.redis_upstream_inputs.name]) == "alethia-ue1-production-alethia-nl",
      local.redis_upstream_inputs.tags == tomap({ team = "platform" }),
    ])
    error_message = "The upstream naming labels compose the subnet group alethia-ue1-production-alethia-nl and the parameter group alethia-ue1-production-alethia-nl-redis7."
  }

  assert {
    condition = alltrue([
      local.redis_upstream_inputs.replication_group_id == "redis-ue1-production-alethia-nl",
      local.redis_upstream_inputs.description == "Redis instance ue1-production-alethia-nl",
      local.redis_upstream_inputs.port == 6379,
      local.redis_upstream_inputs.engine_version == "7.1",
      local.redis_upstream_inputs.family == "redis7",
      length(local.redis_upstream_inputs.parameter) == 0,
      local.redis_upstream_inputs.parameter_group_description == null,
      local.redis_upstream_inputs.instance_type == "cache.t3.micro",
      local.redis_upstream_inputs.cluster_size == 1,
      local.redis_upstream_inputs.cluster_mode_enabled == false,
      local.redis_upstream_inputs.multi_az_enabled == true,
      local.redis_upstream_inputs.automatic_failover_enabled == true,
    ])
    error_message = "The replication group keeps its id, description, port, engine, family and node settings."
  }

  assert {
    condition = alltrue([
      local.redis_upstream_inputs.at_rest_encryption_enabled == true,
      local.redis_upstream_inputs.kms_key_id == aws_kms_key.redis.arn,
      local.redis_upstream_inputs.transit_encryption_enabled == true,
      local.redis_upstream_inputs.vpc_id == "vpc-0123456789abcdef0",
      local.redis_upstream_inputs.subnets == tolist(["subnet-0123456789abcdef0", "subnet-0123456789abcdef1"]),
      local.redis_upstream_inputs.elasticache_subnet_group_name == "",
      local.redis_upstream_inputs.create_security_group == false,
      tolist(local.redis_upstream_inputs.associated_security_group_ids) == tolist([aws_security_group.redis_cluster_sg.id]),
      tolist(local.redis_upstream_inputs.user_group_ids) == tolist([aws_elasticache_user_group.redis_tenants.user_group_id]),
      local.redis_upstream_inputs.apply_immediately == true,
      local.redis_upstream_inputs.snapshot_retention_limit == 0,
      length(local.log_delivery) == 0,
    ])
    error_message = "The replication group is encrypted at rest with the cache key and in transit, sits behind only the module's security group in the created subnet group, holds the module's user group, keeps no snapshots and, with CloudWatch off, delivers no logs."
  }

  assert {
    condition = alltrue([
      aws_security_group.redis_cluster_sg.name == "ue1-production-alethia-nl-redis-cluster",
      aws_security_group.redis_cluster_sg.description == "Rules for Elasticache Redis cluster",
      length(aws_security_group.redis_cluster_sg.ingress) == 1,
      one(aws_security_group.redis_cluster_sg.ingress[*].description) == "Allows communication with Redis hosts via CIDRs blocks",
    ])
    error_message = "The security group keeps its name, its description (a different one replaces the group) and the range rule's description."
  }

  assert {
    condition = alltrue([
      aws_kms_key.redis.description == "Elasticache Redis cluster encryption key",
      aws_kms_key.redis_secrets_kms_key.description == "KMS key to be used to encrypt the Additional redis user secrets",
      jsondecode(aws_kms_key.redis_secrets_kms_key.policy).Statement[0].Sid == "Full Access for root account",
    ])
    error_message = "The two keys keep their descriptions and the secret key's statement id."
  }

  assert {
    condition = alltrue([
      aws_elasticache_user.default_user[0].user_id == "restricted-production-default-user",
      aws_elasticache_user.default_user[0].user_name == "default",
      aws_elasticache_user.redis_password_user.user_id == "redis-ue1-production-alethia-nl",
      aws_elasticache_user.redis_password_user.user_name == "redis-ue1-production-alethia-nl",
      aws_elasticache_user.redis_password_user.access_string == "on ~* +@all",
      aws_elasticache_user_group.redis_tenants.user_group_id == "ue1-production-alethia-nl",
      aws_elasticache_user_group_association.redis_associate_password_user_to_group.user_group_id == "ue1-production-alethia-nl",
      aws_elasticache_user_group_association.redis_associate_password_user_to_group.user_id == "redis-ue1-production-alethia-nl",
    ])
    error_message = "The users, the user group and the association keep their ids and names."
  }

  assert {
    condition = alltrue([
      random_password.redis_special_password.length == 20,
      random_password.redis_special_password.special == true,
      random_password.redis_special_password.override_special == "!&#^<>-",
      random_password.redis_special_password.keepers == null,
    ])
    error_message = "The password keeps its generation settings; any change would generate a new password."
  }

  assert {
    condition = alltrue([
      output.redis_secret_name == "redis-ue1-production-alethia-nl",
      toset(keys(module.redis_additional_secrets.secret_arns)) == toset(["redis-ue1-production-alethia-nl"]),
      output.redis_secret_arn == module.redis_additional_secrets.secret_arns["redis-ue1-production-alethia-nl"],
      output.redis_user_name == "redis-ue1-production-alethia-nl",
    ])
    error_message = "The secret keeps its name, and the module reports where the credentials are."
  }
}

run "cloudwatch_delivery_sends_both_logs_to_the_log_group" {
  command = plan

  module {
    source = "./modules/redis"
  }

  variables {
    aws_region            = "us-east-1"
    environment           = "production"
    product_name          = "alethia-nl"
    redis_name            = "redis-ue1-production-alethia-nl"
    redis_user_name       = "redis-ue1-production-alethia-nl"
    redis_user_group_name = "ue1-production-alethia-nl"
    redis_default_user_id = "restricted-production-default-user"
    vpc_id                = "vpc-0123456789abcdef0"
    subnet_ids            = ["subnet-0123456789abcdef0"]
    allowed_cidr_blocks   = []
    log_format            = "json"
  }

  assert {
    condition     = aws_cloudwatch_log_group.redis[0].retention_in_days == 0
    error_message = "The log group keeps its events until a retention is given."
  }

  assert {
    condition = alltrue([
      length(local.log_delivery) == 2,
      toset([for entry in local.log_delivery : entry.log_type]) == toset(["slow-log", "engine-log"]),
      alltrue([for entry in local.log_delivery : entry.destination == "/aws/redis/redis-ue1-production-alethia-nl" && entry.destination_type == "cloudwatch-logs" && entry.log_format == "json"]),
    ])
    error_message = "The slow log and the engine log go to the log group in the chosen format."
  }
}

run "firehose_delivery_writes_to_the_bucket" {
  command = plan

  module {
    source = "./modules/redis"
  }

  override_data {
    target = data.aws_s3_bucket.engine_logs
    values = {
      arn = "arn:aws:s3:::engine-logs"
    }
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
    subnet_ids              = ["subnet-0123456789abcdef0"]
    allowed_cidr_blocks     = []
    cloudwatch_logs_enabled = false
    firehose_logs_enabled   = true
    s3_logs_enabled         = true
    s3_log_bucket_name      = "engine-logs"
  }

  assert {
    condition = alltrue([
      aws_iam_role.firehose_role[0].name == "role-ue1-production-alethia-nl",
      aws_iam_policy.s3_firehose_policy[0].name == "policy-firehose-s3-ue1-production-alethia-nl",
      aws_iam_policy.s3_firehose_policy[0].description == "Policy to allow kinesis firehose to write to destination s3 bucket for redis cluster redis-ue1-production-alethia-nl",
      length(aws_iam_role_policy_attachment.attach_s3_policy_to_firehose_role) == 1,
      data.aws_iam_policy_document.firehose_s3_policy[0].statement[0].sid == "AllowBucketSync",
    ])
    error_message = "The Firehose role and its S3 policy keep their names and description."
  }

  assert {
    condition = alltrue([
      aws_kinesis_firehose_delivery_stream.redis[0].name == "firehose-ue1-production-alethia-nl",
      aws_kinesis_firehose_delivery_stream.redis[0].destination == "extended_s3",
      aws_kinesis_firehose_delivery_stream.redis[0].extended_s3_configuration[0].bucket_arn == "arn:aws:s3:::engine-logs",
      aws_kinesis_firehose_delivery_stream.redis[0].extended_s3_configuration[0].prefix == "elasticachelogs/AWSLogs/270587882865/RedisLogs/us-east-1/",
    ])
    error_message = "The stream writes to the bucket under the derived prefix."
  }

  assert {
    condition = alltrue([
      length(local.log_delivery) == 2,
      alltrue([for entry in local.log_delivery : entry.destination == "firehose-ue1-production-alethia-nl" && entry.destination_type == "kinesis-firehose"]),
      length(aws_cloudwatch_log_group.redis) == 0,
    ])
    error_message = "With CloudWatch off both logs go to the stream."
  }
}

run "a_caller_delivery_list_replaces_the_built_in_entries" {
  command = plan

  module {
    source = "./modules/redis"
  }

  variables {
    aws_region            = "us-east-1"
    environment           = "production"
    product_name          = "alethia-nl"
    redis_name            = "redis-ue1-production-alethia-nl"
    redis_user_name       = "redis-ue1-production-alethia-nl"
    redis_user_group_name = "ue1-production-alethia-nl"
    redis_default_user_id = "restricted-production-default-user"
    vpc_id                = "vpc-0123456789abcdef0"
    subnet_ids            = ["subnet-0123456789abcdef0"]
    allowed_cidr_blocks   = []
    log_delivery_configuration = [
      { destination = "own-group", destination_type = "cloudwatch-logs", log_format = "text", log_type = "slow-log" },
    ]
  }

  assert {
    condition     = length(local.log_delivery) == 1 && local.log_delivery[0].destination == "own-group"
    error_message = "A non-empty log_delivery_configuration is passed as it is, in place of the module's entries."
  }
}

run "tenant_policies_keep_their_names_and_statement_id" {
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
    subnet_ids                = ["subnet-0123456789abcdef0"]
    allowed_cidr_blocks       = []
    aws_existing_default_user = true
    redis_tenants = {
      tenant-a = { access_string = "on ~a:* +@read", role_name = "tenant-a-role" }
    }
  }

  assert {
    condition = alltrue([
      aws_iam_policy.redis_authnz_policies["tenant-a"].name == "redis-ue1-production-alethia-nl-tenant-tenant-a-policy",
      aws_iam_policy.redis_authnz_policies["tenant-a"].description == "Policy for Redis tenant tenant-a in cluster redis-ue1-production-alethia-nl",
      data.aws_iam_policy_document.redis_authnz_policy_documents["tenant-a"].statement[0].sid == "RedisTenantPolicySidHash${substr(sha256("redis-ue1-production-alethia-nl-tenant-a"), 0, 5)}",
      data.aws_iam_policy_document.redis_authnz_policy_documents["tenant-a"].statement[0].actions == toset(["elasticache:Connect"]),
    ])
    error_message = "A tenant policy keeps its name, description and statement id, and allows only elasticache:Connect."
  }

  assert {
    condition     = toset(keys(output.redis_policy_documents_for_tenants)) == toset(["tenant-a"])
    error_message = "The module exports one policy document per tenant."
  }
}

################################################################################
# Refused at plan time
################################################################################

run "firehose_delivery_without_s3_is_refused" {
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
    subnet_ids              = ["subnet-0123456789abcdef0"]
    allowed_cidr_blocks     = []
    cloudwatch_logs_enabled = false
    firehose_logs_enabled   = true
  }

  expect_failures = [aws_iam_role.firehose_role]
}

run "s3_delivery_without_firehose_is_refused" {
  command = plan

  module {
    source = "./modules/redis"
  }

  override_data {
    target = data.aws_s3_bucket.engine_logs
    values = {
      arn = "arn:aws:s3:::engine-logs"
    }
  }

  variables {
    aws_region            = "us-east-1"
    environment           = "production"
    product_name          = "alethia-nl"
    redis_name            = "redis-ue1-production-alethia-nl"
    redis_user_name       = "redis-ue1-production-alethia-nl"
    redis_user_group_name = "ue1-production-alethia-nl"
    redis_default_user_id = "restricted-production-default-user"
    vpc_id                = "vpc-0123456789abcdef0"
    subnet_ids            = ["subnet-0123456789abcdef0"]
    allowed_cidr_blocks   = []
    s3_logs_enabled       = true
    s3_log_bucket_name    = "engine-logs"
  }

  expect_failures = [aws_iam_policy.s3_firehose_policy]
}

run "a_created_default_user_must_be_named_default" {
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
    redis_default_user_id     = "restricted-production-admin-user"
    aws_elasticache_user_name = "admin"
    vpc_id                    = "vpc-0123456789abcdef0"
    subnet_ids                = ["subnet-0123456789abcdef0"]
    allowed_cidr_blocks       = []
  }

  expect_failures = [aws_elasticache_user.default_user]
}

run "no_subnets_and_no_subnet_group_is_refused" {
  command = plan

  module {
    source = "./modules/redis"
  }

  variables {
    aws_region            = "us-east-1"
    environment           = "production"
    product_name          = "alethia-nl"
    redis_name            = "redis-ue1-production-alethia-nl"
    redis_user_name       = "redis-ue1-production-alethia-nl"
    redis_user_group_name = "ue1-production-alethia-nl"
    redis_default_user_id = "restricted-production-default-user"
    vpc_id                = "vpc-0123456789abcdef0"
    allowed_cidr_blocks   = []
  }

  expect_failures = [aws_security_group.redis_cluster_sg]
}

run "a_region_without_a_code_is_refused" {
  command = plan

  module {
    source = "./modules/redis"
  }

  variables {
    aws_region            = "eu-south-2"
    environment           = "production"
    product_name          = "alethia-nl"
    redis_name            = "redis-xx1-production-alethia-nl"
    redis_user_name       = "redis-xx1-production-alethia-nl"
    redis_user_group_name = "xx1-production-alethia-nl"
    redis_default_user_id = "restricted-production-default-user"
    vpc_id                = "vpc-0123456789abcdef0"
    subnet_ids            = ["subnet-0123456789abcdef0"]
    allowed_cidr_blocks   = []
  }

  expect_failures = [aws_security_group.redis_cluster_sg]
}

run "module_inputs_outside_their_allowed_values_are_refused" {
  command = plan

  module {
    source = "./modules/redis"
  }

  variables {
    aws_region                             = "us-east-1"
    environment                            = "production"
    product_name                           = "alethia-nl"
    redis_name                             = "redis-ue1-production-alethia-nl-and-far-too-long"
    redis_user_name                        = "redis--double"
    redis_user_group_name                  = "1-starts-with-a-digit"
    redis_default_user_id                  = "ends-with-a-hyphen-"
    vpc_id                                 = "vpc-0123456789abcdef0"
    subnet_ids                             = ["subnet-0123456789abcdef0", "subnet-0123456789abcdef0"]
    allowed_cidr_blocks                    = ["10.0.0.0"]
    allowed_security_group_ids             = ["not-a-group"]
    instance_type                          = "t3.micro"
    port                                   = 70000
    cluster_size                           = 0
    log_format                             = "xml"
    cloudwatch_log_group_retention_in_days = 10
    snapshot_retention_limit               = 36
    redis_tenants = {
      "tenant_a" = { access_string = " ", role_name = "" }
    }
  }

  expect_failures = [
    var.redis_name,
    var.redis_user_name,
    var.redis_user_group_name,
    var.redis_default_user_id,
    var.subnet_ids,
    var.allowed_cidr_blocks,
    var.allowed_security_group_ids,
    var.instance_type,
    var.port,
    var.cluster_size,
    var.log_format,
    var.cloudwatch_log_group_retention_in_days,
    var.snapshot_retention_limit,
    var.redis_tenants,
  ]
}

run "the_root_passes_its_region_code_and_reports_the_credentials" {
  command = plan

  variables {
    create_elasticache_redis = true
    provision_vpc            = false
    vpc_id                   = "vpc-0123456789abcdef0"
    vpc_private_subnet_ids   = ["subnet-0123456789abcdef0", "subnet-0123456789abcdef1"]
  }

  assert {
    condition = alltrue([
      module.elasticache[0].redis_security_group_name == "ue1-production-alethia-nl-redis-cluster",
      module.elasticache[0].redis_replication_group_cluster_name != null,
      module.elasticache[0].redis_secret_name == local.aws_redis_user_name,
      module.elasticache[0].redis_user_name == local.aws_redis_user_name,
      module.elasticache[0].redis_secret_arn != null,
    ])
    error_message = "Through the root the names follow the root's derivation and the credential secret is reported."
  }
}

# The VPC's range is added to the caller's Redis CIDRs. On an existing VPC with no vpc_cidr there
# is no range to add, and no empty entry may reach the security group rules.
run "the_root_adds_the_vpc_range_to_the_redis_cidrs" {
  command = plan

  variables {
    redis_allowed_cidr_blocks = ["10.1.0.0/16"]
  }

  assert {
    condition     = jsonencode(local.redis_allowed_cidr_blocks) == jsonencode(["10.1.0.0/16", "10.0.0.0/16"])
    error_message = "With a managed VPC the Redis CIDRs are the caller's, then the VPC's range."
  }
}

run "the_root_adds_no_empty_cidr_on_an_existing_vpc" {
  command = plan

  variables {
    provision_vpc             = false
    vpc_cidr                  = ""
    vpc_id                    = "vpc-0123456789abcdef0"
    vpc_private_subnet_ids    = ["subnet-0aaaaaaaaaaaaaaaa", "subnet-0bbbbbbbbbbbbbbbb"]
    vpc_public_subnet_ids     = ["subnet-0cccccccccccccccc", "subnet-0dddddddddddddddd"]
    redis_allowed_cidr_blocks = ["10.1.0.0/16"]
  }

  assert {
    condition     = jsonencode(local.redis_allowed_cidr_blocks) == jsonencode(["10.1.0.0/16"])
    error_message = "With no vpc_cidr the Redis CIDRs are the caller's alone, with no empty entry."
  }
}
