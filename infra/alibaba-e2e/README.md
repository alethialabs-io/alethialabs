<!--
SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
SPDX-License-Identifier: AGPL-3.0-only
-->

# alibaba-e2e

The **`alethia-e2e-nightly` RAM role** — the keyless identity the T2 real-cloud nightly
(`.github/workflows/e2e-nightly.yml`, `alibaba` provider) assumes via **AssumeRoleWithOIDC** to
provision + tear down a **genuine, ephemeral ACK estate** from `infra/templates/project/alibaba`
(ACK + VPC + NAT + SLB/ALB + CSI cloud disks + …). The Alibaba analogue of `infra/aws-oidc`'s
`alethia-e2e-nightly` role (BYOC A1.1) and `infra/gcp-e2e` / `infra/azure-e2e`.

| Resource | Purpose |
|---|---|
| `alicloud_ims_oidc_provider.github` | Trusts the **GitHub Actions** OIDC issuer (`token.actions.githubusercontent.com`), CA-fingerprint-pinned |
| `alicloud_ram_role.e2e` | `alethia-e2e-nightly` — trust bound **exactly** to `repo:<repo>:ref:refs/heads/<branch>` |
| `alicloud_ram_policy.e2e_provision` + attachment | Least-privilege **Custom** policy: `cs/ecs/vpc/slb/alb/eip:*` + `tag:*` (teardown) + the 3 non-escalating service-linked-role verbs |

Distinct from `infra/connector/alibaba`: that stack registers a RAM OIDC provider trusting the
**Alethia control-plane** issuer (a customer connecting their account); this one trusts **GitHub
Actions** so CI can provision the e2e estate. Two different IdPs, two different providers/roles.

## Security model — defense by guardrail

A provisioning identity is inherently broad — you can't enumerate a least-privilege action list for
"build + destroy a whole ACK estate" without it breaking on the next template change. So, mirroring
the AWS twin, the model is **defense by guardrail**, and every guardrail is asserted in `checks.tf`:

1. **Ref-bound OIDC trust** — only Actions runs whose OIDC `sub` is *exactly*
   `repo:<github_repo>:ref:refs/heads/<e2e_github_branch>` (default `main`) may assume the role.
   `StringEquals`, **never** `StringLike` — no PR, fork, or sibling branch/repo can match. `oidc:aud`
   (`sts.aliyuncs.com`) and `oidc:iss` are pinned too. This is the same non-wildcard subject binding
   `packages/core/verify/controls_alibaba.go` **ALI-OIDC-001** enforces on RRSA trusts.
