# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only

variable "domain_name" {
  type        = string
  description = "Primary name on the certificate, for example `*.example.com`. A wildcard does not cover the bare domain; add that under subject_alternative_names if it is needed."

  validation {
    condition     = trimspace(var.domain_name) != ""
    error_message = "domain_name must not be empty: a certificate needs a primary name."
  }
}

variable "subject_alternative_names" {
  type        = list(string)
  default     = []
  description = "Further names to place on the same certificate, for example `[\"example.com\", \"api.example.com\"]`. Each one is validated through its own DNS record."
}

variable "r53_zone_id" {
  type        = string
  description = "Id of the Route 53 public hosted zone that receives the DNS validation records, for example `Z0000000000000000000`. The zone must be authoritative for every name on the certificate."

  validation {
    condition     = trimspace(var.r53_zone_id) != ""
    error_message = "r53_zone_id must not be empty: the certificate is validated through DNS records, and they need a hosted zone to live in."
  }
}
