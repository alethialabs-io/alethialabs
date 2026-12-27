<!--
SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
SPDX-License-Identifier: AGPL-3.0-only
-->

# modules/ecr

Creates one ECR repository per entry of `ecr_names_map`, through the
`terraform-aws-modules/ecr/aws` module (pinned to 2.4.0), with per-repository image settings and a
lifecycle policy that always holds a valid document.

The root calls it as `module.ecr`, always; `ecr_create_repository` decides whether anything is
built. Each repository is `module.ecr.module.ecr["<logical key>"]` in state, so the logical key,
the upstream source and the upstream version are all part of the state layout.

## Names and tags

| Thing | Formula | Example (`demo`, `production`, `us-east-1`, base `app-images`) |
|---|---|---|
| Repository | `<project_name>-<base>`, or `<base>` with `ecr_prefix_with_projectname = false` | `demo-app-images` |
| `name` tag | `<region code>-<environment>-<project_name>` | `ue1-production-demo` |

Every repository carries `resources_tags` plus `component = ecr`, `env`, `name` and `repo-base`
(the base name); the four module tags win a shared key. The region code comes from
`aws_region_code` when given, otherwise from the table in `locals.tf`. A region with no code stops
the plan.

The composed name is checked at plan time: 2 to 256 characters, lower-case letters and digits with
single `.`, `_` or `-` separators.

## Image settings

For each repository:

- named in `ecr_repo_settings`: both settings come from the entry, and a field the entry leaves out
  is true. Naming a repository there therefore opts it out of both project-wide defaults;
- otherwise: `ecr_repository_image_tag_mutability` and `ecr_repository_image_scan_on_push`.

The resolved values are the `image_settings` output.

## Lifecycle policy

`ecr_repository_lifecycle_policy` when it is neither null nor empty, otherwise the built-in policy:

1. untagged images expire 14 days after they were pushed;
2. of all images, tagged or untagged, only the newest 30 are kept.

`ecr_create_lifecycle_policy` (default true) decides whether it is attached. The document is the
`lifecycle_policy_document` output, present even when no repository is built.

## Access

The upstream module writes the repository policy:

- pull and describe for `ecr_repository_read_access_arns` plus `ecr_repository_read_write_access_arns`,
  or for the account root when both lists are empty (the account's IAM policies then decide);
- push for `ecr_repository_read_write_access_arns`, when that list is not empty.

## Other inputs

- `ecr_repository_type`: `private` (default) or `public`.
- `ecr_repository_encryption_type`: `AES256` (default), `KMS` or `KMS_DSSE`. A KMS type uses the
  AWS-managed key.
- `ecr_repository_force_delete`: default false, so a repository that still holds images cannot be
  destroyed.
- `ecr_manage_registry_scanning_configuration`, `ecr_registry_scan_type`, `ecr_registry_scan_rules`:
  the registry scanning configuration is one setting per account and region. Each repository
  instance would manage it, so turning it on is accepted only with a single repository.

## Outputs

| Output | Value |
|---|---|
| `repository_names` | list of repository names, in sorted logical-key order |
| `repository_names_map` | repository name by logical key |
| `repository_urls_map` | repository URL by logical key |
| `lifecycle_policy_document` | the lifecycle policy handed to every repository |
| `image_settings` | resolved tag mutability and scan-on-push by logical key |
