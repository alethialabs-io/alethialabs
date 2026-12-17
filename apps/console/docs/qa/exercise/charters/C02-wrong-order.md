# C2 — Wrong order

**Goal.** Do the steps out of the order the product expects and see whether its state machines hold:
deploy before connecting, delete the connector mid-plan, switch org mid-wizard, edit one design from
two tabs. A state machine that accepts a transition it should refuse, or refuses one with no reason,
is what this charter is for.

**Runs on.** The sandbox **box** (D1: destructive). It deletes connectors and races writes; on
production that would corrupt the test org other charters read. One slot, released at the end
(`pnpm env:up` / `pnpm env:down`); box spend is inside D5.

**Preconditions.** A box environment of the commit under test, a signed-in owner, two orgs, one
project with a design. A runner is not required: a `QUEUED` job is a state too.

## Steps

1. **Deploy before connect.** In a project whose environment has no cloud identity, ask for a plan,
   then an apply, from the console, the CLI (`alethia plan`, `alethia apply`) and MCP (`plan`,
   `request_apply`).
2. **Delete the connector mid-plan.** Start a plan; while it is `QUEUED` or `CLAIMED`, delete the
   connector it uses. Read the job, the environment and the connector afterwards.
3. **Switch org mid-wizard.** Fill half of `/[org]/~/new`, switch org from the org switcher, come
   back. Then do it in a second tab instead.
4. **Two tabs, one design.** Open the canvas of one project in two tabs. Move, add and delete in both;
   save in both. Reload both.
5. **Double submit.** Press every create, approve and cancel button twice quickly. Run the same
   `alethia` write twice in parallel.
6. **Cancel late.** Cancel a job after it reached `SUCCESS`/`FAILED`; reject an approval after it was
   consumed.

## Oracle — broken when

- A transition the machine's table refuses is accepted (`ENV_TRANSITIONS`, and the declared tables
  of D6: job, component, promotion, apply approval).
- Two writes both "win": a lost update with no conflict shown, or two jobs where one was asked for.
- A refusal with no reason, or a reason that names no next step.
- A state that never resolves (a job `CLAIMED` forever, an environment `DESTROYING` forever).
- The three surfaces disagree about the state afterwards (C9's oracle).

## Severity guide

- `sev:1`: data loss (a design edit silently discarded), or an apply that starts without its approval.
- `sev:2`: a stuck state with no way out from the product; a wrong state shown.
- `sev:3`: a refusal that is right but unexplained; a duplicate that the product cleans up itself.
- `sev:4`: copy of the refusal.

## Refs

`surface: machine` (`provision_job_status`, `project_status`, `component_status`,
`promotion_status`, `apply_approval_status`, `connector_status`) is the usual ref; `surface: route`
for a wizard or canvas defect; `surface: command` / `tool` when only one surface misbehaves.

**Becomes.** A model-based case in layer (d) (`apps/console/tests/exercise/state/`).
