<!--
SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
SPDX-License-Identifier: AGPL-3.0-only
-->

# azure-e2e

The maintainer **federated-identity stack** that enables the Azure T2 real-cloud nightly
(`.github/workflows/e2e-nightly.yml`, `provider=azure`) to stand up + tear down a genuine,
ephemeral **AKS estate** from `infra/templates/project/azure`. The Azure analogue of
`infra/aws-oidc`'s `alethia-e2e-nightly` role (BYOC A1.1) — this is **A2.2**.

| Object | Purpose |
|---|---|
| `azuread_application` + `azuread_service_principal` (`main.tf`) | The nightly's `ARM_CLIENT_ID` — **keyless** (no client secret) |
| `azuread_application_federated_identity_credential` (`main.tf`) | GitHub-OIDC federation, subject **exactly** `repo:<repo>:ref:refs/heads/<branch>`, audience `api://AzureADTokenExchange` |
| `azurerm_role_assignment` ×3 (`roles.tf`) | Contributor + User Access Administrator + AKS Cluster User — **subscription-scoped only** |
| `azuread_group` + `azuread_group_member` (`admin-group.tf`) | The **AKS admin group** (SP is a member) whose object id authorizes the runner's AAD token as cluster-admin |
| `azurerm_consumption_budget_subscription` + `azurerm_monitor_action_group` (`budget.tf`) | Monthly cost kill-signal (50/80/100 % actual + 100 % forecast) |
| `azurerm_user_assigned_identity` (`mysql-server-identity.tf`) | The standing MySQL **server** identity keyless azure·mysql runs attach (#8799). Holds Entra Directory Readers, granted once by a tenant admin; no federation, no RBAC role |

## Security model — the subscription is the boundary

A provisioning identity is inherently broad; you cannot enumerate a least-privilege action list for
"build + destroy a whole AKS estate" without it breaking on the next template change. AWS caps this
with a permissions boundary + region lock. **Azure has no permissions boundary.** So the wall here is
the **subscription**: every grant is scoped to `var.subscription_id` and nothing wider, and that
subscription **must be a dedicated e2e subscription** — the Azure analogue of a dedicated AWS account.

`User Access Administrator` is escalation-capable (the templates legitimately create role assignments
— external-dns + workload-identity federation — which Contributor forbids). That is exactly why the
subscription must be a throwaway: the SP can escalate only inside that blast radius. The real
containment — as on AWS — is the **ref-bound OIDC federation**: only trusted-branch Actions runs can
federate in, so *"who can run the nightly"* ≈ *"who has latent admin in the e2e subscription."*

Every guardrail is asserted in `checks.tf` (exact subject, subscription-scoped assignments, admin
group wired, budget capped).

## The AKS self-admin fix (why this stack has an admin group)

Managed AKS with AAD-integrated RBAC only renders its authorization block when
`admin_group_object_ids` is **non-empty** (`infra/templates/project/azure/modules/aks/main.tf`). On
the default (empty) the runner's short-lived AAD token **401s** the fresh API server → ArgoCD can't
be installed — the same "runner never authorized" failure seen on EKS/GKE. This stack outputs an
**Entra admin group** (with the e2e SP as a member); wiring its object id into the cluster JSON makes
`packages/core/cloud/azure_provider.go` (`resolveAKSAdminGroupObjectIDs`) set
`aks_admin_group_object_ids`, so the runner is authorized as cluster-admin **at create time**.

## Apply (once, with an admin identity)

This is a bootstrap: it creates an Entra app + subscription role assignments, so it needs an admin
(Owner or User Access Administrator + Application Administrator on the tenant) the first time.

```bash
az login

# 0. FIRST TIME ONLY — create the state storage account. This stack's state is remote (see
#    "Remote state"), and a stack cannot keep its state in an account it has not created yet.
cd infra/azure-e2e/bootstrap
cp terraform.tfvars.example terraform.tfvars     # same subscription_id + YOUR Entra object id
$EDITOR terraform.tfvars                         # then UNCOMMENT state_network_allowed_cidrs and
                                                 # answer it — `tofu plan` refuses until you do
printf 'terraform {\n  backend "local" {}\n}\n' > backend_override.tf   # FIRST apply only; `-backend=false` cannot plan
tofu init && tofu plan -out=bootstrap.tfplan && tofu apply bootstrap.tfplan
rm backend_override.tf bootstrap.tfplan                    # BEFORE the migrate init, or it stays on local
cp backend.hcl.example backend.hcl && $EDITOR backend.hcl   # names from `tofu output`
tofu init -backend-config=backend.hcl -migrate-state

cd infra/azure-e2e
# terraform.tfvars IS COMMITTED here (see .gitignore) and already carries e2e_github_environment.
# Two inputs are still yours:
printf 'subscription_id = "…"\n' >> terraform.tfvars           # the DEDICATED e2e subscription
printf 'e2e_budget_alert_emails = ["you@…"]\n' > emails.auto.tfvars   # gitignored; REQUIRED
printf 'entra_owner_object_ids = ["<your Entra object id>"]\n' > owners.auto.tfvars   # gitignored; REQUIRED
cp backend.hcl.example backend.hcl               # same account/container, key azure-e2e.tfstate
tofu init -backend-config=backend.hcl
tofu apply
```

`e2e_budget_alert_emails` has **no default**, deliberately, and for the same reason as its `aws-oidc`
twin: it feeds the action group's email receivers *and* `contact_emails` on every budget threshold,
so `[]` rendered a budget in the portal while silently unsubscribing the maintainer from their own
cost alerts. Without it `tofu plan` exits **1** with *"No value for required variable"*. Pass `[]`
explicitly to opt out.

`entra_owner_object_ids` has **no default** either (#4903). It is the `owners` list of the five Entra
objects (both applications, both service principals, the AKS admin group). These owners used to be
`data.azuread_client_config.current.object_id`, so whoever ran the plan became the only owner. A plan
as the agent service principal then planned to remove the maintainer from all five. A fixed list
makes the owners the same whoever plans, and a missing `owners.auto.tfvars` stops the plan.

## Remote state

State lives in a **versioned blob container** in the same dedicated e2e subscription as the identity
it describes — the Azure analogue of `infra/aws-oidc`'s S3 backend. What this stack owns is not
cheaply rebuilt: a fresh `azuread_application` means a new client id, and that id is already
published as the `E2E_AZURE_CLIENT_ID` repo variable the nightly gates on.

The backend is **partial** (`backend "azurerm" {}`), so the account and container are supplied at
init time from a gitignored `backend.hcl`. `use_azuread_auth = true` is required, not a preference:
the bootstrap creates the account with `shared_access_key_enabled = false`, so no storage key exists
to leak and state access is an Entra role assignment (`Storage Blob Data Contributor`) or nothing.

`bootstrap/` creates the resource group, the storage account and the container: blob versioning,
30-day soft delete on blobs and containers, TLS 1.2 floor, `prevent_destroy`. It also grants the
maintainers listed in `state_writer_principal_ids` — leave that empty and every `init` 403s — and the
service principals in `state_writer_service_principal_ids`, which defaults to the agent identity
`alethia-agent-ops` (Contributor on the subscription is control plane only, so without this its
`init` 403s too).

`state_network_allowed_cidrs` has **no default** (#3290). The account's `network_rules` read
`default_action = length(var.state_network_allowed_cidrs) > 0 ? "Deny" : "Allow"`, so while that
variable defaulted to `[]` the *unset* value chose the open posture. Required means a bare apply
exits **1** with *"No value for required variable"* — the posture is now written down rather than
inherited. It does **not** mean the account is closed: `[]` remains a legal input and still selects
`Allow`, which is the intended escape hatch for a maintainer whose laptop address moves. What is
never open either way is key access — the account has no shared key, so state is Entra-only.

**On `backend_override.tf`.** This stack shipped with an untracked, self-labelled TEMPORARY
`backend_override.tf` forcing `backend "local" {}`, because the azurerm backend needed a storage
account the stack had not created. `bootstrap/` is that storage account, so the override has no
remaining purpose: **delete it** as part of the migration, before re-initialising. If you delete it
afterwards, the init you already ran configured the local backend and the migration prompt never
appears. `infra/.gitignore` refuses to track override files so one can never be committed. Full
procedure: [`docs/testing/e2e-state-migration.md`](../../docs/testing/e2e-state-migration.md).

## Enable the Azure nightly (maintainer runbook)

```bash
# 1. Apply the stack (above).

# 2. Publish the three creds as repo Actions VARIABLES the nightly gates on (mirrors E2E_AWS_ROLE_ARN).
gh variable set E2E_AZURE_CLIENT_ID       -b "$(tofu output -raw e2e_azure_client_id)"
gh variable set E2E_AZURE_TENANT_ID       -b "$(tofu output -raw e2e_azure_tenant_id)"
gh variable set E2E_AZURE_SUBSCRIPTION_ID -b "$(tofu output -raw e2e_azure_subscription_id)"

# 3. Wire the AKS self-admin group object id (BYOC A2.2). The azure nightly reads it and drops it into
#    the cluster snapshot's provider_config.aks_admin_group_object_ids (test/e2e t2MergeAzureAdminGroup),
#    which azure_provider.go maps to the template's aks_admin_group_object_ids tfvar.
gh variable set ALETHIA_E2E_AZURE_ADMIN_GROUP_OBJECT_ID -b "$(tofu output -raw aks_admin_group_object_id)"
#    (Alternative: fold the object id straight into ALETHIA_E2E_CLUSTER_JSON as
#     {"cluster_admins":[{"username":"e2e","groups":["<object-id>"]}]} or
#     {"provider_config":{"aks_admin_group_object_ids":["<object-id>"]}} — both flow through.)

# 3b. Keyless azure·mysql (#8799): publish the standing MySQL server identity. A tenant admin must
#     ALSO grant it the Entra Directory Readers role once (principal: mysql_server_identity_principal_id);
#     this stack's applying identity cannot grant a directory role.
gh variable set E2E_KEYLESS_DB_AZURE_MYSQL_SERVER_IDENTITY -b "$(tofu output -raw mysql_server_identity_id)"

# 4. Kick a run + watch.
gh workflow run e2e-nightly.yml -f provider=azure
gh run watch "$(gh run list --workflow=e2e-nightly.yml -L1 --json databaseId -q '.[0].databaseId')"

# 5. Kill-drill: hard-cancel a run mid-provision, then confirm the always() sweeper reclaimed
#    everything (nothing billable survives; the sweeper fails the step on any leak).
ALETHIA_E2E_ENV=<run_id>-<attempt> ALETHIA_E2E_REGION=germanywestcentral \
  DRY_RUN=1 ./scripts/e2e/azure-cleanup.sh     # dry-run first, then without DRY_RUN

# 6. Gate = cron: once green + the kill-drill passes, add `azure` to the nightly cron matrix.
```

Until `E2E_AZURE_CLIENT_ID` is set, the Azure path of `e2e-nightly.yml` **green-skips** (mirrors the
AWS `E2E_AWS_ROLE_ARN` / Hetzner `HCLOUD_TOKEN` gates).

### Teardown guarantee

The nightly runs `scripts/e2e/azure-cleanup.sh` in an `always()` step. It pivots on the **resource
group**: the template's `rg-<project>-<env>` (handle-tagged `alethia:project-id=e2e-<env>`) plus the
AKS-managed node RG (`MC_…`). Deleting the RG cascades to everything inside it; the sweeper refuses to
delete any group that neither carries the handle tag nor embeds this run's unique `-<env>`, and fails
the step (`::error::`) on any billable survivor. `PREFLIGHT=1` sweeps prior-run orphans before
provisioning. See the script header for the full safety contract.

## Resource-group scope leg (opt-in)

`rg_scope_enabled = true` adds `rg-scope.tf`: a second identity holding the connector's Alethia
Provisioner role on ONE group (`<name_prefix>-rgscope`) and the read-only catalog role on the
subscription — nothing that writes above the group. The role is built from
`infra/connector/azure/permissions.json`, the source the customer setup is generated from.

After the apply, set the repo variables `E2E_AZURE_RG_CLIENT_ID` (output `e2e_rg_scope_client_id`)
and `E2E_AZURE_RG_NAME` (output `e2e_rg_scope_resource_group`), then dispatch `e2e-nightly` with
`provider = azure` and `azure_scope = resource_group`. The run first refuses itself if the identity
holds any assignment outside its group, then deploys and destroys: green means a group-scoped
connection deploys inside its group (AKS's own node resource group aside, which AKS creates).

