# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only

locals {
  # Deployed names. Changing either formula renames, and so replaces, every queue that exists. The
  # root module restates both to check their length before anything is created; keep the two in
  # step.
  queue_names = {
    for key, q in var.sqs_queues : key => "${key}_${var.environment}${q.fifo_queue ? ".fifo" : ""}"
  }
  # A dead-letter queue is named after its queue, `<key>_<environment>_dlq`, so it is exactly as unique
  # as the queue it serves: two environments never share one. (It was `<key>` until no Alethia-built
  # dead-letter queue existed, so the rename replaced nothing.)
  dlq_names = {
    for key, q in var.sqs_queues : key => "${key}_${var.environment}_dlq${q.fifo_queue ? ".fifo" : ""}" if q.dlq_enable
  }

  # Queues that are subscribed to one of this module's topics.
  subscribed_queues = { for key, q in var.sqs_queues : key => q if q.sns_topic_name != "" }
}

resource "aws_sqs_queue" "sqs_queue" {
  for_each = var.sqs_queues

  name                        = local.queue_names[each.key]
  fifo_queue                  = each.value.fifo_queue
  content_based_deduplication = each.value.content_based_deduplication
  delay_seconds               = each.value.delay_seconds
  visibility_timeout_seconds  = each.value.visibility_timeout_seconds
  max_message_size            = each.value.max_message_size
  message_retention_seconds   = each.value.message_retention_seconds
  receive_wait_time_seconds   = each.value.receive_wait_time_seconds

  tags = merge(var.global_tags, each.value.tags)
}

# The dead-letter queue is of the same kind as its queue: SQS accepts a FIFO queue's failed
# messages only in another FIFO queue.
resource "aws_sqs_queue" "sqs_dlq" {
  for_each = local.dlq_names

  name                        = each.value
  fifo_queue                  = var.sqs_queues[each.key].fifo_queue
  content_based_deduplication = var.sqs_queues[each.key].content_based_deduplication
  delay_seconds               = var.sqs_queues[each.key].dlq_delay_seconds
  max_message_size            = var.sqs_queues[each.key].dlq_max_message_size
  message_retention_seconds   = var.sqs_queues[each.key].dlq_message_retention_seconds
  receive_wait_time_seconds   = var.sqs_queues[each.key].dlq_receive_wait_time_seconds

  tags = merge(var.global_tags, var.sqs_queues[each.key].tags)
}

# On the queue: where failed messages go, and after how many receives.
resource "aws_sqs_queue_redrive_policy" "dlq_policy" {
  for_each = local.dlq_names

  queue_url = aws_sqs_queue.sqs_queue[each.key].id
  redrive_policy = jsonencode({
    deadLetterTargetArn = aws_sqs_queue.sqs_dlq[each.key].arn
    maxReceiveCount     = var.sqs_queues[each.key].dlq_max_receive_count
  })
}

# On the dead-letter queue: only its own queue may send failed messages to it.
resource "aws_sqs_queue_redrive_allow_policy" "dlq_allow" {
  for_each = local.dlq_names

  queue_url = aws_sqs_queue.sqs_dlq[each.key].id
  redrive_allow_policy = jsonencode({
    redrivePermission = "byQueue"
    sourceQueueArns   = [aws_sqs_queue.sqs_queue[each.key].arn]
  })
}
