# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# The observable contract of modules/valkey: the security group in front of the serverless cache,
# the optional user, user group and credential secret, the three endpoint outputs, and the two root
# outputs that read them. The module has no other suite.
#
# The cache itself is created inside an upstream module, and a test can read a module's outputs but
# not its resources. So the cache's endpoints and engine version are asserted (upstream outputs);
# its name, usage limits, snapshot time, subnets and the user group it is given are inputs to that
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

run "security_group_user_and_secret" {
  command = plan

  module {
    source = "./modules/valkey"
  }

  variables {
    aws_region                       = "us-east-1"
    environment                      = "production"
    product_name                     = "alethia-nl"
    vpc_id                           = "vpc-0123456789abcdef0"
    subnet_ids                       = ["subnet-0123456789abcdef0", "subnet-0123456789abcdef1"]
    redis_allowed_security_group_ids = ["sg-0123456789abcdef0", "sg-0123456789abcdef1"]
  }

  # Network.
  assert {
    condition     = aws_security_group.valkey_sg.name == "valkey-serverless-sg" && aws_security_group.valkey_sg.vpc_id == var.vpc_id
    error_message = "The cache's security group has the fixed name 'valkey-serverless-sg' and lives in the given VPC."
  }

  assert {
    condition     = length(aws_security_group.valkey_sg.ingress) == 1
    error_message = "The security group has exactly one ingress rule."
  }

  assert {
    condition = alltrue([
      one(aws_security_group.valkey_sg.ingress).from_port == 6379,
      one(aws_security_group.valkey_sg.ingress).to_port == 6379,
      one(aws_security_group.valkey_sg.ingress).protocol == "tcp",
      one(aws_security_group.valkey_sg.ingress).security_groups == toset(["sg-0123456789abcdef0", "sg-0123456789abcdef1"]),
      length(coalesce(one(aws_security_group.valkey_sg.ingress).cidr_blocks, [])) == 0,
      length(coalesce(one(aws_security_group.valkey_sg.ingress).ipv6_cidr_blocks, [])) == 0,
    ])
    error_message = "Ingress is TCP 6379 from the allowed security groups only, and from no CIDR range."
  }

  # Authentication.
  assert {
    condition = alltrue([
      length(aws_elasticache_user.valkey_user) == 1,
      aws_elasticache_user.valkey_user[0].user_id == "ue1-production-alethia-nl-valkey-user",
      aws_elasticache_user.valkey_user[0].user_name == "ue1-production-alethia-nl-valkey-user",
      aws_elasticache_user.valkey_user[0].engine == "valkey",
      aws_elasticache_user.valkey_user[0].access_string == "on ~* +@all",
    ])
    error_message = "The cache user is '<region short>-<environment>-<product>-valkey-user', for the valkey engine, with full access."
  }

  assert {
    condition     = nonsensitive(aws_elasticache_user.valkey_user[0].passwords == toset([random_password.valkey_special_password[0].result]))
    error_message = "The user authenticates with the one generated password."
  }

  assert {
    condition = alltrue([
      random_password.valkey_special_password[0].length == 20,
      random_password.valkey_special_password[0].special == true,
      random_password.valkey_special_password[0].override_special == "!&#^<>-",
    ])
    error_message = "The password is 20 characters and draws its special characters from the set ElastiCache accepts."
  }

  assert {
    condition = alltrue([
      length(aws_elasticache_user_group.valkey_users) == 1,
      aws_elasticache_user_group.valkey_users[0].user_group_id == "ue1-production-alethia-nl-valkey-grp",
      aws_elasticache_user_group.valkey_users[0].engine == "valkey",
      aws_elasticache_user_group.valkey_users[0].user_ids == toset(["ue1-production-alethia-nl-valkey-user"]),
    ])
    error_message = "The user group is '<region short>-<environment>-<product>-valkey-grp' and holds the one user."
  }

  assert {
    condition     = length(module.valkey_additional_secrets) == 1 && toset(keys(module.valkey_additional_secrets[0].secret_arns)) == toset(["ue1-production-alethia-nl-valkey-user"])
    error_message = "The credentials are stored in one secret, named after the user."
  }

  # Endpoints.
  assert {
    condition = alltrue([
      output.valkey_primary_endpoint_address == "primary.valkey.mock",
      output.valkey_reader_endpoint_address == "reader.valkey.mock",
      output.valkey_port == 6379,
    ])
    error_message = "The endpoint outputs project the address and port out of the upstream module's endpoint blocks."
  }

  assert {
    condition     = module.elasticache_serverless_valkey.serverless_cache_major_engine_version == "7"
    error_message = "The cache's major engine version defaults to 7."
  }
}

