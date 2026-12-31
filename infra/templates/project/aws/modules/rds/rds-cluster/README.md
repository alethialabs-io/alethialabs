<!--
SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
SPDX-License-Identifier: Apache-2.0
-->

# rds-cluster (a copy of cloudposse/terraform-aws-rds-cluster v2.6.0)

The `.tf` files here are
[cloudposse/terraform-aws-rds-cluster](https://github.com/cloudposse/terraform-aws-rds-cluster) at
tag `v2.6.0` (commit `03c1ad7f1a8d5c9fa3268913dfcc3fb2a5210391`), the version `../cluster.tf` called
from the registry before. They are licensed under the Apache License, Version 2.0; the licence text
is `LICENSES/Apache-2.0.txt` at the repository root. Only the upstream `.tf` files were copied: no
examples, tests or docs.

## Why a copy

Upstream names the cluster's final snapshot after the cluster identifier and offers no input to
change it. RDS refuses to delete a cluster whose final snapshot name is already taken, so tearing
down an environment a second time, after it was re-created under the same name, failed half-way
through the destroy while the first teardown's snapshot still existed. `../cluster.tf` now passes a
name that is unique to each cluster it creates.

## Changes from upstream

1. `variables.tf`: a new input, `final_snapshot_identifier`, default `""`.
2. `main.tf`: both `final_snapshot_identifier` arguments (`aws_rds_cluster.primary` and
   `aws_rds_cluster.secondary`) use that input when it is set, and the upstream expression
   otherwise.
3. `main.tf`, three indexes into counted blocks, rewritten in the forms
   `scripts/check-templates-refresh-safe.mjs` requires of every template file (a counted block with
   no instance in state is an empty tuple under `tofu plan -refresh-only`, and `[0]` aborts the
   plan): `random_pet.instance[0].id` and `data.aws_rds_reserved_instance_offering.default[0].id`
   become `one(<address>[*].id)`, and `module.rds_identifier[0].id` (in
   `aws_rds_cluster_instance.default`'s `identifier`) goes through the existence probe, falling back
   to `local.instance_identifier`. Each value is unchanged wherever the indexed instance exists.
4. `versions.tf` is renamed `terraform.tf`, the name every other module under
   `infra/templates/project` uses. A directory under `infra/` holding a `versions.tf` is an
   operator stack to `scripts/check-tfvars-safety.mjs`, which a module is not.
5. Every file: a header naming the source, its licence and this file.

Nothing else changed. Resource and module addresses are upstream's, so a cluster created through the
registry module plans no replacement through this copy. To move to a newer upstream version, copy its
`.tf` files and re-apply the changes above, then check the plan against a real state.
