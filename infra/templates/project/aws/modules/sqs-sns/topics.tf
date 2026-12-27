# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only

resource "aws_sns_topic" "sns_topic" {
  for_each = var.sns_topics

  # SNS requires the name of a FIFO topic to end in `.fifo`.
  name              = "${each.key}_${var.environment}${each.value.enable_fifo ? ".fifo" : ""}"
  fifo_topic        = each.value.enable_fifo
  kms_master_key_id = each.value.kms_key_id

  tags = merge(var.global_tags, each.value.tags)
}

# Delivers a topic into each queue that names it. A queue naming a topic that is not in
# `sns_topics` fails the plan here.
resource "aws_sns_topic_subscription" "user_updates_sqs_target" {
  for_each = local.subscribed_queues

  topic_arn = aws_sns_topic.sns_topic[each.value.sns_topic_name].arn
  protocol  = "sqs"
  endpoint  = aws_sqs_queue.sqs_queue[each.key].arn
}

# Lets SNS send to the queue, and only on behalf of the topic the queue is subscribed to.
resource "aws_sqs_queue_policy" "sqs_sns_policy" {
  for_each = local.subscribed_queues

  queue_url = aws_sqs_queue.sqs_queue[each.key].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect    = "Allow"
        Principal = { Service = "sns.amazonaws.com" }
        Action    = "sqs:SendMessage"
        Resource  = aws_sqs_queue.sqs_queue[each.key].arn
        Condition = {
          ArnEquals = {
            "aws:SourceArn" = aws_sns_topic.sns_topic[each.value.sns_topic_name].arn
          }
        }
      },
    ]
  })
}
