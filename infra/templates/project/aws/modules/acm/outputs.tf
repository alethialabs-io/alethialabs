# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only

output "acm_certificate_arn" {
  description = "ARN of the certificate. It is read from the validation step, so it is available only once the certificate has been issued."
  value       = aws_acm_certificate_validation.cert.certificate_arn
}
