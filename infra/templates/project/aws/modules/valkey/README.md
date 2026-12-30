<!--
SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
SPDX-License-Identifier: AGPL-3.0-only
-->

# modules/valkey

Creates one ElastiCache Serverless cache running Valkey, through
`terraform-aws-modules/elasticache/aws//modules/serverless-cache` (pinned to 1.11.2), behind a
security group that admits the cache port only from named security groups. Optionally it creates a
cache user with a generated password, a user group holding it, and a Secrets Manager secret with
the credentials (`lgallard/secrets-manager/aws`, pinned to 0.6.2).

The root calls it as `module.valey[0]` when `create_elasticache_valkey` is true. Both upstream
module calls hold resources at addresses the upstream modules choose, so their sources and versions
are part of the state layout.

## Names

Name stem: `<region code>-<environment>-<product_name>`, for example `ue1-production-demo`. The
region code comes from `aws_region_code` when given, otherwise from the table in `locals.tf`; a
region with no code stops the plan.

| Thing | Name | Limit |
|---|---|---|
| Cache | `<stem>-valkey` | 40 characters |
| Cache user (id and name), and the secret | `<stem>-valkey-user` | 40 characters, letters, digits and single hyphens |
| User group | `<stem>-valkey-grp` | 40 characters |
| Security group | `security_group_name`, default `valkey-serverless-sg` | |

A cache name, user id or user group id over 40 characters is cut to 32, trailing hyphens dropped,
and given `-` and the first 7 hex characters of the full name's sha256, so it fits whatever the
inputs. A name that fits is never changed. The user id must still start with a letter and hold only
lower-case letters, digits and single hyphens; the plan stops otherwise.

The security group's default name is fixed, so two caches in one VPC collide on it. Give the
second one its own `security_group_name`. Renaming an existing group replaces it.

## Cache

Engine `valkey`, major version `engine_version` (default `7`), at most `data_storage_max` GB
(default 2) and `ecpu_per_second_max` ECPU per second (default 1000), a daily snapshot at
`snapshot_time` UTC (default `05:00`), `snapshot_retention_limit` days of snapshots when set, in
`subnet_ids`, behind the module's security group, with the module's user group when one is
created. Data is encrypted with the service's default key.

Tags on the cache: `Name` = `<product_name>-<environment>-valkey`, `Environment`, `Product`, and
`NamePrefix` = the name stem.

## Security group

One ingress rule, TCP 6379 from `redis_allowed_security_group_ids` and from no address range (an
empty list admits nobody), and egress to anywhere. The rules are inline, so the group owns all of
its rules.

## User, group and secret

Only with `create_valkey_user_and_secret` (default true):

- a 20-character password whose special characters come from `!&#^<>-`. It is generated once,
  never rotated, and kept in the state and in the secret;
- a user that authenticates with that password, with `user_access_string` (default
  `on ~* +@all`: every key and every command);
- a user group holding that user, attached to the cache;
- a secret named after the user whose value is JSON with `username` and `password`, encrypted with
  the account's default key. `secret_recovery_window_in_days` defaults to 0, so a destroyed
  environment can be created again under the same name at once.

Without it the cache has no user group.

## Outputs

| Output | Value |
|---|---|
| `valkey_primary_endpoint_address` | endpoint host name |
| `valkey_reader_endpoint_address` | read-only endpoint host name |
| `valkey_port` | endpoint port |
| `cache_arn` | ARN of the cache |
| `security_group_id` | ID of the cache's security group |
| `user_name` | cache user name, or null |
| `user_group_id` | user group ID, or null |
| `secret_name`, `secret_arn` | the credential secret, or null |

The password itself is never an output.
