# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# The STANDING MySQL server identity for keyless azure·mysql e2e runs (#8799, option 1).
#
# A MySQL Flexible Server resolves an Entra principal (`CREATE AADUSER … IDENTIFIED BY '<client id>'`)
# through the user-assigned identity attached to the SERVER, and Azure requires that identity to hold
# the Entra *Directory Readers* role, or the Microsoft Graph application permissions User.Read.All,
# GroupMember.Read.All and Application.Read.All. Without either, the bootstrap Job's CREATE AADUSER
# fails with ERROR 9127 (run 47393296608).
#
# Granting a directory role or a Graph app role is tenant-wide, so neither the template nor the runner
# does it. Instead a tenant admin grants Directory Readers ONCE to this identity, and every keyless
# MySQL run attaches it to its server through the template's `mysql_server_identity_id` (published as
# the repo variable E2E_KEYLESS_DB_AZURE_MYSQL_SERVER_IDENTITY). That is the pattern GCP already uses
# for its standing app account (infra/gcp-e2e, E2E_KEYLESS_DB_GCP_APP_SA).
#
# What this identity is NOT:
#   - It has NO federated credential. No workload can obtain a token for it; only the MySQL service
#     acts as it, to read the directory.
#   - It is NOT the server's Entra administrator. The template keeps a per-deploy `db_admin` identity
#     as the administrator, federated only to the bootstrap and BYO-users Jobs.
#   - It holds no Azure RBAC role. Its only grant is the directory role a tenant admin gives it, by
#     hand, outside this stack (this stack's applying identity holds no directory-role rights).
resource "azurerm_user_assigned_identity" "mysql_server" {
  name                = "${var.name_prefix}-mysql-server-id"
  resource_group_name = azurerm_resource_group.meta.name
  location            = azurerm_resource_group.meta.location
  tags = {
    owner   = "alethia"
    purpose = "e2e-keyless-mysql-server-identity"
  }
}
