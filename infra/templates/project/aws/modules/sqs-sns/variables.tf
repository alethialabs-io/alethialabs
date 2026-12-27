# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only

variable "environment" {
  type        = string
  description = "Environment name, for example `production`. It is the last part of every queue and topic name."
}

variable "sqs_queues" {
  type = map(object({
    fifo_queue                    = optional(bool, false)
    content_based_deduplication   = optional(bool, false)
    delay_seconds                 = optional(number, 0)
    visibility_timeout_seconds    = optional(number, 30)
    max_message_size              = optional(number, 262144)
    message_retention_seconds     = optional(number, 86400)
    receive_wait_time_seconds     = optional(number, 0)
    tags                          = optional(map(string), {})
    sns_topic_name                = optional(string, "")
    dlq_enable                    = optional(bool, false)
    dlq_max_receive_count         = optional(number, 10)
    dlq_delay_seconds             = optional(number)
    dlq_max_message_size          = optional(number)
    dlq_message_retention_seconds = optional(number)
    dlq_receive_wait_time_seconds = optional(number)
  }))
  default     = {}
  description = <<-EOT
    The queues to create, keyed by a short queue key. A queue is named `<key>_<environment>`, with
    `.fifo` appended when it is a FIFO queue. Every field is optional:

    - `fifo_queue`: ordered, exactly-once delivery. Default false. It also applies to the queue's
      dead-letter queue, which has to be of the same kind.
    - `content_based_deduplication`: deduplicate by message body. Only valid on a FIFO queue.
      Default false.
    - `delay_seconds`: delivery delay. Default 0.
    - `visibility_timeout_seconds`: how long a received message stays hidden. Default 30.
    - `max_message_size`: largest message in bytes. Default 262144.
    - `message_retention_seconds`: how long a message is kept. Default 86400.
    - `receive_wait_time_seconds`: long-polling wait. Default 0.
    - `tags`: tags for the queue and its dead-letter queue, merged over `global_tags`.
    - `sns_topic_name`: a key of `sns_topics`. When set, the queue is subscribed to that topic and
      receives a queue policy that lets that topic, and no other, deliver to it.
    - `dlq_enable`: create a dead-letter queue for this queue. Default false. The dead-letter queue
      is named `<key>` (with `.fifo` for a FIFO queue) and does not carry the environment, so two
      environments in one account and region cannot both enable it for the same key.
    - `dlq_max_receive_count`: receives before a message moves to the dead-letter queue. Default 10.
    - `dlq_delay_seconds`, `dlq_max_message_size`, `dlq_message_retention_seconds`,
      `dlq_receive_wait_time_seconds`: the same settings as above for the dead-letter queue. Left to
      the service default when not set.
  EOT

  validation {
    condition     = alltrue([for q in values(var.sqs_queues) : q.fifo_queue || !q.content_based_deduplication])
    error_message = "content_based_deduplication is available on FIFO queues only. Set fifo_queue = true as well, or drop it, on: ${join(", ", [for k, q in var.sqs_queues : k if q.content_based_deduplication && !q.fifo_queue])}."
  }
}

variable "sns_topics" {
  type = map(object({
    enable_fifo = optional(bool, false)
    kms_key_id  = optional(string)
    tags        = optional(map(string), {})
  }))
  default     = {}
  description = <<-EOT
    The topics to create, keyed by a short topic key. A topic is named `<key>_<environment>`, with
    `.fifo` appended when it is a FIFO topic. Every field is optional:

    - `enable_fifo`: make the topic a FIFO topic. Default false.
    - `kms_key_id`: id or alias of the KMS key that encrypts the topic at rest, for example
      `alias/aws/sns`. Not set means no KMS encryption.
    - `tags`: tags for the topic, merged over `global_tags`.
  EOT
}

variable "global_tags" {
  type        = map(string)
  default     = {}
  description = "Tags placed on every queue, topic, IAM user and IAM role. A queue's or topic's own `tags` win a shared key."
}

