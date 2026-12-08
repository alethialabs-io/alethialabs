<!-- Moved out of the user docs (apps/docs, /self-host/terraform) by #5240: these are this repository's own deploy workflows, not a self-hoster's. -->

# Control-plane stacks in CI

## CI

Each stack has a workflow (`infra-cp-hetzner.yml`, `infra-cp-alibaba.yml`): the PR **`plan`** job
runs `tofu validate` + fmt/tflint/Trivy. Only `infra-cp-hetzner.yml` has an **`apply`** job, on push
to `main` (prod runs on Hetzner). `infra-cp-alibaba.yml` is **validate-only**, and `infra/cp-alibaba`
is a draft stack, not a supported self-host path.

The supported self-host stacks are `infra/selfhost/{aws,azure,gcp,hetzner}`. One workflow,
`infra-selfhost.yml`, covers them and their modules: `tofu validate`, fmt, tflint, Trivy and
`tofu test` with mock providers only, then `scripts/ci/selfhost-mutations.py`, which applies every
mutation in `<dir>/tests/mutations.json` and fails unless each assertion it claims fails, and fails
on any assertion no mutation claims. It references no secret. The `infra-cp-aws.yml`,
`infra-cp-gcp.yml` and `infra-cp-azure.yml` workflows were deleted with their stacks in #8994.

## Secrets per stack

### Hetzner — (`infra-cp-hetzner.yml`)
No GitHub secret. The `apply` job assumes the `alethia-cp-deployer` OIDC role
(`vars.CP_HETZNER_DEPLOYER_ROLE_ARN`), which authenticates the S3 state backend
(`alethia-tofu-state-…` · `hetzner/`) and reads `HCLOUD_TOKEN`, `CLOUDFLARE_API_TOKEN`,
`CLOUDFLARE_ZONE_ID`, `CLOUDFLARE_ACCOUNT_ID` and `DEPLOY_SSH_PUBLIC_KEY` from AWS Secrets Manager.

### Self-host stacks — (`infra-selfhost.yml`)
**None.** Plan-level only, every provider a `mock_provider`. A self-hoster applies these stacks in
their own account; they are not deployment targets of this repository. The applied proof of the AWS
and Azure stacks is planned as a separate, dispatch-only workflow (`selfhost-stack-proof.yml`, spec
D7). If one ever applies from CI, federate (the `infra/aws-oidc`, `infra/gcp-e2e` and
`infra/azure-e2e` patterns); never a static key.

### Alibaba — (`infra-cp-alibaba.yml`)
**None.** The workflow is validate-only and references no secret. `infra/cp-alibaba` is a
self-hosting option a user applies in their own account; it is not a deployment target of this
repository. The `apply` job it used to carry (behind `vars.INFRA_ALIBABA_APPLY`, on a static
`ALICLOUD_ACCESS_KEY` / `ALICLOUD_SECRET_KEY`) never applied anything and was removed on 2026-11-14.
If Alibaba becomes a real target, add a RAM OIDC role (the `infra/alibaba-e2e` pattern) and an
`AssumeRoleWithOIDC` apply job. Never reintroduce a static AccessKey.
