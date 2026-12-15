---
schemaVersion: 1
predicate: B8
cloud: all
edition: enterprise
date: "2026-12-15T09:42:19Z"
buildSha: "55235bda9110874f8c2c83953e901cb3ec064302"
verdict: pass
instrument: manual
observer: agent
evidence:
  - https://github.com/alethialabs-io/alethialabs/actions/runs/49505845734
  - https://github.com/alethialabs-io/alethialabs/actions/runs/49505845946
  - https://github.com/alethialabs-io/alethialabs/actions/runs/49505845946/job/152407771490
  - .github/workflows/e2e-sso.yml
  - .github/workflows/ci.yml
---

# B8 editions — enterprise — 2026-12-15

The editions spec (management repository, `spec/features/beta-2027-01-31/editions-ee-selfhost.md`) names
no separate verification leg for the enterprise edition. Its section 7 table lists self-hosted legs only.
For enterprise, the proof is each lane's acceptance in section 6, and every acceptance item there is a
CI run:

| Lane | Acceptance in the spec | Run that proves it, at `55235bda9` |
|---|---|---|
| E1 | Integration test: an SSO-created member gets exactly one viewer grant and one seat sync, a second sign-in adds none, an ungranted member is repaired | CI run 49505845946, job "Integration (real Postgres + RLS)": `tests/integration/sso-provisioning.test.ts` passed 11 tests. The enforced-SSO tests (E5) also passed: `enforced-sso-gate.test.ts` 14 tests, `enforced-sso-settings.test.ts` 9 tests |
| E2 | The OIDC and SAML specs pass in CI against a real IdP | `e2e-sso.yml` run 49505845734, job "E2E (browser · SSO against Keycloak)": `sso-oidc.spec.ts` and `sso-saml.spec.ts` both passed (2 passed) |
| E3 | Unit tests cover all six licence states; `issue-license` output round-trips through `verifyLicense` | CI run 49505845946: `ee/src/license.test.ts` (52 tests), `license-issue.test.ts` (19), `license-check.test.ts` (5) passed |
| E4 | Component tests for the licence page and the deployment-aware upsell; `pnpm check:shared-surface` passes | CI run 49505845946, console unit-test shards: `tests/components/settings/license/license-page.test.tsx` (12 tests) passed; `pnpm check:shared-surface` is a step of the same run's "Authz / open-core guards" job, which passed |

Both runs are on the head of the promotion PR #9357 (`release/55235bda9110` into `main`, merged). Its head is the
`dev` commit `55235bda9110874f8c2c83953e901cb3ec064302`, so the build under test is the build that was promoted.
`CI required` concluded `success` at 2026-12-15T09:42:19Z, and that is the date above.

Under the 2026-11-17 Option A amendment, the enterprise units EDN-E5 to E11 are built. Their board issues are
closed, and their tests run in the same CI run.

## What this record does not cover

- **EDN-E7c**, the Entra gallery listing (#8653), is still open and marked `needs:human`. The submission needs
  the maintainer's Microsoft Partner Center account. It is a marketplace listing, not a product behaviour, and
  no spec leg tests it.
- **Labels (spec goal 4).** EDN-H5 (#6956) gives the final edition wording on the docs pages and is still open. No
  run checks the label wording, so this record makes no claim about it.
- **Enterprise-page defects** E-01, E-08, E-16, E-19, E-26, E-27 and F-07 belong to the console-route-finish
  spec, and that spec measures them. This record was not checked against them.
