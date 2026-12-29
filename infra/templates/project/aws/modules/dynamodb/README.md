<!--
SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
SPDX-License-Identifier: AGPL-3.0-only
-->

# modules/dynamodb

Creates one DynamoDB table per entry of `table_configuration`, through the published
`cloudposse/dynamodb/aws` module (0.37 line). The root calls it twice: `module.dynamodb` for
`ddb_table_configuration` and `module.global_dynamodb` for `ddb_global_table_configuration`.

## Names

| Thing | Name |
|---|---|
| Regional table | `ddb-<region code>-<environment>-<table_name_suffix>` |
| Global table | `ddb-global-<environment>-<table_name_suffix>` |
| Key alias | `alias/<table name>` |

The region code is three characters, for example `ue1` for `us-east-1`. The root passes it as
`region_code`; without it the module looks `region` up in its own table. A table name carries no
project name.

`table_name_suffix` is the table's key in state. Changing it, or `table_type`, replaces the table.

## Behaviour

- A `global` table has a stream of new and old images and needs at least one region in `replicas`.
  A `regional` table may not list replicas.
- Replicas use the AWS-managed key in their region, have no point-in-time recovery, do not copy tags
  and do not take the table's deletion protection.
- `custom_kms_key_create` creates a customer-managed key with yearly rotation (`modules/kms-dynamodb`).
  `custom_kms_key_use` encrypts the table with it and needs `custom_kms_key_create`. Otherwise the
  table uses the AWS-managed DynamoDB key.
- The key policy delegates control to the account, lets principals of the account and the DynamoDB
  service use the key, and lets `trusted_principal_arns` use it through DynamoDB.
- A non-empty `trusted_principal_arns` attaches a table resource policy giving those principals item
  read and write, query, scan and describe access to the table and its indexes and streams.
- `null_resource.replica_deletion_protection` records a global table's deletion protection and
  replica regions. It creates nothing in AWS.

## Outputs

`table_name`, `table_id`, `table_arn` and `table_deletion_protection`, each a map keyed by
`table_name_suffix`. The nested key module outputs `kms_key_arn`.
