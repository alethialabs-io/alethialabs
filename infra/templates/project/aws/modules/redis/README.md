<!--
SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
SPDX-License-Identifier: AGPL-3.0-only
-->

# modules/redis

Creates one ElastiCache replication group running Redis, through
`cloudposse/elasticache-redis/aws` (pinned to 2.0.0), behind a security group of its own and
encrypted with a key of its own. Access is role based: a switched-off user named `default`, one
password user whose credentials are stored in Secrets Manager (`lgallard/secrets-manager/aws`,
pinned to 0.6.2) under a second key, and optionally IAM-authenticated tenant users with a connect
policy each. The slow log and the engine log go to CloudWatch Logs, or to Kinesis Data Firehose and
S3.

The root calls it as `module.elasticache[0]` when `create_elasticache_redis` is true. Both upstream
module calls hold resources at addresses the upstream modules choose, so their sources and versions
are part of the state layout.

| File | Holds |
|---|---|
| `locals.tf` | the short-code table, the name stem and every name composed from it, the log delivery entries |
| `network.tf` | the security group |
| `cache.tf` | the cache key and the replication group |
| `redis-authnz.tf` | the users, the user group, the pause, every user group association, tenant IAM |
| `secret.tf` | the password, the secret key and the credential secret |
| `logging.tf` | the log group and the Firehose path |

## Names

The four identifiers `redis_name` (replication group id), `redis_user_name` (password user id and
name, and the secret's name), `redis_user_group_name` and `redis_default_user_id` are derived by
the caller and used as given; the root derives them in `checks_naming.tf`.

Everything else is composed from the stem `<region code>-<environment>-<product_name>`, for example
`ue1-production-demo`. The region code comes from `aws_region_code` when given (the root passes its
own), otherwise from the table in `locals.tf`; a region with no code stops the plan. The root's
derivation uses the same stem, so it must not change.

| Thing | Name |
|---|---|
| Security group | `<stem>-redis-cluster` |
| Replication group description | `Redis instance <stem>`, unless `description` is set |
| Subnet group (created upstream) | `alethia-<region code>-<environment>-<product_name>` |
| Parameter group (created upstream) | the subnet group's name, a dash, `family` with dots turned into dashes |
| Default user | id `redis_default_user_id`, name `aws_elasticache_user_name` (`default`) |
| Tenant user | id and name = the tenant key |
| Tenant policy | `<redis_name>-tenant-<tenant>-policy` |
| Log group | `/aws/redis/redis-<stem>` |
| Firehose role, S3 policy, stream | `role-<stem>`, `policy-firehose-s3-<stem>`, `firehose-<stem>` |

The replication group id, the users' ids and names, the user group id, the subnet group and
parameter group names, the security group's description and the secret's name are fixed when each
is created: a different value replaces it.

## Replication group

Node type `instance_type`, `cluster_size` nodes (or `cluster_mode_num_node_groups` shards of
`cluster_mode_replicas_per_node_group` replicas in cluster mode), Multi-AZ and automatic failover
from their inputs, engine `redis` at `engine_version`, a parameter group of `family` with
`parameter`, on `port`, in the subnet group created from `subnet_ids` (or the existing
`elasticache_subnet_group_name`; one of the two is required). Encrypted at rest with the cache key
and in transit, with no auth token: clients authenticate as a user of the module's user group.
Changes apply immediately. `snapshot_retention_limit` defaults to 0, which takes no automatic
snapshots. The upstream module creates no security group of its own; the replication group gets
the module's group plus `additional_security_group_ids_to_associate`.

## Security group

TCP `port` from `allowed_cidr_blocks` and, as a second rule, from `allowed_security_group_ids`;
each rule exists only when its list is non-empty. No egress rule is declared. The rules are inline,
so the group owns all of its rules. The root always adds the VPC's own range.

## Users, user group and secret

- The default user is switched off (`aws_elasticache_user_permission`, default `off -@all`) and
  needs no password. ElastiCache refuses a user group without a user named `default`, so a created
  default user must have that name; with `aws_existing_default_user` the module creates none and
  puts `redis_default_user_id` in the group as it is.
- The password user has `redis_user_access_string` (default `on ~* +@all`: every key and every
  command) and a 20-character password whose special characters come from `!&#^<>-`. The password
  is generated once, never rotated, and kept in the state and in the secret.
- Each tenant in `redis_tenants` is a user with the tenant's access string that authenticates
  through IAM. With `attach_policy_to_tenant_roles` (default) it also gets a policy allowing
  `elasticache:Connect` on the replication group as that user, attached to its `role_name`.
- The user group is created holding only the default user; associations add the others, one at a
  time after a pause behind the replication group (`packages/core/cloud/aws_redis_user_group_chain_test.go`
  holds them to that chain). The tenant associations are the last link and run concurrently with
  each other, so the root does not pass `redis_tenants`.
- The secret is named after the password user, holds JSON with `username` and `password`, is
  encrypted with the secret key (rotating, its policy delegating to IAM in the caller's account),
  and has a recovery window of 0.

## Logging

- `cloudwatch_logs_enabled` (default true): a log group keeping events for
  `cloudwatch_log_group_retention_in_days` (default 0, forever) receives both logs in `log_format`.
- Otherwise `firehose_logs_enabled`: both logs go to a Firehose stream that writes to the existing
  bucket `s3_log_bucket_name` under `s3_logs_prefix` (default
  `elasticachelogs/AWSLogs/<account id>/RedisLogs/<region>/`). Firehose needs `s3_logs_enabled` and
  the bucket name, and `s3_logs_enabled` needs Firehose; anything else stops the plan.
- A non-empty `log_delivery_configuration` is passed to the replication group in place of the
  module's own entries.

## Outputs

| Output | Value |
|---|---|
| `redis_primary_endpoint_address` | configuration endpoint in cluster mode, primary endpoint otherwise |
| `redis_reader_endpoint_address` | reader endpoint, or the primary when there is none |
| `redis_port` | port |
| `redis_replication_group_arn`, `redis_replication_group_cluster_name` | ARN and id of the replication group |
| `redis_member_clusters`, `redis_engine_version_actual`, `redis_host` | as the upstream module reports them |
| `redis_security_group_id`, `redis_security_group_name` | the module's security group |
| `redis_policy_documents_for_tenants` | each tenant's connect policy JSON, keyed by tenant |
| `redis_user_name` | the password user's name |
| `redis_secret_name`, `redis_secret_arn` | the credential secret |
| `redis_secret_kms_key_arn` | the key a reader of the secret needs to decrypt with |

The password itself is never an output.
