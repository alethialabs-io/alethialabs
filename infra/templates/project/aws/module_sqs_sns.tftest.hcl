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
# What a mocked plan cannot show: the two `aws_iam_policy_document` data sources (the role's trust
# policy and the queue/topic access policy) return the mock's JSON, so their statements are not
# asserted here.
#
# The IAM user path (`sqs_username`) is not loaded on its own: with a user, the module's
# `secret_key` output carries a sensitive value without being marked sensitive, which a root module
# may not do. It is asserted through the root instead.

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
    condition     = aws_sqs_queue.sqs_dlq["orders"].name == "orders" && aws_sqs_queue.sqs_dlq["billing"].name == "billing"
    error_message = "A dead-letter queue is named '<key>', without the environment."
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
    condition     = aws_sns_topic.sns_topic["events"].name == "events_production" && aws_sns_topic.sns_topic["ledger"].name == "ledger_production"
    error_message = "A topic is named '<key>_<environment>'."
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
    environment       = "production"
    sqs_iam_role_name = "alethia-queues"
    global_tags       = { team = "platform" }
    sqs_queues        = { orders = {} }
    sns_topics        = {}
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

################################################################################
# Through the root
################################################################################

run "the_root_passes_its_queue_inputs_to_the_module" {
  command = plan

  variables {
    sqs_iam_role_name = "alethia-queues"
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
    condition     = module.sqs_dev[0].queue_names == { orders = "orders_production" } && module.sqs_dev[0].dlq_names == { orders = "orders" }
    error_message = "The root's environment and queues must reach the module unchanged."
  }

  assert {
    condition     = module.sqs_dev[0].iam_role_arn == "arn:aws:iam::270587882865:role/mock"
    error_message = "The root's sqs_iam_role_name must reach the module and create the role."
  }

  assert {
    condition     = module.sqs_dev[0].access_key == ""
    error_message = "With no sqs_username the module creates no access key."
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
