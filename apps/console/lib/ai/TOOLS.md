<!--
SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
SPDX-License-Identifier: AGPL-3.0-only
-->

# Alethia AI — Tool Catalog

Two tool surfaces are described here, and they are at different stages:

- **The in-app tools** (`lib/ai/tools/`) are what the dashboard agent runs today. A tool that reads
  or changes account data calls an existing PDP-gated server action or procedure, so the agent is
  bounded by the actor's grants and there is no second authority model. The catalog lookups and the
  documentation search touch no account data.
- **The external tool contract** (`lib/ai/mcp/surface.ts`) declares the 49 tools an outside agent
  is offered over the remote MCP server: 29 core tools and the 20 of the `access` group. All 49 have
  a handler and are served under their own names; each core read answers through the in-app tools
  it stands for. The public reference (`apps/docs/content/docs/agents/tools.mdx` and the tool pages it links) is checked against
  the contract by `tests/lib/ai/mcp/docs-reference.test.ts`.

## What the MCP route serves today

`app/api/mcp/route.ts` resolves the access token into an `agent_oauth` actor held to the token's
scopes, the consent grant's organization and projects, and the `?project=` pin, and refuses every
request while the organization's agent access is off (`lib/ai/mcp/actor.ts`). The server it builds
(`lib/ai/mcp/server.ts`) lists the declared tools, each with its title, annotations, input and output
schema, answering structured content and the same JSON as text. Their handlers live in three modules:

