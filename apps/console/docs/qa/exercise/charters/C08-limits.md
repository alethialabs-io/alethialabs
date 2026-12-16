# C8 — Limits

**Goal.** Hit every plan limit and read the message. The test org's usage presets
(`apps/console/lib/test-org/usage-offset.ts`, `usage-presets.ts`) put phantom counts on a test org
so a limit is reached without creating a hundred real rows.

**Runs on.** Production test org (D1). Presets apply only to an org with the `test_organization`
flag; billing is never charged.

**Preconditions.** Staff access to set a preset on the run's org (the staff plan switcher on test
orgs); one org on each plan the switcher offers.

## Steps

1. For each plan and each limited quantity (projects, environments, members, runners, AI minutes,
   plans per month, …): set the preset one below the limit, create one (succeeds), create another
   (refused).
2. Read the refusal in the console, in the CLI (`-o json`, exit code and `code`) and over MCP.
3. Open `/[org]/~/usage` and `/[org]/~/settings/billing`: do they show the limit reached?
4. Lower the preset; confirm the action is allowed again without a reload of the session.

## Oracle — broken when

- The limit is not enforced, or enforced at a different number than the plan page says.
- The refusal does not name the limit, the plan, and the way to raise it.
- The CLI exit is not `10` (limited) with `plan_limit` or `quota_exceeded`.
- Usage and billing pages disagree with the enforcement.
- Quantities are shown in raw units (`0.943 minutes`) instead of `@repo/format`.

## Severity guide

- `sev:1`: a paid limit not enforced (money).
- `sev:2`: a limit enforced below what the plan promises (blocked with no workaround).
- `sev:3`: a refusal with no upgrade path; pages disagreeing.
- `sev:4`: formatting and copy.

## Refs

`surface: route` (`/[org]/~/usage`, `/[org]/~/settings/billing`); `surface: command` for a CLI
refusal; `surface: machine` `billing_status` when the billing state is shown wrong.

**Becomes.** An entitlement case in the console's unit tests; a CLI matrix row for the exit code.
