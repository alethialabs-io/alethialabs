<!--
SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
SPDX-License-Identifier: AGPL-3.0-only
-->

# Project templates

One OpenTofu root module per cloud. A project template is what the runner plans and applies to
build one environment of a project: its network, cluster, and the data services and registries the
design asks for.

## What is here

| Directory | Builds |
|---|---|
| `aws/` | EKS on AWS, with the VPC, databases, caches, queues, buckets, registries and DNS around it |
| `gcp/` | GKE on Google Cloud |
| `azure/` | AKS on Azure |
| `hetzner/` | Talos Kubernetes on Hetzner Cloud |
| `alibaba/` | ACK on Alibaba Cloud |
| `civo/` | Managed Kubernetes on Civo |
| `local/` | A `kind` cluster, used to exercise the provisioning path with no cloud account |

Beside them:

- `plan-shape.json` names the test runs whose planned resource addresses are snapshotted.
- `knob-exclusions.yaml` records each template variable that is deliberately not offered in the
  console.
- `CUSTOMIZABILITY-PARITY.md` tracks which settings each cloud's template exposes.

`aws/`, `civo/`, `hetzner/` and `local/` carry their own README for what is specific to them.

## How a template is used

1. The runner images copy the template directories and run `tofu init` on them at build time
   (`apps/runner/Dockerfile` and the per-cloud `apps/runner/Dockerfile.<cloud>`), so a job starts
   from an initialised copy with providers and modules already present. Each template's
   `.terraform.lock.hcl` is tracked and decides the provider versions.
2. For a job, the console turns the project's design into input values
   (`packages/core/cloud/<cloud>_provider.go`), and the runner writes them next to a copy of the
   template as `tofu.tfvars.json`.
3. The runner runs `tofu plan -out` and applies that saved plan (`packages/core/tofu`,
   `packages/core/provisioner`). It reads the root outputs afterwards, which is why a template's
   variable names, output names and resource names are a contract with the rest of the repository.

A template is not meant to be applied by hand with a hand-written variables file.

## Tests

Each template's tests are the `*.tftest.hcl` files at its root. They run in plan mode against
mocked providers, so they need no credentials:

```sh
cd infra/templates/project/<cloud>
tofu init -backend=false
tofu validate
tofu test
```

Tests live at the template root because `tofu test` does not run test files placed inside
`modules/`. A test that needs a module's planned resources loads that module directly with a
`module` block in the run.

`node scripts/ci/plan-shape.mjs --cloud <cloud>` compares the planned resource addresses of the
runs in `plan-shape.json` with the snapshots in `<cloud>/testdata/plan-shape/`; `--update` rewrites
them.

## Guards

`.github/workflows/infra-templates.yml` runs, for every template, `tofu fmt -check`, `tofu init`,
`tofu validate`, tflint and a Trivy configuration scan (through `.github/actions/iac-checks`),
`tofu test`, and the plan-shape comparison. The OpenTofu version it uses comes from
`packages/core/compat/matrix.json`.

The repository-level checks that read this directory:

| Command | Checks |
|---|---|
| `pnpm check:templates-single-owner` | a relationship is set either inline or by a separate attachment resource, never both |
| `pnpm check:templates-refresh-safe` | references to optional modules survive a refresh-only plan |
| `scripts/check-templates-plan-safe.sh` | no provider is configured from a value known only after apply, so a saved plan can be applied |
| `pnpm check:template-docs` | the docs pages name template files that exist |
| `pnpm -F console check:template-knobs` | every template variable is reachable from the console or has a recorded decision in `knob-exclusions.yaml` |
| `pnpm -F console check:template-parity` | a variable in one cloud's template is present in the others or accounted for |
| `pnpm -F console check:tofu-lockfiles` | each template's provider lock file is tracked and complete |

The shared lint configuration is `infra/.tflint.hcl`, and the policies applied to planned changes
are in `infra/policy/plan`.
