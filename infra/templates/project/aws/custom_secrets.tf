# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only

# Generated secrets in Secrets Manager, named with the project prefix the external-secrets policy
# grants (local.eso_secret_arns). Skipped when another secrets provider is selected.
module "custom_secrets_password_module" {
  source = "./modules/awssm-passgen"

  custom_secrets     = var.secrets_provider == "native" ? var.custom_secrets : []
  secret_name_prefix = "${local.aws_regions_short[var.region]}-${var.environment}-${var.project_name}-"
  secret_keepers     = var.custom_secret_keepers
}
