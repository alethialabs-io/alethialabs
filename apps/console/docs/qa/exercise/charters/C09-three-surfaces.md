# C9 — Three surfaces, one truth

**Goal.** Change something in the console and read it in the CLI and over MCP within the realtime
budget; then the reverse. The product's north star is that the console, the CLI and MCP are one
control plane; any place they disagree is a wrong state shown on one of them.

**Runs on.** Production test org (D1), with the console in Chrome, `alethia` signed in to the same
org, and an MCP client on the same account.

**Preconditions.** C1's projects; the budget `realtime-visible-elsewhere` in `perf-budgets.yaml`.

## Steps

1. For each write that exists on more than one surface (create project, rename, add environment,
   add component, edit design, plan, cancel job, request apply, token create/revoke, member invite):
   make it on surface A, start a stopwatch, and poll surfaces B and C until it shows.
2. Repeat with A = console, CLI and MCP in turn.
3. For each read, compare the fields: name, status, timestamps, counts, amounts. Note format
   differences (a date in two formats is two products).
4. Compare the inventories: `alethia mcp -o json` (the local MCP), the remote MCP's `tools/list`,
   and the CLI's command tree. Every capability should be on every surface or excluded with a reason
   (the local catalog's `never a tool` list).
5. Compare the documented surfaces (the docs' CLI reference and MCP tool reference) with what the
   surfaces actually offer.

## Oracle — broken when

- A change is not visible elsewhere within the budget, or never without a reload.
- The same field has different values (not formats) on two surfaces.
- A capability exists on one surface with no reason it is missing from another.
- The docs list a tool or command that does not exist, or omit one that does.

## Severity guide

- `sev:2`: a surface shows a stale or wrong state with no refresh path.
- `sev:3`: the realtime budget missed; a capability missing without reason; docs omitting a surface.
- `sev:4`: format differences; docs miscounting.

## Refs

`surface: command` or `tool` for the surface that is wrong; `surface: route` for the console.

**Becomes.** A cross-surface case in the CLI contract suite (layer b) or the MCP matrix (layer c).
