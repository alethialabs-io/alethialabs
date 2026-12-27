# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only

output "table_name" {
  description = "Map of table_name_suffix to table name, for example `{ orders = \"ddb-ue1-production-orders\" }`."
  value       = { for suffix, table in module.dynamodb_table : suffix => table.table_name }
}

output "table_id" {
  description = "Map of table_name_suffix to table id."
  value       = { for suffix, table in module.dynamodb_table : suffix => table.table_id }
}

output "table_arn" {
  description = "Map of table_name_suffix to table ARN."
  value       = { for suffix, table in module.dynamodb_table : suffix => table.table_arn }
}

output "table_deletion_protection" {
  description = "Map of table_name_suffix to the deletion protection setting given to the table."
  value       = { for suffix, table in local.tables : suffix => table.deletion_protection_enabled }
}
