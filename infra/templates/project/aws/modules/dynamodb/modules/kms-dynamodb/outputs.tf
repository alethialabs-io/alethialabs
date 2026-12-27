# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only

output "kms_key_arn" {
  description = "ARN of the key."
  value       = aws_kms_key.kms_dynamodb.arn
}