run "without_a_user_the_cache_has_no_user_group_or_secret" {
  command = plan

  module {
    source = "./modules/valkey"
  }

  variables {
    aws_region                       = "us-east-1"
    environment                      = "production"
    product_name                     = "alethia-nl"
    vpc_id                           = "vpc-0123456789abcdef0"
    subnet_ids                       = ["subnet-0123456789abcdef0", "subnet-0123456789abcdef1"]
    redis_allowed_security_group_ids = []
    create_valkey_user_and_secret    = false
    engine_version                   = "8"
  }

  assert {
    condition = alltrue([
      length(aws_elasticache_user.valkey_user) == 0,
      length(aws_elasticache_user_group.valkey_users) == 0,
      length(random_password.valkey_special_password) == 0,
      length(module.valkey_additional_secrets) == 0,
    ])
    error_message = "create_valkey_user_and_secret = false must create no user, group, password or secret."
  }

  assert {
    condition     = module.elasticache_serverless_valkey.serverless_cache_major_engine_version == "8"
    error_message = "engine_version must reach the cache as its major engine version."
  }

  assert {
    condition     = length(one(aws_security_group.valkey_sg.ingress).security_groups) == 0
    error_message = "With no allowed security group the ingress rule admits nothing."
  }
}

################################################################################
# Through the root
################################################################################

run "the_root_exports_no_cache_endpoint_without_a_cache" {
  command = plan

  assert {
    condition     = length(module.valey) == 0 && length(module.elasticache) == 0
    error_message = "Neither cache engine is built unless asked for."
  }

  assert {
    condition     = output.redis_primary_endpoint_address == null && output.redis_reader_endpoint_address == null
    error_message = "With no cache both endpoint outputs are null."
  }
}

run "the_root_exports_the_valkey_endpoints_under_the_shared_names" {
  command = plan

  variables {
    create_elasticache_valkey = true
    provision_vpc             = false
    vpc_id                    = "vpc-0123456789abcdef0"
    vpc_private_subnet_ids    = ["subnet-0123456789abcdef0", "subnet-0123456789abcdef1", "subnet-0123456789abcdef2"]
  }

  assert {
    condition     = length(module.valey) == 1 && length(module.elasticache) == 0
    error_message = "create_elasticache_valkey builds the serverless cache and not the replication group."
  }

  assert {
    condition     = output.redis_primary_endpoint_address == "primary.valkey.mock"
    error_message = "A consumer reads the cache endpoint from redis_primary_endpoint_address whichever engine backs it."
  }

  assert {
    condition     = output.redis_reader_endpoint_address == "reader.valkey.mock"
    error_message = "The reader endpoint is exported under the shared name too."
  }
}

################################################################################
# Outputs, overrides and plan-time checks of the module
################################################################################

