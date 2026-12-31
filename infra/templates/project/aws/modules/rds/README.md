<!--
SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
SPDX-License-Identifier: AGPL-3.0-only
-->

# modules/rds

Creates one Aurora cluster (PostgreSQL by default, with Serverless v2 capacity) through
`cloudposse/rds-cluster/aws` 2.6.0 (a copy in `rds-cluster/` with one added input; see its README), encrypted with a key of its own. It generates the
cluster's admin password and stores the admin credentials, and a second "extra" set of
credentials, in two Secrets Manager secrets encrypted with a second key of its own.

The root calls it as `module.rds_maindb[0]` when `create_rds` is true. The cluster, its instances,
its security group and rules, its DB subnet group, both parameter groups and the Enhanced
Monitoring role live inside the upstream module call at addresses that module chooses, so its
source and exact version are part of the state layout. A version change has to be checked with a
plan against a real state.

## Names

Name stem: `<region code>-<environment>-<project_name>`, for example `ue1-production-demo`. The
region code comes from `aws_region_code` when given (the root passes its own table's code),
otherwise from the table in `locals.tf`; a region with no code stops the plan.

| Thing | Name |
|---|---|
| Cluster identifier, its security group, DB subnet group and final-snapshot identifier | `rds-<stem>`, or `rds_cluster_name` when set |
| Cluster and instance parameter groups | name prefix: the cluster identifier and a dash |
| Instances | the cluster identifier, two generated words and the 1-based index |
| Enhanced Monitoring role | the cluster identifier and `-enhanced-monitoring` |
| Master secret | `rds-<stem>` (not changed by `rds_cluster_name`) |
| Extra secret | `rds-<stem>-extra` |
| Secret key alias | `alias/<stem>_rds_secret_key` |

The upstream module lower-cases the name and drops every character other than a letter, a digit
or a hyphen. A derived `rds-<stem>` may be at most 44 characters, so that the Enhanced Monitoring
role, `<identifier>-enhanced-monitoring`, fits IAM's 64. A longer one is cut to 36 characters,
trailing hyphens dropped, and given `-` and the first 7 hex characters of the full identifier's
sha256; one that fits is never changed. The limit is 44 whether or not the role is created, so
`rds_monitoring_role_enabled` never changes the identifier. A `rds_cluster_name` is never rewritten:
the plan stops when it does not start with a letter or is over 44 characters (63 without the role). Changing the identifier, the engine, the family, the admin user or the initial
database name of an existing cluster replaces it, and a replaced cluster is a lost database.

## Cluster

From `rds_config`: engine, engine mode, engine version, parameter-group family, number of
instances, port and initial database name. The caller decides every field; the module has no
default for it.

- Serverless v2 capacity `rds_scaling_config` (ACUs). While it is set, which it always is, every
  instance is `db.serverless` and `rds_instance_type` has no effect.
- Storage encrypted with the cluster key; `rds_storage_encrypted` must stay true.
- Admin user `rds_default_username` (default `postgres`) with the generated password, which the
  module manages (not RDS). IAM database authentication from `rds_iam_auth_enabled`.
- `rds_backup_retention_period` days of backups (default 5), log exports `rds_logs_exports`,
  cluster parameters `rds_cluster_parameters`, minor-version upgrades
  `rds_auto_minor_version_upgrade` (default off).
- Enhanced Monitoring every `rds_monitoring_interval` seconds (default 10) with a role the module
  creates (`rds_monitoring_role_enabled`), and Performance Insights (`rds_performance`, default on)
  encrypted with the cluster key and kept `rds_performance_retention` days (default 7).
- `rds_skip_final_snapshot` (default false): every deletion of the cluster, a destroy or a
  replacement, first takes a final snapshot named `<cluster identifier>-final-<suffix>`. The suffix
  is a `random_id` drawn once per cluster (it is in state and shown in the plan), so a cluster
  re-created under the same identifier gets a new name and its teardown is not refused over the
  first one's snapshot. The snapshot is kept, and billed for storage, until someone deletes it. The
  cluster's tags, the provider's default tags included, are copied onto every snapshot of it, the
  final one too, so a kept snapshot can be attributed and found by its project and environment.
- `rds_deletion_protection` (default null: on when `environment` is `production`, off otherwise).
  Both are in-place changes on an existing cluster. A protected cluster blocks an environment
  teardown: turn protection off with a reviewed apply (`rds_deletion_protection = false`) first. The
  runner refuses to plan or run a destroy while a database in the state is still protected, so a
  teardown does not stop half-way.
- Admitted: one ingress rule per entry of `rds_security_groups` and one for all of
  `rds_allowed_cidr_blocks`, on the database port. The number of group rules follows the list's
  length, so the length must be known when the plan is made. An entry may be null; that plans only
  in a refresh-only plan, which is the one case where the root passes it.
- Upstream defaults kept: egress open to all IPv4 and IPv6, backups `07:00-09:00` UTC, maintenance
  Wednesday `03:00-04:00` UTC, changes applied immediately, not
  publicly accessible, no rule for traffic inside the security group.

Tags: `rds_tags` on the cluster and everything the upstream module creates (it adds `Name`), and
on both secrets. The provider's default tags reach every taggable resource as well.

## Keys

- Cluster key: rotation on, the account's default key policy, no alias.
- Secret key: rotation on, and a policy of one statement that allows every KMS action to the root
  principal of `aws_account_id` (so IAM policies in that account decide who uses it). Alias as
  above.

## Credentials

- Master password: 32 characters without special characters, generated once and never rotated.
- Master secret: JSON with exactly `username` and `password`.
- Extra password: 32 characters without special characters, generated only when
  `rds_extra_credentials.password` is null. A given password must not be empty.
- Extra secret: JSON with exactly `username`, `password` and `database` (defaults `demouser` and
  `demodb`). The module only stores these values. Nothing here creates that user or database in
  the engine; that is a bootstrap step's job.

Both secrets are encrypted with the secret key and have no recovery window, so a destroy frees
their names at once.

## Outputs

| Output | Value |
|---|---|
| `rds_cluster_endpoint` | writer endpoint |
| `rds_cluster_reader_endpoint` | reader endpoint |
| `rds_cluster_port` | port |
| `rds_cluster_security_group_id` | ID of the cluster's security group |
| `rds_cluster_identifier` | cluster identifier |
| `rds_cluster_arn` | cluster ARN |
| `rds_cluster_resource_id` | cluster resource ID (`cluster-…`), the form an `rds-db:connect` ARN names; an empty string when absent |
| `rds_master_credentials_secret_arn`, `rds_master_credentials_secret_name` | the master secret |
| `rds_extra_credentials_secret_arn`, `rds_extra_credentials_secret_name` | the extra secret |
| `rds_credentials_kms_key_arn` | ARN of the secret key (not the cluster key) |

No password is an output.

## Tests

`module_rds.tftest.hcl` in the template root plans the module on its own and through the root,
with mocked providers. It pins the names, the keys and their policy, both secrets and their exact
JSON, every setting handed to the cluster module for the root's default call (through
`local.cluster`), the null admitted group in a refresh-only plan, and the plan-time refusals.