variable "sqs_username" {
  type        = string
  default     = ""
  description = "Name of an IAM user to create with an access key and full access to the queues and topics of this module. Empty means no user. The key's secret is kept in the state; prefer the role for new workloads."

  validation {
    condition     = var.sqs_username == "" || length(var.sqs_queues) + length(var.sns_topics) > 0
    error_message = "sqs_username asks for a user with access to this module's queues and topics, but there are none. Add a queue or a topic, or leave sqs_username empty."
  }
}

variable "sqs_iam_role_name" {
  type        = string
  default     = ""
  description = "Name of an IAM role to create with full access to the queues and topics of this module. Empty means no role. The role is assumed by Kubernetes ServiceAccounts through the cluster's OIDC provider, so a role also needs `sqs_iam_role_oidc_provider_arn` and `sqs_iam_role_service_accounts`."

  validation {
    condition     = var.sqs_iam_role_name == "" || length(var.sqs_queues) + length(var.sns_topics) > 0
    error_message = "sqs_iam_role_name asks for a role with access to this module's queues and topics, but there are none. Add a queue or a topic, or leave sqs_iam_role_name empty."
  }

  validation {
    condition     = var.sqs_iam_role_name == "" || var.sqs_iam_role_oidc_provider_arn != ""
    error_message = "sqs_iam_role_name needs sqs_iam_role_oidc_provider_arn: the role trust names the cluster's OIDC provider."
  }

  validation {
    condition     = var.sqs_iam_role_name == "" || length(var.sqs_iam_role_service_accounts) > 0
    error_message = "sqs_iam_role_name needs at least one entry in sqs_iam_role_service_accounts: the role trust names the ServiceAccounts that may assume it."
  }
}

variable "sqs_iam_role_oidc_provider_arn" {
  type        = string
  default     = ""
  description = "ARN of the IAM OIDC provider of the cluster whose ServiceAccounts assume the role, for example `arn:aws:iam::111122223333:oidc-provider/oidc.eks.us-east-1.amazonaws.com/id/EXAMPLE`. Required when `sqs_iam_role_name` is set."

  validation {
    condition     = var.sqs_iam_role_oidc_provider_arn == "" || can(regex("^arn:[a-z0-9-]+:iam::[0-9]{12}:oidc-provider/[^*?[:space:]]+$", var.sqs_iam_role_oidc_provider_arn))
    error_message = "sqs_iam_role_oidc_provider_arn must be the ARN of one IAM OIDC provider (arn:<partition>:iam::<account id>:oidc-provider/<issuer>), without wildcards."
  }
}

variable "sqs_iam_role_oidc_issuer" {
  type        = string
  default     = ""
  description = "Issuer of that OIDC provider as a host and path without the scheme, for example `oidc.eks.us-east-1.amazonaws.com/id/EXAMPLE`. Empty means it is read from `sqs_iam_role_oidc_provider_arn`, which ends in the issuer."

  validation {
    condition     = can(regex("^[^*?[:space:]]*$", var.sqs_iam_role_oidc_issuer))
    error_message = "sqs_iam_role_oidc_issuer must be one issuer, without wildcards or spaces."
  }
}

variable "sqs_iam_role_service_accounts" {
  type        = list(string)
  default     = []
  description = "The Kubernetes ServiceAccounts that may assume the role, each written `<namespace>:<serviceaccount>`, for example `[\"default:orders-worker\"]`. Each entry is one exact ServiceAccount; patterns are not accepted. Required when `sqs_iam_role_name` is set."

  validation {
    condition = alltrue([
      for sa in var.sqs_iam_role_service_accounts :
      can(regex("^[a-z0-9]([-a-z0-9]*[a-z0-9])?:[a-z0-9]([-.a-z0-9]*[a-z0-9])?$", sa))
    ])
    error_message = "Each sqs_iam_role_service_accounts entry must be '<namespace>:<serviceaccount>' naming one ServiceAccount, in lower-case Kubernetes name characters and without wildcards."
  }
}
