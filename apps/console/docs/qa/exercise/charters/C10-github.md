# C10 — GitHub

**Goal.** Take every one of the 14 GitHub flows (`inventory.github_flows`) through a real GitHub:
install the App on a test GitHub organization, link a repository, open a PR, push, merge; and
uninstall mid-plan. GitHub is the only third party the product's core loop depends on, and its
webhooks arrive out of order and twice.

**Runs on.** Production test org (D1) plus a **dedicated test GitHub organization** with the App
installed (maintainer action, spec §12). Never a real customer's or the company's code repositories.

**Preconditions.** The test GitHub org; a scratch repository in it containing an `alethia.yaml`
created by `open_change_pull_request` or the canvas; plans only (merge-is-approval must stop at the
approval, never deploy).

## Steps

1. `install-callback`: install from `/[org]/~/settings/connected`; `install-request`: request it as
   a non-admin of the GitHub org.
2. `repo-scan`: link the repo; read the proposal (`read_proposal`).
3. `change-pr`: edit the design on the canvas; read the PR it opens.
4. `pr-plan`: push a change to the PR; read the plan/cost comment; push again before it finishes.
5. `merge-is-approval`: merge; confirm it becomes an approval request, not a deploy.
6. `manage-in-switch`: switch the project from UI to git and back.
7. `installation-lifecycle`: suspend, unsuspend, remove repositories, uninstall — once mid-plan.
8. `webhook-receive`: redeliver one webhook from GitHub's settings page; confirm it is deduped.

## Oracle — broken when

- A flow ends with no visible state in the console (the PR comment says one thing, the console another).
- A redelivered webhook acts twice.
- Uninstalling mid-plan leaves a job or a PR plan stuck (`git_pr_plan_status`, `provision_job_status`).
- A merge deploys without an approval.
- The switch flips before its first PR merges (rule R4).

## Severity guide

- `sev:1`: a merge that deploys without approval; a token or repository content leaked — **security
  class** for the leak.
- `sev:2`: a flow that cannot complete; a stuck state after uninstall.
- `sev:3`: a duplicate comment; a slow plan comment.
- `sev:4`: comment copy.

## Refs

`surface: flow` with the flow id (`pr-plan`, `merge-is-approval`, …); `surface: machine`
(`git_installation_status`, `git_pr_plan_status`).

**Becomes.** A real-GitHub e2e under `apps/console/e2e/exercise/github/` naming the flow id.