run "the_module_reports_where_the_credentials_are" {
  command = plan

  module {
    source = "./modules/valkey"
  }

  variables {
    aws_region                       = "us-east-1"
    environment                      = "production"
    product_name                     = "alethia-nl"
    vpc_id                           = "vpc-0123456789abcdef0"
    subnet_ids                       = ["subnet-0123456789abcdef0", "subnet-0123456789abcdef1"]
    redis_allowed_security_group_ids = ["sg-0123456789abcdef0"]
  }

  assert {
    condition = alltrue([
      output.user_name == "ue1-production-alethia-nl-valkey-user",
      output.user_group_id == "ue1-production-alethia-nl-valkey-grp",
      output.secret_name == "ue1-production-alethia-nl-valkey-user",
    ])
    error_message = "The module reports the user, its group and the secret that holds the credentials."
  }
}

run "without_a_user_the_credential_outputs_are_null" {
  command = plan

  module {
    source = "./modules/valkey"
  }

  variables {
    aws_region                       = "us-east-1"
    environment                      = "production"
    product_name                     = "alethia-nl"
    vpc_id                           = "vpc-0123456789abcdef0"
    subnet_ids                       = ["subnet-0123456789abcdef0", "subnet-0123456789abcdef1"]
    redis_allowed_security_group_ids = []
    create_valkey_user_and_secret    = false
  }

  assert {
    condition     = output.user_name == null && output.user_group_id == null && output.secret_name == null && output.secret_arn == null
    error_message = "With no user there is no user, group or secret to report."
  }
}

run "the_security_group_name_and_access_string_can_be_set" {
  command = plan

  module {
    source = "./modules/valkey"
  }

  variables {
    aws_region                       = "us-east-1"
    environment                      = "staging"
    product_name                     = "alethia-nl"
    vpc_id                           = "vpc-0123456789abcdef0"
    subnet_ids                       = ["subnet-0123456789abcdef0", "subnet-0123456789abcdef1"]
    redis_allowed_security_group_ids = []
    security_group_name              = "ue1-staging-alethia-nl-valkey-sg"
    user_access_string               = "on ~app:* +@read +@write"
  }

  assert {
    condition     = aws_security_group.valkey_sg.name == "ue1-staging-alethia-nl-valkey-sg" && aws_security_group.valkey_sg.tags["Name"] == "ue1-staging-alethia-nl-valkey-sg"
    error_message = "security_group_name names the group and its Name tag, so two caches can share a VPC."
  }

  assert {
    condition     = aws_elasticache_user.valkey_user[0].access_string == "on ~app:* +@read +@write"
    error_message = "user_access_string reaches the cache user."
  }
}

# A cache name, user id or user group id over 40 characters is cut to 32 and given "-" and 7 hex
# characters of the full name's sha256 (locals.tf). These were refused at plan before, so no such name
# exists. The digests are literals computed outside tofu.
run "names_over_40_characters_are_shortened" {
  command = plan

  module {
    source = "./modules/valkey"
  }

  variables {
    aws_region                       = "us-east-1"
    environment                      = "production"
    product_name                     = "a-product-name-that-is-too-long"
    vpc_id                           = "vpc-0123456789abcdef0"
    subnet_ids                       = ["subnet-0123456789abcdef0"]
    redis_allowed_security_group_ids = []
  }

  assert {
    condition = alltrue([
      local.cache_name == "ue1-production-a-product-name-th-d459145",
      aws_elasticache_user.valkey_user[0].user_id == "ue1-production-a-product-name-th-2e50b45",
      aws_elasticache_user.valkey_user[0].user_name == "ue1-production-a-product-name-th-2e50b45",
      aws_elasticache_user_group.valkey_users[0].user_group_id == "ue1-production-a-product-name-th-ef7fbb1",
      output.user_name == "ue1-production-a-product-name-th-2e50b45",
    ])
    error_message = "Over-long names must be cut to 32 with a 7-character digest of the full name."
  }

  assert {
    condition     = aws_security_group.valkey_sg.name == "valkey-serverless-sg" && local.name_stem == "ue1-production-a-product-name-that-is-too-long"
    error_message = "The security group name and the name stem (the cache's NamePrefix tag) are not shortened."
  }
}