2. **Least-privilege Custom policy** — service-scoped (`cs/ecs/vpc/slb/alb/eip:*`) plus `tag:*` (the
   teardown sweeper) and the narrow `ram:*ServiceLinkedRole*` grant ACK/NAT need on first use.
   **Never** a bare `*:*` and **never** an admin System policy (`AdministratorAccess` /
   `AliyunRAMFullAccess`) — the exact hard-fails **ALI-LEASTPRIV-001** blocks. (Service wildcards on
   `Resource:"*"` are an accepted *warn*, the same posture as the AWS role's `ec2:*`/`eks:*`.)

### Known limitation — no region lock, no permissions boundary (Alibaba gap)

Unlike AWS, **Alibaba RAM has no universal region condition key** (no `aws:RequestedRegion`
analogue) and **no permissions-boundary mechanism**. So this role cannot be region-fenced or
boundary-capped *in policy* the way the AWS e2e role is. Two things make that acceptable here:

- Alethia runs **no prod infrastructure in any Alibaba region**, so there is no prod blast radius to
  fence away (the AWS lock exists because that account is shared with prod state/SES/fleet). The
  `region` variable + `prod_regions` guard are kept as a tripwire for if that ever changes.
- The real wall is therefore the **ref-bound OIDC trust**: only trusted-branch runs execute here, so
  *"who can run the nightly"* ≈ *"who can push the e2e branch."* The **region-locked sweeper**
  (`scripts/e2e/alibaba-cleanup.sh`, scoped to `ALETHIA_E2E_REGION` + the unique per-run
  `alethia:project-id=e2e-<env>` tag) is the teardown guarantee.

**The account is dedicated (#8999).** The e2e nightly has its own Alibaba account: international
main account `5978387662820704`, owned by Alethia Labs. This is the Alibaba analogue of the
invariant-3 "separate hcloud account for e2e" decision, and the clean fix for the absent region and
boundary controls. `terraform.tfvars` pins that id, and `checks.tf` refuses an apply in any other
account. The TOVR-era account `5767983785483306` is retired for Alethia use.

### Cost guard — no native budget resource

The `aliyun/alicloud` provider exposes **no cost-budget resource** (no `alicloud_bss_budget`
equivalent to AWS `aws_budgets_budget`; `alicloud_cms_alarm` is a *metric* alarm, not a spend
budget). So the cost ceiling is enforced **out-of-band**:

- **Manual budget (do this once):** Alibaba Cloud console → **Expenses / Cost Management → Budgets**
  → create a monthly budget (e.g. **$100**) with actual-spend alerts at 50/80/100 %, notified to the
  maintainer. This is the Alibaba analogue of the AWS `e2e-budget.tf` SNS budget.
- **In-run guard:** the T2 harness pins the cheapest ACK node shape per provider
  (`ecs.e-c1m2.large` ×1, min disk — see `e2e-nightly.yml`), and the always()-teardown sweeper
  removes the run's resources no matter how the test ends. A leak surfaces as the manual budget's
  alert.

## Apply (with a short-lived admin AccessKey)

This stack creates RAM entities, so it needs an admin Alibaba identity. Keyless works only after
the stack exists. That identity is a RAM user, `alethia-tofu-bootstrap`, with `AliyunRAMFullAccess`.
The OIDC provider is an IMS resource, but its API actions are authorised under `ram:`. The user has
no console login, and it holds an AccessKey only while an apply is in progress:

1. In the RAM console, create an AccessKey for `alethia-tofu-bootstrap`.
2. Store it with `! pnpm creds --set alibaba-bootstrap`. Only the macOS Keychain holds it; it is never
   pasted into a file, a `-var` or a chat.
3. Plan, read the plan, then apply the saved plan:

```bash
cd infra/alibaba-e2e
cp backend.hcl.example backend.hcl                  # the platform S3 bucket, key alibaba-e2e/
export AWS_PROFILE=alethia-sso                      # the S3 backend's credentials (aws sso login first)
pnpm creds alibaba-bootstrap -- tofu init -backend-config=backend.hcl
pnpm creds alibaba-bootstrap -- tofu plan -out=tfplan
# Read the plan. On a fresh account expect 5 to add: alicloud_ims_oidc_provider.github,
# alicloud_ims_oidc_provider.e2e_broker[0], alicloud_ram_role.e2e, alicloud_ram_policy.e2e_provision
# and alicloud_ram_role_policy_attachment.e2e_provision. Expect nothing to change or destroy.
pnpm creds alibaba-bootstrap -- tofu apply tfplan
```

4. Delete the AccessKey in the RAM console. Then remove it from the Keychain with
   `security delete-generic-password -s alethia-creds -a alibaba-bootstrap/ALICLOUD_ACCESS_KEY`, and the
   same for `alibaba-bootstrap/ALICLOUD_SECRET_KEY`. The next change to this stack repeats steps 1 to 4.

The broker trust (`e2e-broker.tf`) is applied in the same run. That is safe because the issuer
already serves at `https://e2e-issuer.alethialabs.io` (infra/e2e-issuer/README.md, the runbook).

### Account set-up that is not in this stack

- **ACK activation and default roles.** ACK must be activated once (`aliyun cs POST /service/open
  --type propayasgo`; free, and `ORDER.OPEND` means it already is), or every cluster create fails with
  `ErrorNotEnabled`. `AliyunCSDefaultRole`, `AliyunCSManagedKubernetesRole`, `AliyunCSManagedSecurityRole`
  and the rest of the roles Container Service uses (the list is `ackAccountSetup` in
  `infra/connector/alibaba/permissions.json`) are created by the ACK console's one-time authorization
  prompt, or by the connector setup script. ACK answers no request, not even a read, until they exist.
  Confirm with `aliyun ram GetRole --RoleName AliyunCSDefaultRole`.
- **The monthly budget.** Console only; see "Cost guard" above.

## Remote state

State lives in the **Alethia platform account's versioned S3 bucket**
`alethia-tofu-state-270587882865`, under the key `alibaba-e2e/terraform.tfstate`, with
`use_lockfile = true`. `infra/aws-e2e` and `infra/e2e-issuer` use the same bucket. The backend is
partial (`backend "s3" {}`); the settings come from a gitignored `backend.hcl` copied from
`backend.hcl.example`. The maintainer's `alethia-sso` session authenticates it, so there are no state
keys.

It is not an OSS bucket in the Alibaba account, for three reasons:

1. RAM, IMS and STS are free, but OSS is a paid service. A state bucket there would make the keyless
   setup wait for the account's billing and verification.
2. The OSS backend locks only if a TableStore instance is also stood up. `use_lockfile` locks with
   nothing extra.
3. The admin AccessKey is deleted after each apply. State in that account would then be unreachable
   until a new key is created.

The state holds no secret. The alicloud provider reads the AccessKey from the environment, so it is
never written to the state or to a plan.

## Enable the Alibaba nightly (maintainer)

```bash
# 1. Apply the stack as in "Apply" above (plan, read, apply the saved plan, delete the AccessKey).
#    `tofu output` below reads only the S3 state, so it needs AWS_PROFILE=alethia-sso and no Alibaba key.

# 2. Publish the outputs as the repo Actions VARIABLES the nightly gates on. Until E2E_ALIBABA_ROLE_ARN
#    is set, the alibaba path of e2e-nightly.yml green-skips (mirrors the hetzner HCLOUD_TOKEN gate).
gh variable set E2E_ALIBABA_ROLE_ARN          -b "$(tofu output -raw E2E_ALIBABA_ROLE_ARN)"
gh variable set E2E_ALIBABA_OIDC_PROVIDER_ARN -b "$(tofu output -raw E2E_ALIBABA_OIDC_PROVIDER_ARN)"

# 3. Create the manual monthly budget in the Alibaba console (see "Cost guard" above).

# 4. Dispatch a manual run and watch it (provision → prove → destroy):
gh workflow run e2e-nightly.yml -f provider=alibaba
gh run watch "$(gh run list --workflow=e2e-nightly.yml -L1 --json databaseId -q '.[0].databaseId')"

# 5. Kill-drill the teardown guarantee: cancel a run mid-apply, then confirm the always()-step
#    sweeper (scripts/e2e/alibaba-cleanup.sh) removed everything. From an admin shell:
DRY_RUN=1 ALETHIA_E2E_ENV="<run_id>-<attempt>" ALETHIA_E2E_REGION=eu-central-1 \
  ALETHIA_E2E_PROJECT=alethia-nl ./scripts/e2e/alibaba-cleanup.sh   # list-only; expect "none" everywhere

# 6. Gate = cron: once a manual run is green AND the kill-drill leaves nothing, Alibaba joins the
#    nightly cron matrix automatically (the gate flips on E2E_ALIBABA_ROLE_ARN being set).
```

The nightly's token-request step MUST mint the GitHub OIDC token with audience **`sts.aliyuncs.com`**
(the `oidc_audience` this provider pins). The `id-token: write` permission used to assume the role
lives only on `e2e-nightly.yml`, which triggers **solely on `schedule` / `workflow_dispatch`** —
never `pull_request` (program invariant 1).

## Notes on provider spellings (validated)

- The OIDC provider resource is **`alicloud_ims_oidc_provider`** (the `ims` service), not
  `alicloud_ram_oidc_provider` — matching `infra/connector/alibaba/main.tf`.
- The role trust attribute is **`assume_role_policy_document`** (a JSON string), the writable
  spelling `controls_alibaba.go` parses (`parseALITrust`). The principal key is **`Federated`** and
  the action **`sts:AssumeRole`** — the Alibaba OIDC-federation shape `isALIFederatedTrust` keys on
  (same as `alethia-alibaba-setup.sh`).
