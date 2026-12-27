# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only

locals {
  # What a manual secret stores until an operator replaces it.
  manual_placeholder = "editme"

  # Keyed by secret_name. The key is the instance key of every resource below.
  secrets = { for s in var.custom_secrets : s.secret_name => s }

  # The first value of each secret: an explicit value, else the placeholder for a manual secret,
  # else the generated password. An empty explicit value counts as not given.
  first_values = {
    for name, s in local.secrets : name => (
      s.value != null && s.value != "" ? s.value : (
        s.manual ? local.manual_placeholder : random_password.password[name].result
      )
    )
  }
}

# A password for every secret that is not manual. One is generated even when the entry also gives
# an explicit value, so that giving or removing a value never adds or removes an instance here.
resource "random_password" "password" {
  for_each = { for name, s in local.secrets : name => s if !s.manual }

  length           = each.value.length
  special          = each.value.special
  override_special = each.value.override_special
  keepers          = merge(lookup(var.secret_keepers, each.key, {}), each.value.keepers)
}

# No recovery window: destroying an environment frees its secret names at once, so the environment
# can be created again under the same names. The account's default Secrets Manager key encrypts.
resource "aws_secretsmanager_secret" "secret" {
  for_each = local.secrets

  name                    = "${var.secret_name_prefix}${each.key}${var.secret_name_suffix}"
  recovery_window_in_days = 0
}

# The first value, written once as one version of the secret.
#
# This resource follows the single version it wrote, by that version's id. For a manual secret the
# placeholder version is written once; a value set later by an operator is a newer version and is
# left alone. The placeholder is a constant and the version's staging labels are left to Secrets
# Manager, so neither is set from an input here (module_secrets.tftest.hcl checks both).
resource "aws_secretsmanager_secret_version" "version" {
  for_each = local.secrets

  secret_id     = aws_secretsmanager_secret.secret[each.key].id
  secret_string = local.first_values[each.key]
}
