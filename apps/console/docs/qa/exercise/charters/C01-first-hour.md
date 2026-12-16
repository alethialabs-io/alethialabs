# C1 — First hour

**Goal.** Live a new customer's first hour and record every place it hesitates, dead-ends or uses
the wrong word: sign up, create an organization, connect each cloud, create one project of every
starting point, and plan it. This is the golden path's front half, measured by someone who has never
seen the product.

**Runs on.** Production, on a **fresh account** (D1): a new plus-addressed address on the test
mailbox, so every run starts with no session, no org and no habits. The org it creates carries the
`test_organization` flag from creation; it is deleted after 7 days by the ordinary deletion path.

**Preconditions.** The test mailbox exists (maintainer action, spec §12). The cloud identities for
the test org are connected (maintainer action, spec §12) — without them, step 3 records `NOT RUN:
no identity` per cloud and the charter is partial, not passed.

## Steps

1. Open `/signup` signed out. Sign up with `<mailbox>+px-<run_id>@…`. Read the code from the mailbox.
   Time from submit to the first signed-in page.
2. Complete `/onboarding` and create the org. Note every field whose purpose was unclear.
3. For each cloud in `catalog.clouds` (aws, gcp, azure, alibaba, hetzner): open
   `/[org]/~/connectors`, start the connection, and stop at the point a real credential is asked
   for when the test org has none. Record what the page says the next step is.
4. For each starting point in `catalog.create_sources` (import, standard, ai, blank, custom,
   byo-helm, byo-iac): `/[org]/~/new`, create one project on a cloud that has an identity. Take the
   defaults unless a default is wrong.
5. Plan each project (never apply). Read the plan result in the console, then the same job in
   `/[org]/~/jobs/[id]`.
6. Leave every project in place for C5, C6 and C9 to reuse during the same run.

## Oracle — broken when

- A step needs knowledge the page does not give (a term never defined, a value fetched from
  somewhere unnamed).
- A dead end: a button that does nothing, a page with no way forward, a wizard that loses its input.
- A starting point that cannot reach a plan on a cloud that supports it (`catalog.cells`).
- A plan that ends `FAILED` with no message naming a next step.
- Timings beyond `perf-budgets.yaml` (`lab-lcp-*`, `job-plan`). Record the value even when within.

## Severity guide

- `sev:1`: sign-up, org creation or the first plan cannot be completed at all (dead golden path).
- `sev:2`: one starting point or one cloud cannot reach a plan, with no workaround; a status shown
  that contradicts the job.
- `sev:3`: a detour was needed; a ceiling missed; an accessibility serious (focus lost, unlabeled control).
- `sev:4`: a wrong word, a confusing label, an inconsistent date or amount format.

## Refs

`surface: route` with the page (`/signup`, `/onboarding`, `/[org]/~/new`, `/[org]/~/connectors`);
`surface: shape` (`<cloud>/<source>/<placement>/<management>`) for a starting point that cannot plan;
`surface: machine` (`provision_job_status`) for a job stuck or shown wrong.

**Becomes.** A dead end becomes an R-predicate case in layer (a); a shape that cannot plan becomes a
row of the plan sweep (layer f).
