# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# The observable contract of modules/awssm-passgen: the Secrets Manager secrets it creates for
# `custom_secrets`, how each one's value is chosen, and the three maps the root exports from it.
#
# The module has no other suite. Runs that load it on its own read the planned resources; the runs
# at the end read the root's outputs, which is what the runner harvests.
#
# A generated password's value is the random provider's and is mock noise here. What is asserted is
# WHICH source a secret's value comes from: an explicit value, the manual placeholder, or a
# generated password.

mock_provider "aws" {
  mock_data "aws_iam_policy_document" {
    defaults = {
      json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}"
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

run "a_generated_secret" {
  command = plan

  module {
    source = "./modules/awssm-passgen"
  }

  variables {
    secret_name_prefix = "ue1-production-alethia-nl-"
    custom_secrets = [
      { secret_name = "api-key", length = 24 },
      { secret_name = "signing", length = 40, special = true, override_special = "!#%" },
    ]
  }

  assert {
    condition     = toset(keys(aws_secretsmanager_secret.secret)) == toset(["api-key", "signing"])
    error_message = "Secrets are keyed by secret_name; that key is the state address."
  }

  assert {
    condition     = aws_secretsmanager_secret.secret["api-key"].name == "ue1-production-alethia-nl-api-key"
    error_message = "A secret is named '<prefix><secret_name><suffix>'. Got ${aws_secretsmanager_secret.secret["api-key"].name}."
  }

  assert {
    condition     = alltrue([for s in aws_secretsmanager_secret.secret : s.recovery_window_in_days == 0])
    error_message = "Secrets are created with no recovery window, so a destroy frees the name at once."
  }

  assert {
    condition     = alltrue([for s in aws_secretsmanager_secret.secret : s.kms_key_id == null])
    error_message = "Custom secrets use the account's default Secrets Manager key."
  }

  assert {
    condition = alltrue([
      random_password.password["api-key"].length == 24,
      random_password.password["api-key"].special == false,
      random_password.password["api-key"].override_special == null,
    ])
    error_message = "A secret that asks only for a length gets a password of that length with no special characters."
  }

  assert {
    condition = alltrue([
      random_password.password["signing"].length == 40,
      random_password.password["signing"].special == true,
      random_password.password["signing"].override_special == "!#%",
    ])
    error_message = "length, special and override_special must reach the generated password."
  }

  assert {
    condition     = nonsensitive(aws_secretsmanager_secret_version.version["api-key"].secret_string == random_password.password["api-key"].result)
    error_message = "A generated secret's value is its generated password."
  }

  assert {
    condition     = output.secret_names == { "api-key" = "ue1-production-alethia-nl-api-key", "signing" = "ue1-production-alethia-nl-signing" }
    error_message = "secret_names maps each secret_name to the full Secrets Manager name."
  }

  assert {
    condition     = toset(keys(output.secret_arns)) == toset(["api-key", "signing"]) && toset(keys(output.secret_versions)) == toset(["api-key", "signing"])
    error_message = "secret_arns and secret_versions carry one entry per secret, keyed by secret_name."
  }
}

run "a_suffix_is_appended_after_the_name" {
  command = plan

  module {
    source = "./modules/awssm-passgen"
  }

  variables {
    secret_name_prefix = "pre-"
    secret_name_suffix = "-post"
    custom_secrets     = [{ secret_name = "api-key", length = 24 }]
  }

  assert {
    condition     = aws_secretsmanager_secret.secret["api-key"].name == "pre-api-key-post"
    error_message = "Got ${aws_secretsmanager_secret.secret["api-key"].name}, want pre-api-key-post."
  }
}

run "a_manual_secret_gets_a_placeholder_and_no_password" {
  command = plan

  module {
    source = "./modules/awssm-passgen"
  }

  variables {
    custom_secrets = [
      { secret_name = "vendor-token", manual = true },
      { secret_name = "api-key", length = 24 },
    ]
  }

  assert {
    condition     = toset(keys(random_password.password)) == toset(["api-key"])
    error_message = "A manual secret must not generate a password."
  }

  assert {
    condition     = nonsensitive(aws_secretsmanager_secret_version.version["vendor-token"].secret_string) == "editme"
    error_message = "A manual secret is seeded with the placeholder 'editme' for an operator to replace."
  }

  assert {
    condition     = aws_secretsmanager_secret.secret["vendor-token"].name == "vendor-token"
    error_message = "With no prefix or suffix the secret is named by secret_name alone."
  }
}

run "an_explicit_value_wins_over_a_generated_one" {
  command = plan

  module {
    source = "./modules/awssm-passgen"
  }

  variables {
    custom_secrets = [
      { secret_name = "fixed", length = 24, value = "caller-supplied" },
      { secret_name = "fixed-manual", manual = true, value = "caller-supplied-too" },
    ]
  }

  assert {
    condition     = nonsensitive(aws_secretsmanager_secret_version.version["fixed"].secret_string) == "caller-supplied"
    error_message = "A secret with a value stores that value, not the generated password."
  }

  assert {
    condition     = nonsensitive(aws_secretsmanager_secret_version.version["fixed-manual"].secret_string) == "caller-supplied-too"
    error_message = "A value also wins over the manual placeholder."
  }
}

run "keepers_come_from_both_inputs_and_the_per_secret_one_wins" {
  command = plan

  module {
    source = "./modules/awssm-passgen"
  }

  variables {
    secret_keepers = {
      both     = { rotation = "from-map", origin = "map" }
      map-only = { rotation = "from-map" }
    }
    custom_secrets = [
      { secret_name = "both", length = 24, keepers = { rotation = "from-secret" } },
      { secret_name = "map-only", length = 24 },
      { secret_name = "secret-only", length = 24, keepers = { rotation = "from-secret" } },
      { secret_name = "neither", length = 24 },
    ]
  }

  assert {
    condition     = random_password.password["both"].keepers == tomap({ rotation = "from-secret", origin = "map" })
    error_message = "The two keeper sources are merged, and the per-secret attribute wins a shared key."
  }

  assert {
    condition     = random_password.password["map-only"].keepers == tomap({ rotation = "from-map" })
    error_message = "secret_keepers alone must reach the password."
  }

  assert {
    condition     = random_password.password["secret-only"].keepers == tomap({ rotation = "from-secret" })
    error_message = "The per-secret keepers attribute alone must reach the password."
  }

  assert {
    condition     = length(random_password.password["neither"].keepers) == 0
    error_message = "A secret with no keepers anywhere has an empty keeper set."
  }
}

run "no_secrets_creates_nothing" {
  command = plan

  module {
    source = "./modules/awssm-passgen"
  }

  variables {
    custom_secrets = []
  }

  assert {
    condition     = length(aws_secretsmanager_secret.secret) == 0 && length(aws_secretsmanager_secret_version.version) == 0 && length(random_password.password) == 0
    error_message = "An empty list must create no resource."
  }

  assert {
    condition     = length(output.secret_arns) == 0 && length(output.secret_names) == 0 && length(output.secret_versions) == 0
    error_message = "An empty list must report empty maps."
  }
}

run "a_password_is_generated_beside_an_explicit_value" {
  command = plan

  module {
    source = "./modules/awssm-passgen"
  }

  variables {
    custom_secrets = [
      { secret_name = "fixed", length = 24, value = "caller-supplied" },
      { secret_name = "fixed-manual", manual = true, value = "caller-supplied-too" },
    ]
  }

  # Giving a value must not remove the entry's password instance from an existing state.
  assert {
    condition     = toset(keys(random_password.password)) == toset(["fixed"])
    error_message = "An entry that is not manual keeps its generated password when it also sets a value; a manual one has none."
  }
}

run "an_empty_value_counts_as_no_value" {
  command = plan

  module {
    source = "./modules/awssm-passgen"
  }

  variables {
    custom_secrets = [
      { secret_name = "blank", length = 24, value = "" },
      { secret_name = "blank-manual", manual = true, value = "" },
    ]
  }

  assert {
    condition     = nonsensitive(aws_secretsmanager_secret_version.version["blank"].secret_string == random_password.password["blank"].result)
    error_message = "An empty value must fall through to the generated password, not store an empty secret."
  }

  assert {
    condition     = nonsensitive(aws_secretsmanager_secret_version.version["blank-manual"].secret_string) == "editme"
    error_message = "An empty value on a manual secret must fall through to the placeholder."
  }
}

run "a_generated_secret_without_a_length_is_refused_at_plan" {
  command = plan

  module {
    source = "./modules/awssm-passgen"
  }

  variables {
    custom_secrets = [
      { secret_name = "no-length" },
      { secret_name = "manual-needs-none", manual = true },
    ]
  }

  expect_failures = [var.custom_secrets]
}

run "two_secrets_cannot_share_a_name" {
  command = plan

  module {
    source = "./modules/awssm-passgen"
  }

  variables {
    custom_secrets = [
      { secret_name = "api-key", length = 24 },
      { secret_name = "api-key", length = 32 },
    ]
  }

  expect_failures = [var.custom_secrets]
}

# A manual secret is seeded once and then belongs to the operator. The version resource follows
# the one version it wrote, by id; a value an operator stores later is a newer version and is left
# alone. The module (a) seeds a constant, whatever else the entry carries, and (b) leaves the
# version's staging labels to Secrets Manager and sets no lifecycle rule. A mocked plan cannot
# replay an out-of-band edit, so this run pins (a) as a planned value and (b) against the module
# source.
run "a_manual_secret_is_seeded_once_and_then_left_to_the_operator" {
  command = plan

  module {
    source = "./modules/awssm-passgen"
  }

  variables {
    secret_name_prefix = "pre-"
    secret_keepers     = { vendor-token = { rotation = "2" } }
    custom_secrets = [
      { secret_name = "vendor-token", manual = true, length = 48, special = true, keepers = { rotation = "3" } },
    ]
  }

  assert {
    condition     = length(random_password.password) == 0 && nonsensitive(aws_secretsmanager_secret_version.version["vendor-token"].secret_string) == "editme"
    error_message = "A manual secret's seeded value must be the constant placeholder: no length, keeper or other input may change it."
  }

  assert {
    condition     = length(regexall("version_stages|ignore_changes|lifecycle", replace(file("${path.module}/main.tf"), "/(?m)#.*$/", ""))) == 0
    error_message = "modules/awssm-passgen must not set staging labels or a lifecycle rule on the secret version: the placeholder version is written once and a newer value is left alone."
  }

  # The module returns names, ARNs and version ids only. Root outputs are stored outside the state,
  # so a value output here would be one step from leaving it.
  assert {
    condition     = length(regexall("(?m)^output\\s", file("${path.module}/outputs.tf"))) == 3
    error_message = "modules/awssm-passgen must return secret_arns, secret_names and secret_versions only, never a secret value."
  }
}

################################################################################
# Through the root
################################################################################

run "the_root_names_secrets_by_region_environment_and_project" {
  command = plan

  variables {
    custom_secrets = [
      { secret_name = "api-key", length = 24 },
      { secret_name = "vendor-token", manual = true },
    ]
  }

  assert {
    condition = output.custom_secret_names == {
      "api-key"      = "ue1-production-alethia-nl-api-key"
      "vendor-token" = "ue1-production-alethia-nl-vendor-token"
    }
    error_message = "The root prefixes every custom secret with '<region short>-<environment>-<project>-'. Got ${jsonencode(output.custom_secret_names)}."
  }

  assert {
    condition     = toset(keys(output.custom_secret_arns)) == toset(["api-key", "vendor-token"]) && toset(keys(output.custom_secret_versions)) == toset(["api-key", "vendor-token"])
    error_message = "custom_secret_arns and custom_secret_versions carry one entry per secret."
  }
}

run "the_root_creates_no_native_secret_for_another_secrets_provider" {
  command = plan

  variables {
    secrets_provider = "vault"
    custom_secrets   = [{ secret_name = "api-key", length = 24 }]
  }

  assert {
    condition     = length(output.custom_secret_names) == 0 && length(output.custom_secret_arns) == 0 && length(output.custom_secret_versions) == 0
    error_message = "With a non-native secrets provider the template must create no Secrets Manager secret."
  }
}
