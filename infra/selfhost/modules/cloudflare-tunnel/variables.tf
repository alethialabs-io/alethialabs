# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only

variable "account_id" {
  description = "Cloudflare account that owns the tunnel (the operator's own)."
  type        = string
}

variable "zone_id" {
  description = "Cloudflare zone that holds domain (the operator's own)."
  type        = string
}

variable "domain" {
  description = "Hostname routed through the tunnel, inside zone_id."
  type        = string
}

variable "name" {
  description = "Tunnel name, unique in the account."
  type        = string
}
