# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# Pluggable-connector guard variable. Set by the runner (categories.Compose): when a project picks a
# pluggable DNS provider (for example Cloudflare) this holds its slug and the Civo DNS domain below is
# skipped. Only `dns_provider` is declared, as on Hetzner: Civo has no registry or secret store this
# template provisions, so a guard for those would gate a resource that does not exist.

variable "dns_provider" {
  description = "DNS provider slug; \"native\" uses the Civo DNS domain in dns.tf."
  type        = string
  default     = "native"
}
