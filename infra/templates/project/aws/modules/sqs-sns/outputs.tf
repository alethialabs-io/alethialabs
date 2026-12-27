# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only

output "queue_names" {
  description = "Deployed name of each queue, keyed by queue key."
  value       = { for key, queue in aws_sqs_queue.sqs_queue : key => queue.name }
}

output "dlq_names" {
  description = "Deployed name of each dead-letter queue, keyed by the key of the queue it serves. Only queues with dlq_enable appear."
  value       = { for key, queue in aws_sqs_queue.sqs_dlq : key => queue.name }
}

output "queue_fifo" {
  description = "Whether each queue is a FIFO queue, keyed by queue key."
  value       = { for key, queue in aws_sqs_queue.sqs_queue : key => queue.fifo_queue }
}

output "dlq_fifo" {
  description = "Whether each dead-letter queue is a FIFO queue, keyed by the key of the queue it serves."
  value       = { for key, queue in aws_sqs_queue.sqs_dlq : key => queue.fifo_queue }
}

output "iam_role_arn" {
  description = "ARN of the IAM role, or an empty string when no role is created."
  value       = local.create_role ? aws_iam_role.sqsmq[0].arn : ""
}

output "access_key" {
  description = "Access key id of the IAM user, or an empty string when no user is created."
  value       = local.create_user ? aws_iam_access_key.sqs[0].id : ""
}

output "secret_key" {
  description = "Secret access key of the IAM user, or an empty string when no user is created."
  value       = local.create_user ? aws_iam_access_key.sqs[0].secret : ""
  sensitive   = true
}