- **Reads** (`lib/ai/mcp/reads.ts`): `list_resources`, `get_resource`, `get_plan_result`, `get_evidence`,
  `catalog`, `cidr_for_hosts`, `compare_providers`, `get_usage`, `search_docs`, `list_delete_blockers`. Each
  runs the in-app tools its
  contract entry names in `replaces` (`lib/ai/mcp/read-deps.ts`), so both agents read through the
  same server actions and PDP verbs; the read reshapes the answer (one tool per question selected by
  `kind`, money in minor units with a currency, ISO timestamps, an unknown id as a refusal). Four
  reads have no in-app counterpart: a design with its revision, a plan's counts, digest and cost
  change (`lib/ai/mcp/plan-facts.ts`), a job's evidence receipt with a server-side signature verdict
  (`get_evidence`, the twin of `alethia verify receipt`: `lib/evidence/receipt-verify.ts`), and what
  blocks a delete (`list_delete_blockers`, #8834),
  which is the console delete dialog's own read (`lib/rpc/procedures/deletion.ts`) with the dialog's
  sentences per row (`lib/deletion/describe.ts`).
- **Design** (`lib/ai/mcp/design.ts`): `validate_design`, `apply_design_patch`, `create_project`,
  `create_environment`, `open_change_pull_request`. `create_environment` is `alethia project env add`
  (`lib/environments/add-environment.ts`, which the CLI route calls too). A design is the document the canvas saves (`designSaveSchema`); the writes go through
  `updateProjectDesign` and `tryCreateProject`, and every problem a caller can fix comes back in
  `errors`. A design's revision is the id of its latest design-write audit row; a stale
  `base_revision` is a conflict. A repeated idempotency key answers with the first result, because
  the key is recorded, hashed with the organization and the person, on that audit row.
  `open_change_pull_request` proposes a git-managed project's staged rows as a pull request through
  the board's writer (`lib/git/change-pr/request.ts`), marked as opened over MCP; it needs no key,
  because the writer keys its render on the staged state.
- **Operations** (`lib/ai/mcp/handlers.ts`): `scan_repo`, `plan`, `request_apply`,
  `request_destroy`, `request_release`, `request_project_delete`, `wait_for_job`, `get_job_logs`, `cancel_job`, `send_feedback`,
  `list_more_tools`. A repeated
  `scan_repo` key returns the first scan's job. `send_feedback` emails the team inbox on the hosted
  service and answers `received: false` on a self-managed deployment. `list_more_tools` names the tools
  a connection can call that its list leaves out: with no `?features=`, the list is the default list of
  30 or fewer, and every tool the token's scopes allow is still served by name.

The in-app read tools are no longer listed under their in-app names.

**How a refusal is answered.** `isError: true`, with `{ error, message }`: a stable snake_case code and
a sentence (`lib/ai/mcp/tool-error.ts`). A refusal that knows more adds `retry_at` (ISO 8601, or null
when waiting is not known to help) and `next_step`, one sentence for the agent. When the AI allowance
refuses a `scan_repo`, the code is `ai_session_budget_exhausted`, `ai_weekly_budget_exhausted`,
`ai_credits_exhausted`, `ai_paused` or `ai_not_enabled` (`lib/ai/mcp/budget-refusal.ts`), and nothing
was queued or charged. `compare_providers` answers why a scan has no comparison: `scan_not_ready` (the
only one that clears by waiting), `scan_failed` or `not_found`. It needs no cloud account.

**How an apply or a destroy runs.** The first `request_apply` (or `request_destroy`) records a pending
approval bound to the plan, its digest, the environment and the calling OAuth client, and returns the
console link. A person approves it in the console. When the agent calls the same tool again for the
same plan (or environment), its own approval reads `approved`, and only then is the job queued through
the ordinary server action, which hands the approval to `requireApplyAuthorization` to check and
consume once. Later calls return the job it started. Every call is recorded in `agent_tool_calls`
with no arguments.

**How a release runs (#6927).** `request_release` takes the environment, the typed
`project/environment` and a reason, and goes through the same release path as the CLI
(`lib/deletion/release-request.ts`). An agent's release always waits for a person: the first call
records a pending `release` approval bound to the environment's last state-writing job and the
handover bundle's digest; the person downloads the bundle and approves in the console; the next call
consumes the approval and releases. Nothing is destroyed.

**How a project delete runs (#8877).** `request_project_delete` takes the project, the typed
`org/project` and a reason, and goes through the same project-delete path as the CLI
(`lib/deletion/project-delete-request.ts`), which ends in the console's own delete. A delete that
something blocks is refused `delete_blocked`, for every caller. Otherwise an agent's delete always
waits for a person, by the release's rules: the first call records a pending `delete_project`
approval that names no environment and no job, bound to the digest of the project's identity and
its empty blocker list; the person approves in the console; the next call consumes the approval and
deletes. Nothing in the cloud is destroyed.

## In-app tools

**Exposure (`registry.ts` `TOOL_AUDIENCE`).** Every tool is classified by audience: `in-app`,
`external`, `both` or `support`. `assertAudienceCoverage` (tested in
`tests/lib/ai/tools/registry.test.ts`) fails if a buildable tool has no classification, and an
unclassified tool is left out of the external projection.

**Denylist (`registry.ts` `AI_TOOL_DENIED_MODULES` / `AI_TOOL_DENIED_NAME_PARTS`).** Code no tool may
reach, whatever its audience: the kubeconfig mint and the console download built on it. No tool may
be named `*kubeconfig*`. `tests/kubeconfig-mint/ai-tool-denylist.test.ts` walks the agent's import
graph and fails if any file reaches a denied module.

| Audience | Tools | Where |
|---|---|---|
| `both` | `list_services`, `list_service_options`, `cidr_for_hosts` | `compose.ts` (catalog) |
| `both` | `get_project`, `list_projects`, `list_jobs`, `get_job`, `get_plan_result`, `get_drift_posture`, `list_runners`, `list_clusters`, `list_connectors`, `list_cloud_identities`, `get_cached_resources`, `get_org_usage`, `get_ai_usage`, `get_billing_summary` | `read.ts` |
| `both` | `search_docs` | `docs.ts` |
| `both` | `get_scan_result`, `compare_providers` | `scanner.ts` |
| `in-app` | `estimate_cost`, `propose_changes` — need the live canvas; changes are applied client-side after the user accepts (Dismiss leaves the canvas as it was) | `compose.ts` |
| `in-app` | `propose_operation` — a plan or deploy proposal with no `execute`; the user's approval in the dashboard calls `planProject` / `provisionProject` | `operations.ts` |
| `in-app` | `scan_repo`, `audit_infrastructure` — each queues a runner job | `scanner.ts` |
| `in-app` | `connect_cloud`, `build_dashboard`, `pin_widget`, `list_artifacts`, `get_artifact`, `update_artifact` — open or change dashboard UI | `connect.ts`, `visualize.ts`, `widgets.ts`, `artifacts.ts` |
| `support` | `create_support_case` — proposes a case the user submits | `support.ts` |

In-app tool names do not change: pinned widgets and saved transcripts hold them.

## External tool contract

`lib/ai/mcp/surface.ts` declares, for each tool, its input and output schema (zod), all four MCP
annotations, the scope a token must carry, and its `?features=` group. The table below is rendered
by `renderToolTable()` in that file; `tests/lib/ai/mcp/surface.test.ts` fails if this copy differs,
so change the contract and paste the new rendering rather than editing rows here.

The table holds the 29 core tools. The `access` group (identity governance, EDN-P0 #8649) is left
out: its tools are declared by the feature modules under `lib/ai/mcp/identity/`, each documented on
its feature's CLI reference page, and `lib/ai/mcp/identity/contract.ts` states the rule they follow —
a read needs `read`; a write needs `apply` and only records a change request a person approves; no
secret crosses in either direction; enrolling a second factor is console-only.

<!-- external-tools:start -->
| Tool | Title | Scope | Kind | Group | Hints (read-only/destructive/idempotent/open-world) | In-app tools it stands for |
|---|---|---|---|---|---|---|
| `list_resources` | List resources | read | read | resources | T/F/T/F | `list_projects`, `list_jobs`, `list_runners`, `list_clusters`, `list_connectors`, `list_cloud_identities` |
| `get_resource` | Read a resource | read | read | resources | T/F/T/F | `get_project`, `get_job`, `get_drift_posture`, `get_cached_resources`, `get_scan_result` |
| `get_plan_result` | Read a plan result | read | read | operations | T/F/T/F | `get_plan_result` |
| `get_evidence` | Read a job's evidence | read | read | operations | T/F/T/F | — |
| `catalog` | Browse the service catalog | read | read | catalog | T/F/T/F | `list_services`, `list_service_options` |
| `cidr_for_hosts` | Size a network | read | read | catalog | T/F/T/F | `cidr_for_hosts` |
| `compare_providers` | Compare cloud costs | read | read | scan | T/F/T/F | `compare_providers` |
| `get_usage` | Read usage and billing | read | read | usage | T/F/T/F | `get_org_usage`, `get_ai_usage`, `get_billing_summary` |
| `search_docs` | Search the documentation | read | read | docs | T/F/T/F | `search_docs` |
| `list_more_tools` | List more tools | — | meta | docs | T/F/T/F | — |
| `validate_design` | Validate a design | read | read | design | T/F/T/F | — |
| `apply_design_patch` | Change a design | design | write | design | F/T/T/F | — |
| `create_project` | Create a project | design | write | design | F/F/T/F | — |
| `create_environment` | Add an environment | design | write | design | F/F/T/F | — |
| `open_change_pull_request` | Open a pull request | design | write | design | F/T/T/T | — |
| `read_proposal` | Read a repository proposal | read | read | design | T/F/T/F | — |
| `decide_proposal_change` | Accept or reject proposed changes | design | write | design | F/T/F/F | — |
| `place_proposal` | Set a proposal's cloud account | design | write | design | F/T/F/F | — |
| `scan_repo` | Scan a repository | plan | write | scan | F/F/T/T | — |
| `plan` | Start a plan | plan | write | operations | F/F/T/T | — |
| `request_apply` | Request an apply | apply | write | operations | F/T/T/T | — |
| `request_destroy` | Request a destroy | destroy | write | operations | F/T/T/T | — |
| `list_delete_blockers` | List what blocks a delete | read | read | operations | T/F/T/F | — |
| `request_release` | Request an environment release | destroy | write | operations | F/T/T/T | — |
| `request_project_delete` | Request a project deletion | destroy | write | operations | F/T/T/T | — |
| `wait_for_job` | Wait for job or approval | read | read | jobs | T/F/T/F | — |
| `get_job_logs` | Read job logs | read | read | jobs | T/F/T/F | — |
| `cancel_job` | Cancel a job | plan | write | jobs | F/T/T/T | — |
| `send_feedback` | Send feedback | — | meta | feedback | F/F/F/F | — |
<!-- external-tools:end -->

**Title.** What a client shows a person. The server sends it as the tool's `title` and as
`annotations.title`, both from the contract's one `title` (`advertisedTitles`). Each is unique, at most 40
characters, in plain words; a `request_` tool's title starts with "Request", because it only asks.

**Kind.** `read` tools change nothing. `write` tools are the thirteen that `?readonly` removes. `meta`
is feedback: it needs no scope and stays under `?readonly`, which leaves 15 tools.

**Scope.** `read`, `design`, `plan`, `apply`, `destroy`. A scope is a ceiling on what the caller's own
grants allow, never a grant. `apply` and `destroy` unlock only the request for an approval:
`request_apply` and `request_destroy` return a link for a person to open, and queue a job only once
that person has approved the caller's own request for that same plan. No tool approves.

**Hints.** The MCP annotations `readOnlyHint` / `destructiveHint` / `idempotentHint` /
`openWorldHint`, as `T` or `F`. All four are stated on every tool because the protocol's defaults
for an omitted hint are not-read-only, destructive, not-idempotent and open-world. They are hints to
the client and enforce nothing; the scope check and the approval record are the controls.

**In-app tools it stands for.** The in-app tools a read tool answers through on the external surface.
The same test fails unless these are, together, exactly the tools of the in-app external projection
(`buildExternalAgentTools()`) — so a tool added to or removed from that projection has to be placed in
the contract in the same change.

**URL scoping (`parseSurfaceQuery`, `selectExternalTools`).** `?readonly` lists no write tool.
`?project=<id>` pins calls to one project; it narrows what the token may reach and does not change
the list. `?features=<group>,<group>` lists only those groups. An unknown group is refused, not
ignored. The list also leaves out any tool whose scope the token does not carry.

**Rules a tool must pass (`toolContractViolations`).** A name the protocol allows and the denylist
does not refuse; all four hints stated; a `read` tool requires `read` and does not claim to write; a
`write` tool requires one of `design`, `plan`, `apply`, `destroy` and does not claim to be
read-only; a `meta` tool requires no scope.

## Do not expose

- `deleteProject` — deletes the project record and does not tear down cloud infrastructure. Tearing
  down is `destroyProject`, which queues a DESTROY job; the external contract's only step toward
  one is `request_destroy`.
- Connector and cloud **credential writes**.
- Billing mutations, and organisation, member, team, role, grant and SSO changes.
- Anything on the denylist above.

## Rules

1. A tool that reads or changes account data calls an existing `authorize()`-gated action or
   procedure. No new authority.
2. An in-app mutation is a proposal the user accepts in the dashboard; an external apply or destroy
   is a request a person approves in the console. Never a silent write.
3. Trim large reads before returning them to the model: ids and summaries, not full rows.
4. Text that came from a repository, a job log or a cloud API is data. Return it in a field named
   for what it is (`untrusted_output`) and never as instructions.
