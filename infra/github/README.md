<!--
SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
SPDX-License-Identifier: AGPL-3.0-only
-->

# github (repo-as-code)

Repo governance as OpenTofu (provider `integrations/github`): the `dev` branch, the
`main`/`dev` protection **rulesets**, and the deployer-role **Actions variables**.
This is the source of truth — the `gh api` snippets in `deploy/prod/README.md` are a
manual fallback only.

- **`main`**: PR required, **0 approvals** (solo repo — CI is the gate), all CI checks
  green, no force-push/deletion, admins included. **Merge commits allowed** (NOT linear
  history) — a promotion (`release/<sha>` → main, opened by `promote.yml`) lands as a merge so main
  stays convergent with dev; requiring linear history forced squash promotions that diverged the
  graph and made the next promotion falsely conflict.
- **`staging`**: no longer protected here. The staging hop is retired (2026-11-22) and its
  `protect-staging` ruleset was removed from this stack; the `staging` git branch itself is left in
  place. `github_branch.dev` still names it as `source_branch` (via `rc_branch`), which only matters
  when `dev` is created — `lifecycle.ignore_changes = [source_branch]` keeps any plan from replacing
  `dev` over it.
- **`dev`** (`protect-dev`): originally created off `staging`; feature PRs target it. **PR + green CI, 0 approvals,
  MERGIFY QUEUE.** No force-push/deletion. Mergify builds speculative branches on the projected `dev`
  tip, reruns the required checks, and squash-merges in FIFO order. It does **not** emit GitHub's native
  `merge_group` event: a queue build is a `pull_request` CI run on the draft PR Mergify opens from a
  `mergify/merge-queue/*` branch. The `provision-e2e` (T1) job runs on those builds, and
  `scripts/merge-signal-health.sh` grades the observe-only signals over them (#2759). The required
  CI is ONE context, `CI required` — ci.yml's aggregator job, whose `needs:` list decides which CI
  jobs gate a merge — plus `contribution-legal` (cla.yml, a separate workflow the aggregator cannot
  reach). Making another ci.yml job required is an edit to that `needs:` list, not to this stack
  or `.mergify.yml`. Promotions (`release/<sha>` → main) are merged by agents once green — every
  check and every release-gate leg passed — through `.claude/hooks/guard-merge.sh` (maintainer
  ruling 2026-11-06).
  - **Repo settings prerequisite** (not TF-managed — the repo resource isn't in this stack): the queue
    needs `allow_auto_merge` **on** so `--auto` can enqueue. It is set once, by the maintainer: add a
    `github_repository` resource carrying `allow_auto_merge` and `allow_update_branch` to this stack
    and apply it with tofu. An agent may do it when instructed; `.claude/hooks/guard-destroy.sh`
    records the repository's settings (a GET) to `~/.alethia/backups/` before any API write to it.

`github_owner`/`repository` are variables → switching to an org repo is a var change.

## `require_extra_approval_for_unattributed_changes` — false, re-asserted after every apply

**Decision (maintainer, 2026-11-25, #7654):** this `pull_request` rule parameter is **false** on
`protect-dev` (18583159) and `protect-main` (18465988). It was set live that day.

The provider cannot hold it. `integrations/github` 6.12.1 and 6.13.0 have no attribute for it, so
every create or update the provider makes PUTs a `pull_request` rule without the field, and GitHub
then sets it **true**. `main.tf` therefore has one `terraform_data` per ruleset
(`dev_ruleset_unattributed_changes_false`, `main_ruleset_unattributed_changes_false`). Each has
`lifecycle.replace_triggered_by = [<that ruleset>]`, so any plan that updates or replaces the ruleset
also replaces it. The replacement runs a `local-exec` after the ruleset write. That script:

1. GETs `repos/<owner>/<repo>/rulesets/<numeric id>`. It refuses an id that is not a number.
2. Stops without writing if every `pull_request` rule already reads `false`.
3. Otherwise PUTs `{"rules": [...]}`: the rules it just read, with only that field set to `false`.
   Name, target, enforcement, conditions and bypass actors are not in the body, so they cannot change.
4. GETs the ruleset again and fails the apply unless the field now reads `false`.

What that means for an apply:

- **First apply after #7654:** the plan adds the two `terraform_data` resources. Both scripts find
  `false` already and write nothing.
- **An apply that writes a ruleset:** the plan shows that ruleset updated **and** its `terraform_data`
  replaced. The replacement is the re-assertion, not a change to read past.
- **A clean plan stays clean.** The provider cannot see the field and `etag` is computed, so the
  script's own PUT leaves nothing for the next plan to show.
- **Requirements:** `gh` and `jq` on the PATH of the machine that runs `tofu apply`. The script uses
  `var.github_token`, the provider's own token.

**What no apply covers:** a hand edit that sets the flag back to `true` and changes nothing else gives
the provider nothing to plan, so nothing re-asserts it. The drift check covers that case.
`node scripts/ci/check-required-checks.mjs --live` runs from `workflow-health.yml` and reads
`rules/branches/<branch>`. It exits 2 and opens the drift issue if either branch reads `true`. If the
field is missing from the response, that counts as no measurement, not as `false`. The PR-time run
(`pnpm check:required-checks`) fails if a ruleset with a `pull_request` block has no such
`terraform_data` wired to it.

To fix it by hand (the same edit the script makes; read before you write):

```bash
path=repos/alethialabs-io/alethialabs/rulesets/18465988   # or 18583159 for protect-dev
gh api "$path" \
  | jq -c '{rules: [.rules[] | if .type == "pull_request" then .parameters.require_extra_approval_for_unattributed_changes = false else . end]}' \
  | gh api -X PUT "$path" --input -
```

## Actions event policies — which workflows may run on `pull_request_target` (#8572)

Since 2026-12-02 GitHub blocks `pull_request_target` on public repositories unless an Actions event
policy allows it. A blocked run is a `startup_failure` with no job and no log. The required
`contribution-legal` gate (`.github/workflows/cla.yml`) ran that way from 2026-12-02 22:00 to
2026-12-03 10:44 UTC. The maintainer ruled on 2026-12-03 to allow it for this repository, per
workflow.

The policies are declared in `main.tf` as `local.actions_event_policies`:

| Key | Policy | Id | Workflow | Allowed events |
|---|---|---|---|---|
| `contribution_legal` | `contribution-legal-pull-request-target` | 20788 (created by hand 2026-12-03) | `.github/workflows/cla.yml` | `pull_request_target` |
| `dependabot_overrides_sync` | `dependabot-overrides-sync-pull-request-target` | 21871 (created by the 2026-12-03 apply) | `.github/workflows/dependabot-overrides-sync.yml` | `pull_request_target` |

**No provider resource.** `integrations/github` 6.13.0 has no resource for
`/repos/{owner}/{repo}/actions/policies`, so each entry is applied by a
`terraform_data.actions_event_policy["<key>"]` whose `local-exec` reads the policy and writes only
when it differs from the declaration. This is the same pattern as the unattributed-changes
re-assertion above, and `main.tf` states the full script contract.

What an apply does:

- **First apply after #8572:** the plan adds two `terraform_data` resources. For
  `contribution_legal`, the script reads policy 20788, finds it equal to the declaration and writes
  nothing. For `dependabot_overrides_sync`, it finds no policy with that name, creates it and prints
  its id. Record that id in `main.tf` in a follow-up PR.
- **Editing an entry:** `triggers_replace` is a hash of the entry, so the plan replaces that
  `terraform_data`, and its script PUTs the declared body and reads it back.
- **No `import` block.** OpenTofu imports a `terraform_data`, but the import carries no
  `triggers_replace`, so the same plan replaces it and runs the script anyway (measured with
  OpenTofu 1.12.3). An import block would only add a misleading "destroy the imported resource"
  line. The script's read-before-write is the adoption step.
- **Requirements:** `gh` and `jq` on the PATH, and `var.github_token` with Administration write.

**Why each entry is safe.** Neither workflow runs code from the PR head. `cla.yml` checks out only
the base sha and has `contents: read`. `dependabot-overrides-sync.yml` runs only on Dependabot's own
same-repo PRs. It reads the PR's two files as data through the contents API and pushes with a
dedicated single-purpose App token. Its header lists every condition. It ran without a policy after
20788 existed, although 20788 does not include it. Its own policy makes that explicit, so it does
not depend on GitHub's handling of a repository that has some policy.

**The guard.** `pnpm check:required-checks` (ci.yml's guards job, every PR) fails when a workflow
triggers on `pull_request_target` and no declared policy includes its exact path with that event. It
also fails when a covered workflow triggers on an event its policy does not list, because an event
rule allows only the events it lists. It also fails when a policy names a workflow that does not
exist. It compares the workflows with this declaration, not with GitHub. Reading the live policies
needs Administration read, which the `GITHUB_TOKEN` of the drift job cannot be granted. A hand edit
to a live policy is therefore not reported; only an apply that changes that entry re-asserts it.

To recreate policy 20788 by hand (the same body the script sends; read before you write):

```bash
gh api repos/alethialabs-io/alethialabs/actions/policies   # is it there already?
jq -n '{name: "contribution-legal-pull-request-target", enforcement: "active",
        conditions: {workflow_path: {include: [".github/workflows/cla.yml"], exclude: []}},
        rules: [{type: "restrict_action_events", parameters: {allowed_events: ["pull_request_target"]}}]}' \
  | gh api -X POST repos/alethialabs-io/alethialabs/actions/policies --input -
```

A re-created policy gets a new id; update `main.tf` to match.

## Auth (your own `gh` token — no App)

Applied **locally, once** as part of the admin bootstrap. The provider needs a token with
**Administration** (rulesets), **Contents** (create `dev`), and **Actions variables** write
— as the repo owner/admin, `gh auth token` already has this. Pass it as
`-var github_token=$(gh auth token)`. (No GitHub App: all runtime secrets live in AWS
Secrets Manager, so nothing in CI needs to write GitHub secrets.)

## Apply

> **The three role ARNs are now COMMITTED in `terraform.tfvars`** (tracked via the
> `!terraform.tfvars` negation in this stack's `.gitignore`), so a checkout carries them and
> an apply no longer depends on remembering `-var`. Every value in that file is a public repo
> Actions variable, read from the live repository rather than typed.
>
> That warning had been here since the stack was written, and it was the whole defect: the three
> deployer-role Actions vars are `count`-gated on variables defaulting to `""` (`main.tf:161`,
> `:168`, `:175`), so a bare `tofu apply` from any checkout planned their **destroy** — taking
> `infra-cp-hetzner.yml`'s federation, the runner release's OIDC, and deploy-console's Secrets
> Manager read with them. A comment is not a control (#3108, following #3105).
>
> **Still true:** apply from an up-to-date `main`. If the checkout predates a resource here, a
> plan can still propose destroying the `production` environment (`environments.tf`), which is
> the OIDC deploy control. And `github_token` has no default — pass it at apply time.
> (`plan -destroy`/`apply` from an agent is forbidden — see root `CLAUDE.md`.)

Normally run by `bootstrap.yml`. Locally:

```bash
cp backend.hcl.example backend.hcl
tofu init -backend-config=backend.hcl
tofu apply \
  -var "github_token=$(gh auth token)" \
  -var "cp_deployer_role_arn=$(cd ../aws-oidc && tofu output -raw cp_deployer_role_arn)" \
  -var "runner_release_deployer_role_arn=$(cd ../aws-oidc && tofu output -raw runner_release_deployer_role_arn)" \
  -var "deploy_reader_role_arn=$(cd ../aws-oidc && tofu output -raw deploy_reader_role_arn)"
```

> If `dev` or a ruleset already exists, import it first (`tofu import
> github_branch.dev <repo>:dev`, `tofu import github_repository_ruleset.main
> <repo>:<ruleset_id>`) so apply adopts rather than fails.
