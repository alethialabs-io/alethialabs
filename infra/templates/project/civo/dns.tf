# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# In-template Civo DNS domain — the same shape as hetzner/dns.tf. No record lives here: every
# platform hostname is published in-cluster by external-dns once the ingress load balancer exists,
# which is after this apply has finished.

resource "civo_dns_domain_name" "this" {
  count = var.cloud_dns_enabled && var.dns_provider == "native" ? 1 : 0

  # Civo stores domain names without a trailing dot; the canvas may carry either form.
  name = trimsuffix(trimspace(var.dns_main_domain), ".")
}