# Each name is judged on its own: here the cache name (36) and the user group id (40) fit and are
# unchanged, and only the user id (41) is shortened.
run "only_the_name_over_40_is_shortened" {
  command = plan

  module {
    source = "./modules/valkey"
  }

  variables {
    aws_region                       = "us-east-1"
    environment                      = "production"
    product_name                     = "alethia-nl2345"
    vpc_id                           = "vpc-0123456789abcdef0"
    subnet_ids                       = ["subnet-0123456789abcdef0"]
    redis_allowed_security_group_ids = []
  }

  assert {
    condition = alltrue([
      local.cache_name == "ue1-production-alethia-nl2345-valkey",
      aws_elasticache_user_group.valkey_users[0].user_group_id == "ue1-production-alethia-nl2345-valkey-grp",
      aws_elasticache_user.valkey_user[0].user_id == "ue1-production-alethia-nl2345-va-20f3d89",
    ])
    error_message = "A name that fits 40 must be used as it is; only the over-long user id is shortened."
  }
}

# Today's default names, as every existing cache has them.
run "names_that_fit_are_unchanged" {
  command = plan

  module {
    source = "./modules/valkey"
  }

  variables {
    aws_region                       = "us-east-1"
    environment                      = "production"
    product_name                     = "alethia-nl"
    vpc_id                           = "vpc-0123456789abcdef0"
    subnet_ids                       = ["subnet-0123456789abcdef0"]
    redis_allowed_security_group_ids = []
  }

  assert {
    condition = alltrue([
      local.cache_name == "ue1-production-alethia-nl-valkey",
      aws_elasticache_user.valkey_user[0].user_id == "ue1-production-alethia-nl-valkey-user",
      aws_elasticache_user_group.valkey_users[0].user_group_id == "ue1-production-alethia-nl-valkey-grp",
    ])
    error_message = "Names that fit must keep the form <stem>-valkey, <stem>-valkey-user and <stem>-valkey-grp."
  }
}

run "a_region_without_a_code_is_refused" {
  command = plan

  module {
    source = "./modules/valkey"
  }

  variables {
    aws_region                       = "ap-southeast-7"
    environment                      = "production"
    product_name                     = "alethia-nl"
    vpc_id                           = "vpc-0123456789abcdef0"
    subnet_ids                       = ["subnet-0123456789abcdef0"]
    redis_allowed_security_group_ids = []
    create_valkey_user_and_secret    = false
  }

  expect_failures = [aws_security_group.valkey_sg]
}

run "a_caller_region_code_names_the_user" {
  command = plan

  module {
    source = "./modules/valkey"
  }

  variables {
    aws_region                       = "ap-southeast-7"
    aws_region_code                  = "as7"
    environment                      = "production"
    product_name                     = "alethia-nl"
    vpc_id                           = "vpc-0123456789abcdef0"
    subnet_ids                       = ["subnet-0123456789abcdef0"]
    redis_allowed_security_group_ids = []
  }

  assert {
    condition     = output.user_name == "as7-production-alethia-nl-valkey-user"
    error_message = "aws_region_code replaces the table lookup in every deployed name."
  }
}

run "module_inputs_outside_their_allowed_values_are_refused" {
  command = plan

  module {
    source = "./modules/valkey"
  }

  variables {
    aws_region                       = "us-east-1"
    environment                      = "production"
    product_name                     = "alethia-nl"
    vpc_id                           = "vpc-0123456789abcdef0"
    subnet_ids                       = []
    redis_allowed_security_group_ids = ["not-a-group"]
    engine_version                   = "7.2"
    snapshot_time                    = "5:00"
    snapshot_retention_limit         = 36
    secret_recovery_window_in_days   = 3
  }

  expect_failures = [
    var.subnet_ids,
    var.redis_allowed_security_group_ids,
    var.engine_version,
    var.snapshot_time,
    var.snapshot_retention_limit,
    var.secret_recovery_window_in_days,
  ]
}
