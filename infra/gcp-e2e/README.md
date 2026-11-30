<!--
SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
SPDX-License-Identifier: AGPL-3.0-only
-->

# gcp-e2e

The **GitHub-OIDC → GCP Workload Identity Federation** stack that lets the T2 real-cloud nightly
(`.github/workflows/e2e-nightly.yml`, `provider=gcp`) stand up + tear down a **genuine, ephemeral
GKE cluster** from `infra/templates/project/gcp`. This is the GCP enabler for BYOC **A2.1** — the
third real-provisioning cloud after Hetzner (#1) and AWS (#2, `infra/aws-oidc`).

It is the GCP analogue of `infra/aws-oidc/e2e-nightly.tf` + `e2e-budget.tf`, translated to Google
WIF. A provisioning identity is inherently broad — you can't enumerate a least-privilege action list
for "build + destroy a whole GKE estate" without it breaking on the next template change. So the
security model is **defense by guardrail**, and every guardrail is asserted in `checks.tf`:

1. **Ref-bound WIF trust** — the Workload Identity Pool **provider** carries an attribute
   **condition** admitting only GitHub tokens whose `repository` is *exactly* `github_repo` **AND**
   whose `ref` is *exactly* `e2e_github_ref` (CEL `==`, exact match — never a prefix/glob). PRs,
   forks, and sibling branches mint a token the provider **rejects at the exchange**. The
   provisioner SA is impersonable only by the repo-scoped `principalSet` (ref pinned by the provider).
2. **Estate roles = the customer connector's roles** — the SA gets the *same* enumerated predefined
   roles a real customer connection grants (`infra/connector/gcp/main.tf`), led by
   `roles/container.admin`. **GKE self-admin works through `container.admin`** — no template RBAC
   change is needed (contrast the AWS EKS access-entry gap that blocked managed EKS). So the nightly
   proves exactly what a customer's connection would.
3. **Dedicated project** — applied into `alethia-labs-e2e` (see [The project](#the-project)), a
   project that holds this stack and the e2e runs and nothing else. Keep it that way: the
   provisioner's roles are project-wide (`iam.serviceAccountAdmin`/`serviceAccountUser`,
   `storage.admin`, `secretmanager.admin`, …), so anything else placed in it is within the e2e SA's
   reach, and its spend would count against this stack's budget.
4. **Monthly Budget + Pub/Sub** (`e2e-budget.tf`) — a cost kill-signal at 50/80/100 % actual + 100 %
   forecast of `e2e_monthly_budget_usd` (default \$100), scoped to the e2e project, publishing
   onto a Pub/Sub topic (hang an automated kill-switch off it later).

## Files (one component per file)

| File | What |
|---|---|
| `versions.tf` / `provider.tf` | Pinned `hashicorp/google ~> 6.0`; provider + `data.google_project.this`. |
| `backend.tf` / `backend.hcl.example` | Partial `gcs` backend — the bucket is supplied at init time, not hardcoded. |
| `bootstrap/` | The one-resource stack that creates that bucket. Applied **first**. |
| `apis.tf` | Enables the federation + estate + billing APIs up-front. |
| `variables.tf` | `project_id`, `region` (validated ≠ prod), `github_repo`, `e2e_github_ref`, WIF ids, `billing_account_id`, `e2e_monthly_budget_usd`. |
| `e2e-nightly.tf` | WIF pool + ref-bound OIDC provider + provisioner SA + estate roles + `workloadIdentityUser` binding. |
| `e2e-budget.tf` | Cloud Billing budget (project-scoped) + Pub/Sub topic + publisher binding. |
| `outputs.tf` | `e2e_gcp_wif_provider`, `e2e_gcp_sa_email`, budget topic, project number. |
| `checks.tf` | Invariant `check` blocks (ref-bound condition, `container.admin` bound, budget cost-capped + project-scoped, region ≠ prod). |

## The project

| | |
|---|---|
| Project | `alethia-labs-e2e` (number `966267209884`), organization `borislav-org` |
| Billing account | `0165DA-17F144-CD91F1` ("Alethia Billing") |
| State bucket | `alethia-tofu-state-alethia-labs-e2e` (+ `-logs`), created by `bootstrap/` |

Both stacks read these from their **committed** `terraform.tfvars`. The stack moved here on
2026-11-30, when the founder ruled that every cloud runs in an Alethia-owned account and that the
e2e stack gets a DEDICATED project of its own; the former e2e project's billing account is closed,
so nothing can be provisioned there.

**The move starts from fresh state.** The old project's local `terraform.tfstate` (and the
gitignored `backend_override.tf` beside it, in any checkout that still has them) describe the
FORMER project. Never plan against it, and never `-migrate-state` it into the new bucket: every
resource in it would be planned for replacement into the new project, and the destroys would run
against a project whose billing is closed. Move both files out of the stack directory before the
first `tofu init` against the new bucket.

## Remote state

State lives in a **versioned GCS bucket** in the same e2e project as the identity it
describes — the GCP analogue of `infra/aws-oidc`'s S3 backend, and for the same reason: what this
stack owns (a WIF pool and provider, the provisioner SA and its project role bindings, a Pub/Sub
topic, a **billing budget**) has to be imported back resource by resource if the state is lost, and
only the machine holding the file can apply at all.

The backend is **partial** (`backend "gcs" {}`), so the bucket is supplied at init time from a
gitignored `backend.hcl`. The admin's Application Default Credentials authenticate it — no static
state keys. The GCS backend locks natively; there is no lock table to configure.

`bootstrap/` creates the bucket and nothing else: versioned, uniform bucket-level access,
public access prevented, `prevent_destroy`. It keeps its own state in that bucket after one
two-phase init. Migration of an existing local state is a maintainer act, written out in
[`docs/testing/e2e-state-migration.md`](../../docs/testing/e2e-state-migration.md).

## Enable the GCP nightly (maintainer)

**Apply only on the maintainer's instruction, from a plan that was read** — it mints broad IAM. Run
it as a project owner of the e2e project. The provider and the GCS backend both accept a
short-lived token in `GOOGLE_OAUTH_ACCESS_TOKEN`, which is what the `gcp-alethia` credential
profile exports (`pnpm creds gcp-alethia -- <cmd>`; the token lives about an hour, so wrap each
command). Both stacks' inputs are in their committed `terraform.tfvars` — do not copy the
`.example` files over them.

```bash
# 0. FIRST TIME ONLY — create the state bucket. This stack's state is remote (see "Remote state"),
#    and a stack cannot keep its state in a bucket it has not created yet.
cd infra/gcp-e2e/bootstrap
printf 'terraform {\n  backend "local" {}\n}\n' > backend_override.tf   # FIRST apply only; `-backend=false` cannot plan
tofu init && tofu plan -out=bootstrap.tfplan    # expect 3 to add: the bucket, its -logs sink, the sink's writer
tofu apply bootstrap.tfplan
rm backend_override.tf bootstrap.tfplan                    # BEFORE the migrate init, or it stays on local
cp backend.hcl.example backend.hcl             # bucket = `tofu output -raw state_bucket`
tofu init -backend-config=backend.hcl -migrate-state     # moves the BOOTSTRAP's own new state in

cd infra/gcp-e2e
ls terraform.tfstate* backend_override.tf 2>/dev/null && echo 'OLD PROJECT STATE PRESENT — move it out first'
cp backend.hcl.example backend.hcl             # same bucket, prefix gcp-e2e

# A brand-new project does not have Cloud Resource Manager on, and the provider bills its plan-time
# read of `data.google_project.this` to THIS project (user_project_override), so the very first plan
# fails with SERVICE_DISABLED before apis.tf can enable anything. Turn that one API on by hand, once
# (apis.tf then adopts it, with disable_on_destroy = false):
gcloud services enable cloudresourcemanager.googleapis.com --project=alethia-labs-e2e

tofu init -backend-config=backend.hcl          # NOT -migrate-state: this stack starts from empty state
tofu plan -out=tfplan                          # expect 61 to add, 0 to change, 0 to destroy
tofu apply tfplan    # WIF pools/providers + SAs + estate roles + budget + spend reporter

# Publish the two repo Actions VARIABLES the nightly needs. Set the SA one FIRST: only the
# provider var is the gate, so setting it first enables the leg and then fails it with an
# empty `service_account`.
gh variable set E2E_GCP_SA_EMAIL     -b "$(tofu output -raw e2e_gcp_sa_email)"
gh variable set E2E_GCP_WIF_PROVIDER -b "$(tofu output -raw e2e_gcp_wif_provider)"   # the gate — set LAST
```

After a move to a new project, every variable that names the project or its number is stale, not
only those two: `E2E_GCP_EXTERNAL_DNS_SA` (`e2e_gcp_external_dns_sa_email`),
`E2E_KEYLESS_DB_GCP_APP_SA` (`e2e_gcp_keyless_app_db_sa_email`), `E2E_GCP_BROKER_WIF_AUDIENCE`
(`e2e_broker_gcp_wif_audience`), and the spend report's `SPEND_GCP_*` set
(`scripts/spend-report/README.md`, step 4) in every repo that runs it.

The workflow reads exactly `vars.E2E_GCP_SA_EMAIL` and `vars.E2E_GCP_WIF_PROVIDER` (job `env:` and the
`google-github-actions/auth` step). Full procedure — dispatch, kill-drill, then the gate — is in
[`docs/testing/e2e-nightly-enablement.md`](../../docs/testing/e2e-nightly-enablement.md).

Until `E2E_GCP_WIF_PROVIDER` is set, the GCP path of `e2e-nightly.yml` **green-skips** (mirrors the
Hetzner `HCLOUD_TOKEN` / AWS `E2E_AWS_ROLE_ARN` gates). `id-token: write` (used to mint the GitHub
OIDC token WIF exchanges) lives only on `e2e-nightly.yml`, which triggers **solely on `schedule` /
`workflow_dispatch`** — never `pull_request` (program invariant 1).

If budget Pub/Sub notifications don't arrive, check the publish grant on the topic: the stack sets
it for `billing-budget-alert@system.gserviceaccount.com` (see the publisher-binding section below).

## Kick the tyres, then flip cron on

```bash
# 1. One manual GCP run (dispatch). Watch it provision → verify → tear down.
gh workflow run e2e-nightly.yml -f provider=gcp
gh run watch "$(gh run list -w e2e-nightly.yml -L1 --json databaseId -q '.[0].databaseId')"

# 2. KILL-DRILL — cancel mid-apply and confirm the guaranteed sweep leaves ZERO billable resources:
#    the always() teardown runs scripts/e2e/gcp-cleanup.sh scoped to alethia_project-id=e2e-<run>.
#    Then verify by hand (scope-locked, never project-wide):
gcloud container clusters list --filter="resourceLabels.alethia_project-id=e2e-<run_id>-<attempt>"
gcloud compute instances  list --filter="labels.alethia_project-id=e2e-<run_id>-<attempt>"

# 3. Once a green run + a clean kill-drill are proven, add gcp to the cron matrix (the workflow PR
#    owns that edit) — the gate var already in place means cron picks it up.
```

## The budget publisher binding (#1871)

On a fresh project the apply CREATES `google_pubsub_topic_iam_member.e2e_budget_publisher[0]`; no
import is needed. The import below is only for a project where the Cloud Console's budget UI
granted it out of band first (as on the former e2e project) — there the binding is real in the
cloud and absent from state, and an apply without the import COLLIDES rather than converges.

```bash
tofu import 'google_pubsub_topic_iam_member.e2e_budget_publisher[0]' \
  "projects/alethia-labs-e2e/topics/alethia-e2e-nightly-budget-alerts roles/pubsub.publisher serviceAccount:billing-budget-alert@system.gserviceaccount.com"
```

The `[0]` is not optional — the resource is `count`-gated on `budget_publisher_binding_enabled`.
The id is space-separated: `projects/<p>/topics/<t> <role> <member>`.

**The principal is `billing-budget-alert@`, not `billing-budgets@`.** #1871 measured that
`billing-budgets@system.gserviceaccount.com` does not exist and concluded the grant was
uncreatable. It was unaddressable — that was the wrong name. Verify before importing:

```bash
gcloud pubsub topics get-iam-policy \
  projects/alethia-labs-e2e/topics/alethia-e2e-nightly-budget-alerts
```

**Why this matters more than a tidy state file:** gcp has NO pre-apply spend ceiling —
`ALETHIA_COST_CEILING_MONTHLY_USD` is wired for aws alone — so this budget is gcp's only cost
signal, and everything else rests on teardown working.

## The guaranteed sweeper — `scripts/e2e/gcp-cleanup.sh`

The nightly runs it in an `always()` step (fail-closed: a GCP run with no executable sweeper is a
HARD error). It is scope-locked to this run's unique `alethia_project-id=e2e-<ENV>` label (and
secondary GKE-`goog-k8s-cluster-name` / VPC-name binds for the out-of-band GKE node MIGs,
CSI `pvc-*` disks, and LoadBalancer front-ends tofu never tracks) — **never project-wide** (cf. the
shared-account near-wipe). `DRY_RUN=1` lists only; `PREFLIGHT=1` sweeps prior-run orphans (best-effort).

## GKE zonal-naming note

`infra/templates/project/gcp/locals.tf` derives a `gcp_region_key` (strips a trailing `-<letter>`
zone suffix) before the region-short lookup, so the T2 default **zonal** `region` (`europe-west3-a`)
names resources without a plan-time "key does not exist in map" error. The GKE module still receives
`location = var.region` verbatim (a zonal cluster — cheaper, intentional for e2e).
