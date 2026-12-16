# C6 — Filters

**Goal.** Break the console list standard (CLAUDE.md §6): server-side filters and facets, and keyset
paging. Combine filters until no row is left, then clear one; paste a filter URL from another org;
page to the end and back. The standard says a facet's counts come from the unfiltered universe — a
facet that vanishes when chosen makes the filter bar un-un-selectable.

**Runs on.** Production test org (D1), with a second test org for the cross-org paste.

**Preconditions.** Lists with data: C1's projects and jobs; enough jobs for more than one page.

## Steps

For every list route in the inventory (projects, jobs, clusters, connectors, runners, alerts,
approvals, evidence, members, teams, tokens, activity, invoices, support cases):

1. Pick each facet value in turn; then two facets that cannot both hold, giving zero rows.
2. From zero rows, clear one facet; then clear all.
3. Type in the search box while a facet is set; clear the search.
4. Page forward to the end, back to the start; reload on the last page.
5. Copy the URL, switch to the second org, paste it.
6. Edit the URL by hand: an unknown facet value, a malformed cursor, a cursor from another list.

## Oracle — broken when

- A chosen facet value disappears from its own facet, so it cannot be cleared.
- Zero rows shows a blank area instead of `EmptyState`, or `EmptyState` with no way to clear.
- Facet counts disagree with the rows they select.
- A row appears on two pages or on none (keyset paging gap or overlap).
- The pasted URL shows the first org's data, or a 500, instead of the second org's filtered list.
- A malformed cursor or an unknown value gives a 500 rather than a clean reset.
- A page number, `?page=`, a "Show more" window or a count pill (all banned by the standard).

## Severity guide

- `sev:1`: another org's rows visible — **security class**, private ledger only.
- `sev:2`: a filter that cannot be cleared; rows missing from paging; a wrong count shown.
- `sev:3`: 500 on a malformed URL; a slow facet pass over a ceiling.
- `sev:4`: copy of the empty state.

## Refs

`surface: route` (`/[org]/~/jobs`, `/[org]/[project]/jobs`, …). One defect of the shared filter bar
on ten lists is one finding with ten refs.

**Becomes.** A filter-standard case in layer (a); a builder test under `apps/console/lib/queries/`.
