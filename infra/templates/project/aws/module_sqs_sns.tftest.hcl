# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# The observable contract of modules/sqs-sns: the queue, dead-letter queue and topic names it
# builds, the arguments each resource receives, the policies that join them, and what the root
# reads back from it.
#
# checks_queue_naming.tftest.hcl already pins the queue names in both positions of the ordered
# (FIFO) switch. This file covers the rest: per-queue settings and their defaults, the redrive pair,
# topics, the topic-to-queue subscription and its queue policy, and the optional IAM role.
#
# Most runs load the module on its own (`module { source = ... }`), which is the only way a test can
# read a resource's planned arguments; a run against the root reaches module outputs and nothing
# else. The resource addresses asserted on are part of the contract: they are the addresses every
# existing state holds.
#
# The two `aws_iam_policy_document` data sources (the role's trust policy and the queue/topic access
# policy) return the mock's JSON, so a plan cannot show the rendered documents. Their runs assert
# what each document is built from instead: its statements, principals, actions, resources and
# conditions.

mock_provider "aws" {
  mock_data "aws_iam_policy_document" {
    defaults = {
      json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}"
    }
  }

  # The provider parses these as ARNs at plan time.
  mock_resource "aws_sqs_queue" {
    defaults = {
      arn = "arn:aws:sqs:us-east-1:270587882865:mock-queue"
    }
  }
  mock_resource "aws_sns_topic" {
    defaults = {
      arn = "arn:aws:sns:us-east-1:270587882865:mock-topic"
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

# Root inputs, used by the runs that plan the whole template. A run that loads the module on its own
# sets the module's inputs in its own `variables` block.
variables {
  aws_account_id = "270587882865"
  region         = "us-east-1"
  vpc_cidr       = "10.0.0.0/16"
  environment    = "production"
  project_name   = "alethia-nl"

  provision_sqs = true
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

run "a_queue_that_sets_nothing_gets_the_documented_defaults" {
  command = plan

  module {
    source = "./modules/sqs-sns"
  }

  variables {
    environment = "production"
    sqs_queues  = { orders = {} }
    sns_topics  = {}
  }

  assert {
    condition     = aws_sqs_queue.sqs_queue["orders"].name == "orders_production"
    error_message = "A queue is named '<key>_<environment>'. Got ${aws_sqs_queue.sqs_queue["orders"].name}."
  }

  assert {
    condition = alltrue([
      aws_sqs_queue.sqs_queue["orders"].fifo_queue == false,
      aws_sqs_queue.sqs_queue["orders"].content_based_deduplication == false,
      aws_sqs_queue.sqs_queue["orders"].delay_seconds == 0,
      aws_sqs_queue.sqs_queue["orders"].visibility_timeout_seconds == 30,
      aws_sqs_queue.sqs_queue["orders"].max_message_size == 262144,
      aws_sqs_queue.sqs_queue["orders"].message_retention_seconds == 86400,
      aws_sqs_queue.sqs_queue["orders"].receive_wait_time_seconds == 0,
    ])
    error_message = "A queue that sets nothing must plan a standard queue with delay 0, visibility timeout 30, max message size 262144, retention 86400 and receive wait 0."
  }

  assert {
    condition = alltrue([
      length(aws_sqs_queue.sqs_dlq) == 0,
      length(aws_sqs_queue_redrive_policy.dlq_policy) == 0,
      length(aws_sqs_queue_redrive_allow_policy.dlq_allow) == 0,
      length(aws_sns_topic.sns_topic) == 0,
      length(aws_sns_topic_subscription.user_updates_sqs_target) == 0,
      length(aws_sqs_queue_policy.sqs_sns_policy) == 0,
      length(aws_iam_user.sqs) == 0,
      length(aws_iam_access_key.sqs) == 0,
      length(aws_iam_user_policy.sns_granular_access) == 0,
      length(aws_iam_role.sqsmq) == 0,
      length(aws_iam_role_policy.sqsmq) == 0,
    ])
    error_message = "A bare queue must create the queue and nothing else: no dead-letter queue, topic, subscription, queue policy, IAM user or IAM role."
  }

  assert {
    condition     = output.iam_role_arn == "" && output.access_key == ""
    error_message = "With no role and no user the module reports empty strings, not null."
  }
}

run "every_queue_setting_reaches_the_queue" {
  command = plan

  module {
    source = "./modules/sqs-sns"
  }

  variables {
    environment = "production"
    global_tags = { team = "platform", tier = "shared" }
    sqs_queues = {
      orders = {
        delay_seconds              = 5
        visibility_timeout_seconds = 120
        max_message_size           = 1024
        message_retention_seconds  = 3600
        receive_wait_time_seconds  = 20
        tags                       = { tier = "orders" }
      }
    }
    sns_topics = {}
  }

  assert {
    condition = alltrue([
      aws_sqs_queue.sqs_queue["orders"].delay_seconds == 5,
      aws_sqs_queue.sqs_queue["orders"].visibility_timeout_seconds == 120,
      aws_sqs_queue.sqs_queue["orders"].max_message_size == 1024,
      aws_sqs_queue.sqs_queue["orders"].message_retention_seconds == 3600,
      aws_sqs_queue.sqs_queue["orders"].receive_wait_time_seconds == 20,
    ])
    error_message = "Each per-queue setting must reach its aws_sqs_queue argument."
  }

  assert {
    condition     = aws_sqs_queue.sqs_queue["orders"].tags == tomap({ team = "platform", tier = "orders" })
    error_message = "A queue's tags are the global tags with the queue's own tags merged over them."
  }
}

run "a_dead_letter_queue_is_joined_to_its_queue_in_both_directions" {
  command = plan

  module {
    source = "./modules/sqs-sns"
  }

  variables {
    environment = "production"
    sqs_queues = {
      orders = {
        dlq_enable = true
      }
      billing = {
        dlq_enable                    = true
        dlq_max_receive_count         = 3
        dlq_delay_seconds             = 7
        dlq_max_message_size          = 2048
        dlq_message_retention_seconds = 1209600
        dlq_receive_wait_time_seconds = 10
      }
      audit = {}
    }
    sns_topics = {}
  }

  assert {
    condition     = toset(keys(aws_sqs_queue.sqs_dlq)) == toset(["orders", "billing"])
    error_message = "Only a queue with dlq_enable gets a dead-letter queue."
  }

  assert {
    condition     = aws_sqs_queue.sqs_dlq["orders"].name == "orders_production_dlq" && aws_sqs_queue.sqs_dlq["billing"].name == "billing_production_dlq"
    error_message = "A dead-letter queue is named after its queue plus '_dlq' ('<key>_<environment>_dlq'), so no two environments share one."
  }

  assert {
    condition = alltrue([
      aws_sqs_queue.sqs_dlq["billing"].delay_seconds == 7,
      aws_sqs_queue.sqs_dlq["billing"].max_message_size == 2048,
      aws_sqs_queue.sqs_dlq["billing"].message_retention_seconds == 1209600,
      aws_sqs_queue.sqs_dlq["billing"].receive_wait_time_seconds == 10,
    ])
    error_message = "Each dlq_* setting must reach the dead-letter queue."
  }

  assert {
    condition     = toset(keys(aws_sqs_queue_redrive_policy.dlq_policy)) == toset(["orders", "billing"]) && toset(keys(aws_sqs_queue_redrive_allow_policy.dlq_allow)) == toset(["orders", "billing"])
    error_message = "Each dead-letter queue needs both a redrive policy on its queue and a redrive allow policy on itself."
  }

  assert {
    condition     = jsondecode(aws_sqs_queue_redrive_policy.dlq_policy["orders"].redrive_policy).maxReceiveCount == 10
    error_message = "The receive count before a message moves to the dead-letter queue defaults to 10."
  }

  assert {
    condition     = jsondecode(aws_sqs_queue_redrive_policy.dlq_policy["billing"].redrive_policy).maxReceiveCount == 3
    error_message = "dlq_max_receive_count must reach the redrive policy."
  }

  assert {
    condition     = jsondecode(aws_sqs_queue_redrive_policy.dlq_policy["orders"].redrive_policy).deadLetterTargetArn == aws_sqs_queue.sqs_dlq["orders"].arn
    error_message = "The redrive policy must target the queue's own dead-letter queue."
  }

  assert {
    condition = alltrue([
      jsondecode(aws_sqs_queue_redrive_allow_policy.dlq_allow["orders"].redrive_allow_policy).redrivePermission == "byQueue",
      jsondecode(aws_sqs_queue_redrive_allow_policy.dlq_allow["orders"].redrive_allow_policy).sourceQueueArns == [aws_sqs_queue.sqs_queue["orders"].arn],
    ])
    error_message = "A dead-letter queue accepts redrive from its own source queue only (redrivePermission byQueue, one source ARN)."
  }
}

run "a_topic_and_its_subscribed_queue" {
  command = plan

  module {
    source = "./modules/sqs-sns"
  }

  variables {
    environment = "production"
    global_tags = { team = "platform" }
    sqs_queues = {
      orders = { sns_topic_name = "events" }
      audit  = {}
    }
    sns_topics = {
      events = {}
      ledger = {
        enable_fifo = true
        kms_key_id  = "alias/aws/sns"
        tags        = { tier = "ledger" }
      }
    }
  }

  assert {
    condition     = aws_sns_topic.sns_topic["events"].name == "events_production" && aws_sns_topic.sns_topic["ledger"].name == "ledger_production.fifo"
    error_message = "A topic is named '<key>_<environment>', with '.fifo' appended for a FIFO topic."
  }

  assert {
    condition     = aws_sns_topic.sns_topic["events"].fifo_topic == false && aws_sns_topic.sns_topic["events"].kms_master_key_id == null
    error_message = "A topic that sets nothing is a standard topic with no KMS key."
  }

  assert {
    condition     = aws_sns_topic.sns_topic["ledger"].fifo_topic == true && aws_sns_topic.sns_topic["ledger"].kms_master_key_id == "alias/aws/sns"
    error_message = "enable_fifo and kms_key_id must reach the topic."
  }

  assert {
    condition     = aws_sns_topic.sns_topic["ledger"].tags == tomap({ team = "platform", tier = "ledger" })
    error_message = "A topic's tags are the global tags with the topic's own tags merged over them."
  }

  assert {
    condition     = toset(keys(aws_sns_topic_subscription.user_updates_sqs_target)) == toset(["orders"]) && toset(keys(aws_sqs_queue_policy.sqs_sns_policy)) == toset(["orders"])
    error_message = "Only a queue that names a topic is subscribed and given a queue policy."
  }

  assert {
    condition = alltrue([
      aws_sns_topic_subscription.user_updates_sqs_target["orders"].protocol == "sqs",
      aws_sns_topic_subscription.user_updates_sqs_target["orders"].topic_arn == aws_sns_topic.sns_topic["events"].arn,
      aws_sns_topic_subscription.user_updates_sqs_target["orders"].endpoint == aws_sqs_queue.sqs_queue["orders"].arn,
    ])
    error_message = "The subscription delivers the named topic to the queue over the sqs protocol."
  }

  # The queue policy is an inline document, so unlike the two data-source policies it is real here.
  assert {
    condition     = length(jsondecode(aws_sqs_queue_policy.sqs_sns_policy["orders"].policy).Statement) == 1
    error_message = "The queue policy holds exactly one statement."
  }

  assert {
    condition = alltrue([
      jsondecode(aws_sqs_queue_policy.sqs_sns_policy["orders"].policy).Statement[0].Effect == "Allow",
      jsondecode(aws_sqs_queue_policy.sqs_sns_policy["orders"].policy).Statement[0].Principal == { Service = "sns.amazonaws.com" },
      jsondecode(aws_sqs_queue_policy.sqs_sns_policy["orders"].policy).Statement[0].Action == "sqs:SendMessage",
      jsondecode(aws_sqs_queue_policy.sqs_sns_policy["orders"].policy).Statement[0].Resource == aws_sqs_queue.sqs_queue["orders"].arn,
    ])
    error_message = "The queue policy allows the SNS service, and only it, to send messages to this one queue."
  }
}

run "the_optional_role_is_named_by_its_input" {
  command = plan

  module {
    source = "./modules/sqs-sns"
  }

  variables {
    environment                    = "production"
    sqs_iam_role_name              = "alethia-queues"
    sqs_iam_role_oidc_provider_arn = "arn:aws:iam::270587882865:oidc-provider/oidc.eks.us-east-1.amazonaws.com/id/EXAMPLE"
    sqs_iam_role_service_accounts  = ["default:orders-worker"]
    global_tags                    = { team = "platform" }
    sqs_queues                     = { orders = {} }
    sns_topics                     = {}
  }

  assert {
    condition     = length(aws_iam_role.sqsmq) == 1 && aws_iam_role.sqsmq[0].name == "alethia-queues"
    error_message = "sqs_iam_role_name creates one role with exactly that name."
  }

  assert {
    condition     = aws_iam_role.sqsmq[0].tags == tomap({ team = "platform" })
    error_message = "The role carries the global tags."
  }

  assert {
    condition     = length(aws_iam_role_policy.sqsmq) == 1 && aws_iam_role_policy.sqsmq[0].name == "alethia-queues-policy"
    error_message = "The role's inline policy is named '<role name>-policy'."
  }

  assert {
    condition     = output.iam_role_arn == aws_iam_role.sqsmq[0].arn
    error_message = "The module must report the role's ARN."
  }

  assert {
    condition     = length(aws_iam_user.sqs) == 0
    error_message = "A role does not imply a user."
  }
}

run "the_queue_policy_admits_only_the_subscribed_topic" {
  command = plan

  module {
    source = "./modules/sqs-sns"
  }

  variables {
    environment = "production"
    sqs_queues  = { orders = { sns_topic_name = "events" } }
    sns_topics  = { events = {} }
  }

  # Every mocked topic shares one ARN, so this run has one topic: the ARN in the condition is then
  # the subscribed topic's and nothing else's.
  assert {
    condition = jsondecode(aws_sqs_queue_policy.sqs_sns_policy["orders"].policy).Statement[0].Condition == {
      ArnEquals = { "aws:SourceArn" = aws_sns_topic.sns_topic["events"].arn }
    }
    error_message = "The queue policy must limit SNS delivery to the topic the queue is subscribed to (ArnEquals on aws:SourceArn)."
  }
}

run "the_role_trust_names_one_oidc_provider_and_its_service_accounts" {
  command = plan

  module {
    source = "./modules/sqs-sns"
  }

  variables {
    environment                    = "production"
    sqs_iam_role_name              = "alethia-queues"
    sqs_iam_role_oidc_provider_arn = "arn:aws:iam::270587882865:oidc-provider/oidc.eks.us-east-1.amazonaws.com/id/EXAMPLE"
    sqs_iam_role_service_accounts  = ["default:orders-worker", "billing:invoicer"]
    sqs_queues                     = { orders = {} }
    sns_topics                     = {}
  }

  # The mocked provider returns its own JSON for a policy document, so the trust is asserted on
  # what the document is BUILT from: its statements, principals and conditions.
  assert {
    condition     = length(data.aws_iam_policy_document.assume.statement) == 1
    error_message = "The role trust holds exactly one statement."
  }

  assert {
    condition     = data.aws_iam_policy_document.assume.statement[0].effect == "Allow" && data.aws_iam_policy_document.assume.statement[0].actions == toset(["sts:AssumeRoleWithWebIdentity"])
    error_message = "The role is assumed by web identity only."
  }

  assert {
    condition = [
      for p in data.aws_iam_policy_document.assume.statement[0].principals : { type = p.type, identifiers = p.identifiers }
      ] == [{
        type        = "Federated"
        identifiers = toset(["arn:aws:iam::270587882865:oidc-provider/oidc.eks.us-east-1.amazonaws.com/id/EXAMPLE"])
    }]
    error_message = "The only principal is the one OIDC provider given in sqs_iam_role_oidc_provider_arn."
  }

  assert {
    condition = {
      for c in data.aws_iam_policy_document.assume.statement[0].condition : c.variable => { test = c.test, values = toset(c.values) }
      } == {
      "oidc.eks.us-east-1.amazonaws.com/id/EXAMPLE:sub" = {
        test   = "StringEquals"
        values = toset(["system:serviceaccount:default:orders-worker", "system:serviceaccount:billing:invoicer"])
      }
      "oidc.eks.us-east-1.amazonaws.com/id/EXAMPLE:aud" = {
        test   = "StringEquals"
        values = toset(["sts.amazonaws.com"])
      }
    }
    error_message = "The trust must require, by exact match, the token's subject to be one of the listed ServiceAccounts and its audience to be sts.amazonaws.com, both keyed on the provider's issuer."
  }
}

run "an_issuer_given_explicitly_is_used_without_its_scheme" {
  command = plan

  module {
    source = "./modules/sqs-sns"
  }

  variables {
    environment                    = "production"
    sqs_iam_role_name              = "alethia-queues"
    sqs_iam_role_oidc_provider_arn = "arn:aws:iam::270587882865:oidc-provider/oidc.example.com/clusters/a"
    sqs_iam_role_oidc_issuer       = "https://oidc.example.com/clusters/a"
    sqs_iam_role_service_accounts  = ["default:orders-worker"]
    sqs_queues                     = { orders = {} }
    sns_topics                     = {}
  }

  assert {
    condition = toset([for c in data.aws_iam_policy_document.assume.statement[0].condition : c.variable]) == toset([
      "oidc.example.com/clusters/a:sub",
      "oidc.example.com/clusters/a:aud",
    ])
    error_message = "sqs_iam_role_oidc_issuer keys the trust conditions, with any https:// prefix removed."
  }
}

run "without_a_role_the_trust_document_is_empty" {
  command = plan

  module {
    source = "./modules/sqs-sns"
  }

  variables {
    environment = "production"
    sqs_queues  = { orders = {} }
    sns_topics  = {}
  }

  assert {
    condition     = length(data.aws_iam_policy_document.assume.statement) == 0
    error_message = "With no role there is nothing to trust: the document must hold no statement."
  }
}

run "a_role_without_a_provider_or_service_accounts_is_refused_at_plan" {
  command = plan

  module {
    source = "./modules/sqs-sns"
  }

  variables {
    environment       = "production"
    sqs_iam_role_name = "alethia-queues"
    sqs_queues        = { orders = {} }
    sns_topics        = {}
  }

  expect_failures = [var.sqs_iam_role_name]
}

run "a_pattern_is_not_a_service_account_or_a_provider" {
  command = plan

  module {
    source = "./modules/sqs-sns"
  }

  variables {
    environment                    = "production"
    sqs_iam_role_name              = "alethia-queues"
    sqs_iam_role_oidc_provider_arn = "arn:aws:iam::*:oidc-provider/oidc.eks.*.amazonaws.com/id/*"
    sqs_iam_role_service_accounts  = ["default:*"]
    sqs_queues                     = { orders = {} }
    sns_topics                     = {}
  }

  expect_failures = [
    var.sqs_iam_role_oidc_provider_arn,
    var.sqs_iam_role_service_accounts,
  ]
}

run "the_access_policy_covers_the_queues_and_topics_created_here" {
  command = plan

  module {
    source = "./modules/sqs-sns"
  }

  variables {
    environment  = "production"
    sqs_username = "alethia-queues"
    sqs_queues = {
      orders = { dlq_enable = true }
      audit  = {}
    }
    sns_topics = { events = {} }
  }

  assert {
    condition     = length(data.aws_iam_policy_document.sqsmq.statement) == 1 && data.aws_iam_policy_document.sqsmq.statement[0].actions == toset(["sqs:*", "sns:*"])
    error_message = "The access policy is one statement allowing the SQS and SNS actions."
  }

  # Mocked queues share one ARN and mocked topics another, so the set has two members; what it
  # shows is that both kinds are listed and nothing else is (no wildcard resource).
  assert {
    condition     = data.aws_iam_policy_document.sqsmq.statement[0].resources == toset([aws_sqs_queue.sqs_queue["orders"].arn, aws_sns_topic.sns_topic["events"].arn])
    error_message = "The access policy's resources are the ARNs of this module's queues and topics."
  }
}

# The user path loads on its own now that the secret key output is marked sensitive.
run "the_optional_user_gets_a_key_and_the_access_policy" {
  command = plan

  module {
    source = "./modules/sqs-sns"
  }

  variables {
    environment  = "production"
    sqs_username = "alethia-queues"
    global_tags  = { team = "platform" }
    sqs_queues   = { orders = {} }
    sns_topics   = {}
  }

  assert {
    condition     = length(aws_iam_user.sqs) == 1 && aws_iam_user.sqs[0].name == "alethia-queues" && aws_iam_user.sqs[0].tags == tomap({ team = "platform" })
    error_message = "sqs_username creates one user with exactly that name, carrying the global tags."
  }

  assert {
    condition     = length(aws_iam_access_key.sqs) == 1 && aws_iam_access_key.sqs[0].user == "alethia-queues"
    error_message = "The user gets one access key."
  }

  assert {
    condition     = length(aws_iam_user_policy.sns_granular_access) == 1 && aws_iam_user_policy.sns_granular_access[0].name == "SQS-Granular-Access" && aws_iam_user_policy.sns_granular_access[0].user == "alethia-queues"
    error_message = "The access policy is attached inline to the user under the name SQS-Granular-Access."
  }

  assert {
    condition     = output.access_key != "" && output.iam_role_arn == "" && length(aws_iam_role.sqsmq) == 0
    error_message = "A user reports its access key id and does not imply a role."
  }

  assert {
    condition     = issensitive(output.secret_key)
    error_message = "The secret access key must be a sensitive output."
  }
}

run "a_user_or_role_with_nothing_to_access_is_refused_at_plan" {
  command = plan

  module {
    source = "./modules/sqs-sns"
  }

  variables {
    environment                    = "production"
    sqs_username                   = "alethia-queues"
    sqs_iam_role_name              = "alethia-queues"
    sqs_iam_role_oidc_provider_arn = "arn:aws:iam::270587882865:oidc-provider/oidc.eks.us-east-1.amazonaws.com/id/EXAMPLE"
    sqs_iam_role_service_accounts  = ["default:orders-worker"]
    sqs_queues                     = {}
    sns_topics                     = {}
  }

  expect_failures = [
    var.sqs_username,
    var.sqs_iam_role_name,
  ]
}

run "deduplication_by_content_needs_a_fifo_queue" {
  command = plan

  module {
    source = "./modules/sqs-sns"
  }

  variables {
    environment = "production"
    sqs_queues  = { orders = { content_based_deduplication = true } }
    sns_topics  = {}
  }

  expect_failures = [var.sqs_queues]
}

run "a_fifo_queue_and_topic_carry_the_suffix_and_the_dead_letter_queue_mirrors_its_queue" {
  command = plan

  module {
    source = "./modules/sqs-sns"
  }

  variables {
    environment = "production"
    global_tags = { team = "platform" }
    sqs_queues = {
      orders = {
        fifo_queue                  = true
        content_based_deduplication = true
        dlq_enable                  = true
        tags                        = { tier = "orders" }
      }
    }
    sns_topics = {
      ledger = { enable_fifo = true }
      events = {}
    }
  }

  assert {
    condition     = aws_sns_topic.sns_topic["ledger"].name == "ledger_production.fifo" && aws_sns_topic.sns_topic["events"].name == "events_production"
    error_message = "A FIFO topic's name ends in '.fifo'; a standard topic's name is unchanged."
  }

  assert {
    condition = alltrue([
      aws_sqs_queue.sqs_dlq["orders"].name == "orders_production_dlq.fifo",
      aws_sqs_queue.sqs_dlq["orders"].fifo_queue == true,
      aws_sqs_queue.sqs_dlq["orders"].content_based_deduplication == true,
      aws_sqs_queue.sqs_dlq["orders"].tags == tomap({ team = "platform", tier = "orders" }),
    ])
    error_message = "A FIFO queue's dead-letter queue is FIFO too, deduplicates the same way and carries the queue's tags."
  }
}

################################################################################
# Through the root
################################################################################

run "the_root_passes_its_queue_inputs_to_the_module" {
  command = plan

  variables {
    sqs_queues = {
      orders = { dlq_enable = true }
    }
    sns_topics = {
      events = {}
    }
  }

  assert {
    condition     = length(module.sqs_dev) == 1
    error_message = "provision_sqs must build the queue module."
  }

  assert {
    condition     = module.sqs_dev[0].queue_names == { orders = "orders_production" } && module.sqs_dev[0].dlq_names == { orders = "orders_production_dlq" }
    error_message = "The root's environment and queues must reach the module unchanged."
  }

  assert {
    condition     = module.sqs_dev[0].iam_role_arn == "" && module.sqs_dev[0].access_key == ""
    error_message = "With no sqs_iam_role_name and no sqs_username the module creates no role and no access key."
  }
}

run "the_root_can_ask_for_an_iam_user" {
  command = plan

  variables {
    sqs_username = "alethia-queues"
    sqs_queues   = { orders = {} }
  }

  assert {
    condition     = module.sqs_dev[0].access_key != ""
    error_message = "sqs_username must create a user with an access key."
  }

  assert {
    condition     = module.sqs_dev[0].iam_role_arn == ""
    error_message = "A user does not imply a role."
  }
}

run "the_root_builds_no_queue_module_when_queues_are_off" {
  command = plan

  variables {
    provision_sqs = false
    sqs_queues    = { orders = {} }
  }

  assert {
    condition     = length(module.sqs_dev) == 0
    error_message = "provision_sqs = false must build nothing, whatever sqs_queues holds."
  }
}

# The switch is a bool. A caller that writes it as the string "true" (a tfvars file or a passthrough
# value) is converted, so it still builds the queues.
run "the_root_accepts_the_queue_switch_written_as_a_string" {
  command = plan

  variables {
    provision_sqs = "true"
    sqs_queues    = { orders = {} }
  }

  assert {
    condition     = length(module.sqs_dev) == 1
    error_message = "provision_sqs = \"true\" must convert to true and build the queue module."
  }
}

# The role is assumed through the cluster's OIDC provider by named ServiceAccounts. These runs have
# no cluster, so a role name is refused before anything is planned; so is a role with a cluster but
# no ServiceAccount. checks_cluster_optional.tftest.hcl plans the role with a cluster.
run "the_root_refuses_a_role_without_a_cluster" {
  command = plan

  variables {
    sqs_iam_role_name             = "alethia-queues"
    sqs_iam_role_service_accounts = ["default:orders-worker"]
    sqs_queues                    = { orders = {} }
  }

  expect_failures = [var.sqs_iam_role_name]
}

run "the_root_ignores_a_role_name_when_queues_are_off" {
  command = plan

  variables {
    provision_sqs     = false
    sqs_iam_role_name = "alethia-queues"
  }

  assert {
    condition     = length(module.sqs_dev) == 0
    error_message = "With provision_sqs = false no role is built, so its name asks for nothing."
  }
}
