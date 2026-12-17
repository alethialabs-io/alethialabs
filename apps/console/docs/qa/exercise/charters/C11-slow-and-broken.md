# C11 — Slow and broken

**Goal.** Make the network and the CPU bad and see what every page says: throttle to slow 3G and 6×
CPU, then block one API family at a time. A page that spins forever, or shows "no data" when the
truth is "could not load", is a wrong state shown. This charter is also where performance is
observed under stress; the other charters record timings under normal conditions.

**Runs on.** The sandbox **box** (D1: destructive). Blocking API families leaves half-loaded clients
that retry; it is not done against production.

**Preconditions.** A box environment; Chrome devtools (network throttling, request blocking, CPU
throttling); the API families from `inventory.api_route_families`.

## Steps

1. Slow 3G + 6× CPU: load every console route in the inventory once. Record LCP and time to
   interactive per route against `perf-budgets.yaml` (`lab-lcp-*`, `lab-interactive`).
2. For each API family: block it with request blocking, load the routes that use it, try one action.
3. Kill the realtime connection (block the realtime endpoint); make a change via the CLI; watch the page.
4. Restore everything; check each page recovers without a manual reload.

## Oracle — broken when

- A loading state with no end (no timeout, no error), or a hand-rolled spinner instead of the
  standard loaders (skeleton, `MarkLoader`, `Button pending`).
- A failed load rendered as an empty list (`EmptyState`) — "nothing here" instead of "could not load".
- An error that names no next step (retry, status page).
- A page that does not recover when the network returns.
- A timing far beyond its ceiling under normal conditions (record; under throttling, report only).

## Severity guide

- `sev:2`: a failed load shown as empty data (wrong state shown); a page that never recovers.
- `sev:3`: an endless loader; a missed ceiling; an error with no next step.
- `sev:4`: loader inconsistency.

## Refs

`surface: route` for each page; the blocked family in `evidence`.

**Becomes.** An error-state case in layer (a); a measured row in `perf-budgets.yaml`.
