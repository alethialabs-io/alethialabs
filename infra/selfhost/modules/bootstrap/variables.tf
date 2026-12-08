# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only

variable "alethia_version" {
  # Required, with no default: the version is the one decision a stack must not make for the
  # operator. A default would go stale at the next release, and `latest` or `main` would make two
  # applies of the same config install two different products.
  description = "Platform release to install, without the leading v (for example 1.0.0 or 1.0.0-alpha.4). The VM checks out tag v<version> and runs every image at <version>."
  type        = string

  validation {
    condition     = can(regex("^[0-9]+\\.[0-9]+\\.[0-9]+(-[0-9A-Za-z][0-9A-Za-z.-]*)?$", var.alethia_version))
    error_message = "alethia_version must be a release version such as 1.0.0 or 1.0.0-alpha.4 (no leading v). A branch name, `latest` or `main` is refused: the stack installs one pinned release."
  }
}

variable "domain" {
  # No default: the wrapper always passes its own, and an empty default here would decide whether
  # Caddy asks for a certificate (infra/README.md, "a default is a decision").
  description = "Hostname the instance serves (for example alethia.example.com). Empty serves plain HTTP on the VM's IP address, for a first look. Must be set when ingress_mode is cloudflare_tunnel."
  type        = string

  validation {
    condition     = var.domain == "" || can(regex("^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$", var.domain))
    error_message = "domain must be a lowercase hostname such as alethia.example.com, or empty."
  }
}

variable "acme_email" {
  description = "Email address Caddy registers with Let's Encrypt in direct mode. Empty registers no contact address."
  type        = string

  validation {
    condition     = var.acme_email == "" || can(regex("^[^@\\s'\"\\\\$`]+@[^@\\s'\"\\\\$`]+\\.[^@\\s'\"\\\\$`]+$", var.acme_email))
    error_message = "acme_email must be an email address (no quotes, spaces, backslashes, $ or backticks), or empty."
  }
}

variable "ingress_mode" {
  description = "How web traffic reaches the VM. `direct` (default): ports 80 and 443 open, and Caddy obtains the certificate. `cloudflare_tunnel`: no inbound web port; a host cloudflared service dials out to Cloudflare."
  type        = string
  default     = "direct"

  validation {
    condition     = contains(["direct", "cloudflare_tunnel"], var.ingress_mode)
    error_message = "ingress_mode must be \"direct\" or \"cloudflare_tunnel\"."
  }
}

variable "tunnel_token" {
  description = "Connector token of the Cloudflare tunnel, written into the user data. For a cloud with no secret store the VM can read at boot; a stack on AWS or Azure passes tunnel_token_source instead and leaves this null. In cloudflare_tunnel mode exactly one of the two is set; in direct mode both are null."
  type        = string
  sensitive   = true
}

variable "tunnel_token_source" {
  description = <<-EOT
    Where the VM reads the tunnel token at boot, with its own cloud identity, so the token is never in
    the user data. Exactly one key is set:
      aws_ssm         = { parameter_name, region }: an SSM Parameter Store SecureString, read with the
                        instance role's credentials from IMDSv2;
      azure_key_vault = { vault_name, secret_name, identity_client_id }: a Key Vault secret, read with
                        the user-assigned managed identity whose client ID is given.
    The cloudflared service fetches it before every start, so a restart picks up a rotated value.
    Null (the default) means tunnel_token carries the token, or direct mode.
  EOT
  type = object({
    aws_ssm = optional(object({
      parameter_name = string
      region         = string
    }))
    azure_key_vault = optional(object({
      vault_name         = string
      secret_name        = string
      identity_client_id = string
    }))
  })
  default = null

  validation {
    condition     = var.tunnel_token_source == null || ((try(var.tunnel_token_source.aws_ssm, null) != null) != (try(var.tunnel_token_source.azure_key_vault, null) != null))
    error_message = "tunnel_token_source sets exactly one of aws_ssm or azure_key_vault."
  }
  # The values are rendered into the fetch script; none may carry a quote, a space or a shell character.
  validation {
    condition = try(var.tunnel_token_source.aws_ssm, null) == null || (
      can(regex("^/?[A-Za-z0-9_.-]+(/[A-Za-z0-9_.-]+)*$", var.tunnel_token_source.aws_ssm.parameter_name)) &&
      can(regex("^[a-z]{2}(-[a-z]+)+-[0-9]$", var.tunnel_token_source.aws_ssm.region))
    )
    error_message = "aws_ssm.parameter_name must be an SSM parameter name (letters, digits, _ . - and /), and region an AWS region such as eu-central-1."
  }
  validation {
    condition = try(var.tunnel_token_source.azure_key_vault, null) == null || (
      can(regex("^[A-Za-z][A-Za-z0-9-]{1,22}[A-Za-z0-9]$", var.tunnel_token_source.azure_key_vault.vault_name)) &&
      can(regex("^[A-Za-z0-9-]{1,127}$", var.tunnel_token_source.azure_key_vault.secret_name)) &&
      can(regex("^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$", var.tunnel_token_source.azure_key_vault.identity_client_id))
    )
    error_message = "azure_key_vault needs a Key Vault name (3-24 letters, digits and hyphens), a secret name (letters, digits and hyphens) and the identity's client ID (a GUID)."
  }
}

variable "repo_url" {
  description = "Git repository the installer is cloned from. Change it only for a mirror of the public repository; the stack checks out the release tag from it."
  type        = string
  default     = "https://github.com/alethialabs-io/alethialabs.git"

  validation {
    condition     = can(regex("^https://[A-Za-z0-9._~:/@%+-]+$", var.repo_url))
    error_message = "repo_url must be an https:// git URL with no quotes, spaces or shell characters."
  }
}

variable "health_timeout_seconds" {
  description = "How long the boot script waits for the console to answer /api/health and for the bundled runner to come online before it records a failure."
  type        = number
  default     = 900

  validation {
    condition     = var.health_timeout_seconds >= 60 && var.health_timeout_seconds <= 3600
    error_message = "health_timeout_seconds must be between 60 and 3600."
  }
}
