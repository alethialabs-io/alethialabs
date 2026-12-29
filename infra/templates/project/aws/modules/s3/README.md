<!--
SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
SPDX-License-Identifier: AGPL-3.0-only
-->

# modules/s3

Creates one S3 bucket per entry of `bucket_configuration`, through the published
`cloudposse/s3-bucket/aws` module (3.1 line). A bucket can have its own IAM user.

## Names

| Thing | Name |
|---|---|
| Bucket | `<project_name>-s3-<region code>-<environment>-<bucket_name_suffix>` |
| IAM user | the bucket name |
| Access key in SSM | `/<project_name>-s3-<region code>-<environment>-s3-user/<bucket name>/access_key_id` and `.../secret_access_key` |
| Access-log prefix | `<bucket name>/` in `logging_bucket_name` |

The region code is three characters, for example `ue1` for `us-east-1`. The root passes it as
`region_code`; without it the module looks `region` up in its own table.

`bucket_name_suffix` is the bucket's key in state. Changing it replaces the bucket.

## Behaviour

- The four public access block switches default to on.
- With `aws:kms` or `aws:kms:dsse` the AWS-managed S3 key is used.
- Object ownership keeps ACLs in force, so `acl_type` applies.
- A bucket is not force-destroyable: a destroy fails while it holds objects.
- The IAM user gets object put, get and delete, object ACL put, bucket listing, multipart upload
  listing and abort, and bucket location on this bucket only.
- `store_access_key_in_ssm` (default true) writes the user's access key to SSM. When false the key is
  kept only in state; this module does not output it.
- `privileged_principal_arns` and `privileged_principal_actions` add a bucket policy statement per
  principal, on the bucket and the listed key prefixes.

## Outputs

`bucket_name`, `bucket_arn` and `regional_domain_name` are lists ordered by suffix. The
`*_by_suffix` outputs carry the same values keyed by suffix. `user_enabled`, `user_arn`,
`user_name`, `access_key_id_ssm_path` and `secret_access_key_ssm_path` are keyed by suffix.
