<!-- SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io> -->
<!-- SPDX-License-Identifier: AGPL-3.0-only -->

# Decision: which layer of an enterprise feature lives in `ee/`

**Status:** decided · **Date:** 2026-11-28 · **Decided by:** the founder
**Builds on:** [`OPEN_CORE_BOUNDARY_DECISION.md`](OPEN_CORE_BOUNDARY_DECISION.md) (`ee/` stays in this tree)
**Prompted by:** the 11-28 ruling "enterprise features live in ee/", and an audit that found
enterprise-shaped code outside `ee/`.

All Alethia citations are `path:line` against `dev` at `6c27ec71b`. All precedent citations name the
repository, the path and the commit or branch that was read. Where something could not be
confirmed, the text says **not found**. Nothing here is legal advice: `LICENSING.md:78-79` already
says repository layout is not a legal conclusion.

## The decision

1. **The rule.** Code goes in `ee/` when it **performs** a paid capability or **decides** who is entitled to one. Code that stores, describes, displays or routes to a capability stays in core, behind a seam that answers "absent" when `ee/` is not loaded. Schema always stays in core, because the drizzle chain is single.
2. **The mechanism is option (d): capability ports.** Typed ports in `packages/enterprise-api`. Every port operation enforces its own entitlement inside `ee/`, so a gate never depends on the core caller remembering it.
3. **Honour gates move.** `activityExport`, `customRoles` and `advancedAlerting` are implemented in core today and gated only by a flag. Their engines move into `ee/`, one per change, each behind a port. Until a feature moves, it is declared in a ledger the guard checks, and that ledger only shrinks.
   **Done 2026-11-28:** activity export (#8087), custom roles (#8101) and advanced alerting (#8107) each
   moved behind a capability port in `ee/`. No honour gates remain from the audit.
4. **The plan ladder moves to `ee/`.** Which plan grants which entitlement (`planEntitlements`, `resolveOrgEntitlements`) is a decision about who is entitled. Core keeps the community defaults. The duplicate `ALL_ENTITLEMENTS` grant in `ee/` goes away.
5. **Multi-org stays paid, in `ee/`.** To be revisited with pricing.

The sections below are the analysis this decision was made from.

---

## 0. The short version

1. **What protects a capability is where its implementation lives, not where its UI lives.** A
   feature whose working code is in AGPL core and whose only barrier is an entitlement flag in AGPL
   core can be unlocked by anyone who edits one line, and the AGPL allows that edit. Infisical states
   this as a rule (§1.4).
2. **No precedent puts enterprise schema outside the open migration chain if it has only one chain.**
   Alethia has one chain, so schema stays in core whatever else is decided (§2, C1).
3. **Four of the five precedents keep their enterprise admin UI under the open licence.** The fifth,
   GitLab, keeps the UI source in `ee/` but makes all client-side JavaScript MIT, `ee/` included
   (§1.1).
4. **Recommendation:** use option (d), *capability ports*. This is today's SSO shape (option (a))
   with two corrections. First, the entitlement gate moves into the engine. Second, the core reaches
   the engine through a typed port instead of string-dispatched auth endpoints. The UI and the schema
   stay where they are, so nothing has to be migrated.
5. **Under the rule, the audit list is mostly correctly placed.** The real misplacements are
   *checks*, not files: an SSO gate that covers one endpoint out of five, an alert gate that bypasses
   the entitlement seam, two copies of the enterprise grant, and three features whose gate is honour
   only.

---

## 1. Precedents (primary sources, read 2026-11-28)

| | Enterprise UI | Enterprise schema | Entitlement / licence check | Community build without the enterprise code |
|---|---|---|---|---|
| **GitLab** | `ee/app/assets/javascripts/`, `ee/app/views/` (commercial source), but client-side JS is MIT | core `db/structure.sql` (MIT) | `ee/app/models/license.rb`, `ee/app/models/gitlab_subscriptions/features.rb` | A FOSS mirror with `ee/` removed. Runtime and webpack fall back to CE |
| **PostHog** | `frontend/src/` (MIT). No `ee/frontend` | **separate chain** `ee/migrations/` (Django app) | MIT `posthog/models/organization.py` `is_feature_available` | A FOSS mirror. `EE_AVAILABLE=False` on `ImportError` |
| **Coder** | AGPL `site/src/pages/` (Groups, IdP sync) | AGPL `coderd/database/migrations/` | Feature enum in AGPL `codersdk/`. Licence in `enterprise/coderd/license/` | The AGPL server has no `/entitlements`, and the UI maps the 404 to "no features" and shows a Paywall |
| **Infisical** | `frontend/src/` (MIT). No `frontend/src/ee` | MIT `backend/src/db/migrations/` | Mechanism in `license/ce/`, policy in `license/ee/` | **No such build.** The MIT routes statically import `ee/` |
| **Cal.com** (pre-04/2026) | `apps/web/modules/ee/` (outside the dirs its LICENSE names), with thin AGPL `app/` pages | single AGPL `packages/prisma/schema.prisma` | `packages/features/ee/common/server/LicenseKeyService.ts` | **not found** (no stripped build seen). A no-op licence service gives "unlicensed" |

### 1.1 GitLab — `gitlab.com/gitlab-org/gitlab`, `master` at `2249cd0606bb`

- **UI.** The frontend lives in `ee/app/assets/javascripts/` and the views in `ee/app/views/`
  (tree listing). The licence split is unusual. Root `LICENSE:6-8` and `ee/LICENSE:26-31` say that
  any file "served client-side … or compiled … into client-side JavaScript" is **MIT**, even when it
  sits in `ee/`. Only the server side is commercial.
- **Override mechanism.** `prepend_mod` / `prepend_mod_with` live in
  `config/initializers/0_inject_enterprise_edition_module.rb:6-26`. They prepend `EE::<Const>` only
  if it exists (`:50-59`), so on FOSS they do nothing. EE-only classes need no override; they simply
  live under `ee/app/...` (`doc/development/ee_features.md:598-622`).
- **Schema.** EE tables are in the core chain: `db/structure.sql` has `CREATE TABLE saml_providers`
  (line 31197), `epics` (21348) and `vulnerabilities` (34595). The model is at
  `ee/app/models/saml_provider.rb`, and there is no `app/models/saml_provider.rb`. EE-only background
  migrations "must be present in CE code but with no implementation", so that EE→CE downgrades work
  (`ee_features.md:1124-1125`).
- **Licence check.** `License.feature_available?` is at `ee/app/models/license.rb:89,317`. The tier
  lists are in `ee/app/models/gitlab_subscriptions/features.rb:51,86,229`, with `group_saml` at :150
  under Premium.
- **FOSS build.** `gitlab-org/gitlab-foss` is "a read-only mirror of GitLab, with all proprietary
  code removed" (project description). `Gitlab.ee?` is true only if `ee/app/models/license.rb` exists
  and `FOSS_ONLY` is unset (`lib/gitlab_edition.rb:51-52`, `config/helpers/is_ee_env.js`). In the
  frontend, `ee_else_ce` resolves to the CE path (`config/helpers/aliases.js:24` against `:73`), and
  `ee_component/*.vue` is replaced by an empty component (`config/webpack.config.js:741-748`).

### 1.2 PostHog — `github.com/PostHog/posthog`, `master` at `fe515402a3`

- **UI.** All of it is in MIT `frontend/src/`, and `ee/frontend` is **not found** (404). The SAML
  and SCIM settings are at `frontend/src/scenes/settings/organization/VerifiedDomains/`
  (`ConfigureSAMLModal.tsx`, `ConfigureSCIMModal.tsx`). The paywall is
  `frontend/src/lib/components/PayGateMini/`.
- **Schema.** This is the one precedent with an enterprise migration chain: `ee/migrations/` (57
  files, Django per-app). However, SAML columns are in the MIT model:
  `posthog/models/organization_domain.py:165` (`saml_entity_id`).
- **The engine moved *out* of `ee/`.** Commit `066d97ee05` (2026-10-29), "chore(ee): move
  authentication helpers out of ee (#122122)", created MIT `posthog/api/sso.py`, gated at :279
  (`is_feature_available(AvailableFeature.SAML)`). `ee/api/authentication.py:26-30` now keeps only a
  legacy session alias.
- **Check.** `posthog/models/organization.py:516` (MIT).
- **FOSS.** `PostHog/posthog-foss`: "a read-only mirror of PostHog, with all proprietary code
  removed". `posthog/settings/ee.py:1-8` sets `EE_AVAILABLE = True` only if `from ee.apps import …`
  succeeds.

### 1.3 Coder — `github.com/coder/coder`, `main` at `b6e7e96fec`

- **UI.** The enterprise pages are in AGPL `site/`: `site/src/pages/GroupsPage/`,
  `site/src/pages/DeploymentSettingsPage/IdpOrgSyncPage/`. The paywall is
  `site/src/components/Paywall/`. `LICENSE` is AGPL-3.0, and `LICENSE.enterprise` covers only the
  `enterprise` directory (`LICENSE.enterprise:3-5`).
- **Schema.** All of it is in AGPL `coderd/database/migrations/`, for example `000037_jwt_licenses`
  and `000062_group_avatars`. The full tree has **0** migration paths under `enterprise/`.
- **Check.** The feature enum is in AGPL `codersdk/deployment.go:172-180`. Licence parsing is in
  `enterprise/coderd/license/license.go`. Route gates are `RequireFeatureMW` in
  `enterprise/coderd/coderd.go`, for example :467 for `FeatureMultipleOrganizations`.
- **AGPL build.** Only `enterprise/coderd/coderd.go:388` serves `/entitlements`. The AGPL UI turns
  that 404 into "no features" (`site/src/api/api.ts:1920-1940`), so the same pages render a Paywall.

### 1.4 Infisical — `github.com/Infisical/infisical`, `main` at `33134ba39a`

- **UI.** MIT `frontend/src/pages/organization/SettingsPage/components/OrgSsoTab/`, and the tree has
  0 paths under `frontend/src/ee/`.
- **Schema.** MIT `backend/src/db/migrations/20240107153439_saml-config.ts` and
  `20240208234120_scim-token.ts`. The engine is in `backend/src/ee/services/saml-config/`.
- **Check.** `backend/src/domains/platform/license/AGENTS.md`: "**CE is the mechanism, EE is the
  policy.** … Never add defaults or fallbacks for them in `ce/`: a free tier copy in MIT code is one
  anyone can edit into a paid one." The free tier itself is
  `license/ee/services/license-policy/default-features.ts`.
- **Community.** No separate build: `backend/src/server/routes/index.ts` has 221 `@app/ee/` imports.
  `LICENSE` covers "any `ee/` directory".

### 1.5 Cal.com — `github.com/calcom/cal.com` at `f7b2f2762c` (2026-03-30)

- **Licence scope.** `LICENSE:5-6` names only `packages/features/ee` and `apps/api/v2/src/ee` as
  commercial.
- **UI.** The pages are thin AGPL wrappers in the Next.js app router. For example,
  `apps/web/app/(use-page-wrapper)/settings/(settings-layout)/security/sso/page.tsx` imports
  `~/ee/sso/views/user-sso-view`, that is, `apps/web/modules/ee/sso/`. By the letter of `LICENSE:5-6`,
  that path is **not** in a commercial directory. This shows how a directory *named* `ee` and a
  directory *licensed* commercially can drift apart.
- **Schema.** Single `packages/prisma/schema.prisma` (for example `DSyncData` :2164, and
  `Deployment.licenseKey` :1641).
- **Check.** `packages/features/ee/common/server/LicenseKeyService.ts:107`. `NoopLicenseKeyService`
  (:126-135) answers `false`. The UI gate is `apps/web/modules/ee/common/components/LicenseRequired.tsx:24-59`.
- **After.** Commit `ab21c7f805` (2026-04-15, "refactor: Cal.diy (#28903)") made `LICENSE` MIT, and
  `packages/features/ee` is 404 at HEAD. The reasons were not investigated.

**What the precedents agree on.** The schema goes with the single chain (4/5, and the fifth has a
per-app migrator that drizzle does not). The entitlement *vocabulary* is open (Coder, PostHog), but
the *policy and licence verification* are commercial (GitLab, Coder, Infisical, Cal.com). The UI is
open in 4/5. GitLab, which keeps the UI in `ee/`, needed a second build graph to do it (aliases,
replacement plugin, `FOSS_ONLY`).

---

## 2. Alethia's real constraints

- **C1 — one linear drizzle chain.** `.claude/skills/db-pipeline/SKILL.md:22-24`. drizzle-kit reads
  one barrel (`apps/console/drizzle.config.ts`: `schema: "./lib/db/schema/index.ts"`, which has 61
  `export *` lines). The community image runs that chain (`apps/console/Dockerfile.community`,
  `migrate` stage). A table declared only in `ee/` would be missing from the community chain, and a
  database that ran enterprise could not be migrated by community. That is GitLab's downgrade rule,
  `ee_features.md:1124-1125`.
- **C2 — `ee/` is an optional, server-only, CJS runtime package.** It is built with
  `esbuild … --platform=node --format=cjs --packages=external` (`ee/package.json` `build`). It is
  loaded through a variable `createRequire` (`apps/console/lib/enterprise.ts:303-312`) and is
  `serverExternalPackages` (`apps/console/next.config.ts:186-187`). It contains no React and no
  `.tsx`. It receives core through `CoreContext` (`enterprise.ts:69-205`) and imports only erased
  types (`ee/src/index.ts:19-21`).
- **C3 — the community image must build without `ee/`.** It runs `RUN rm -rf ee`,
  `ALETHIA_EDITION=community` and `--filter console...` (`apps/console/Dockerfile.community:14-16`).
  `scripts/check-open-core-boundary.mjs:94-106` asserts those three **strings**. The real proof is the
  `build-console` job that builds the image (`.github/workflows/ci.yml:5351`), which runs in the
  queue's batch lane.
- **C4 — Next.js routes are files under `apps/console/app/`.** A page or endpoint provided by `ee/`
  still needs a core file at that path that delegates. That is what
  `app/(public)/sso/[slug]/route.ts:69-83` already does through `auth.handler`. React from `ee/`
  would have to enter the Next bundle graph, and with C3 that means a build-time stub swap, as GitLab
  does (§1.1). This was **not prototyped**. Next is `16.4.6` (`apps/console/package.json:180`).
- **C5 — the console's UI guards stop at `apps/console` + `packages/ui/src`.**
  `scripts/check-shared-surface.mjs:75`. Any UI in `ee/` would be unguarded.
- **Found while reading:**
  - The community scope is single-tenant: `orgId = userId` without `ee/` (`apps/console/lib/auth/scope.ts:26-31`).
  - The multi-org `organization()` plugin is in `ee/`, but `organizations` is granted on the **Pro**
    ("team") plan (`apps/console/lib/billing/plan.ts:44-50`). So `ee/` today means *commercial
    code*, not *Enterprise tier*.
  - The SSO engine's third-party core, `@better-auth/sso`, is **MIT** (its `package.json`; 1.7.1
    installed in the main checkout, while `ee/package.json` declares peer `1.7.25`). Alethia's own SSO
    engine code is `ee/src/sso-provisioning.ts` (311 lines) plus `sso-provider-cap.ts` (101).

---

## 3. Options

In the table, "Self-hoster gets" means what an AGPL self-hoster gets free, and "Competitor can take"
means what a competitor may lawfully reuse. That is still subject to AGPL §13, under which a
modified network service must offer its source.

### (a) Engine in `ee/`, admin surface in core, gated by entitlement (today's SSO)

- **Self-hoster gets:** SSO schema, admin UI, actions, the SP-initiated route, the CLI reads (about
  2,200 lines: `sso.ts` 422, `components/settings/sso/*` 1,243, schema 37, route 92, rpc/CLI/page
  381). Without `ee/` the page shows `FeatureUpsell` (`settings/sso/page.tsx:53`).
- **Competitor can take:** the whole admin surface. To make it work they add MIT `@better-auth/sso`
  and rewrite about 400 lines of provisioning glue. **The SSO moat is thin under every option**,
  because its engine is mostly an MIT library.
- **Cost / risk:** none (status quo).
- **Defects of the shape:**
  - Entitlement checks sit partly in the core action rather than wholly in the engine (`sso.ts:8-12`).
  - The core calls the engine by string path and loses its types (`sso.ts:100-121`).
- **Feature N+1:** the same as (d), without the fixes.

### (b) Everything in `ee/`, UI included, through a UI or route seam

- **Self-hoster gets:** less UI, but the schema stays in core anyway (C1). (b) is therefore never
  literally "everything".
- **Competitor can take:** not the UI source, but rewriting about 1,700 lines of forms costs little.
- **Cost:** high.
  - `ee/` must become a React and Next package in the bundle graph (C2).
  - A stub-swap alias for the community build (C3, C4).
  - A second graph to test.
  - Shared-surface and filter-standard guards blind to `ee/` UI (C5).
  - It contradicts "Shared web code is promoted to `packages/<name>`" (CLAUDE.md §6).
- **Licence question it raises:** whether client bundles built from `ee/` are commercial. GitLab
  answered "MIT" (§1.1).
- **Migration risk:** it moves about 2,000 lines of SSO surface, and the same for teams, roles,
  activity and agent policy. Every move is a route-stub change.
- **Feature N+1:** engine, views and actions in `ee/`; a route stub plus a slot in core; a schema in
  core.

### (c) Split per layer, one rule per layer

| Layer | Home | Reason |
|---|---|---|
| Engine: does the paid thing (auth plugins, PDP, tuple writer, sync jobs) | `ee/` | Removing it removes the capability |
| Policy: who gets it (licence verification, plan → grant, free tier) | `ee/` | Infisical's rule (§1.4). A grant copied into core is an editable grant |
| Vocabulary (the `Entitlements` type, the community all-off baseline) | core | The community fallback needs it (`lib/authz/entitlements.ts:16-17`). Coder and PostHog keep it open |
| Schema | core | C1 |
| Admin UI, actions, route stubs | core | C2–C5, and 4/5 precedents |
| Safety and integrity invariants (slug rules, owner refusals) | core, injected | Already injected (`enterprise.ts:325-337`), and they must hold in both editions |

- **Licensing effect:** the same as (a), plus the plan policy moves out of AGPL.
- **Cost:** low.
- **Feature N+1:** one row per layer.

### (d) Capability ports (recommended): (c) with typed seams

This is (c), plus one typed **port** per capability on `EnterpriseModule`, for example
`sso?: SsoAdminPort`. It is declared edition-neutrally in `packages/enterprise-api` (Apache-2.0,
"contains no Enterprise implementation", `LICENSING.md:13`).

- The core UI calls the port.
- `ee/` implements it, and every port operation enforces its own entitlement.
- An absent port means "not installed", and a port that refuses means "not entitled". Today both
  collapse into one upsell.

- **Licensing effect:** the same as (c).
- **Cost:** moderate. For SSO, rewire `sso.ts` and add one ee adapter. No UI move, no schema change,
  no migration.
- **Risk:** low.
- **Feature N+1, for example SCIM** (`notBuilt("scim")`, `ee/src/index.ts:189-190`):
  - engine `ee/src/scim/`;
  - port `scim?: ScimPort`;
  - route stub `app/api/scim/v2/[...path]/route.ts` → `getEnterprise()?.scim?.handle(req) ?? 404`;
  - token table in `lib/db/schema/`;
  - settings UI in `components/settings/scim/`;
  - key `scim` in `Entitlements` and `false` in `COMMUNITY_ENTITLEMENTS`;
  - a grant in ee policy;
  - one ledger row (§5).

  Every future module has the same six touch points.

### Rejected: commercial files outside `ee/`

`LICENSING.md:16-17` lets a file-level SPDX identifier override the default. A
`LicenseRef-Alethia-Commercial` page under `apps/console/` would avoid the route problem. It is
rejected because it would ship in the community image (C3 removes only `ee`) and in the community
source archive (`scripts/create-community-source.sh:21` excludes only `ee`).

---

## 4. Recommendation and decision rule

**Adopt (d).** The rule:

> **Code goes in `ee/` when it *performs* a paid capability or *decides who is entitled* to one.
> Code that *stores, describes, displays or routes to* a capability stays in core, and reaches it only
> through a seam that answers "absent" in a community build.**

Three corollaries settle the edge cases:

- (i) Schema is always core (C1).
- (ii) A safety or integrity invariant is always core, injected even when the hook that runs it is in
  `ee/`.
- (iii) If a capability's implementation must stay in core, its gate is an **honour gate**, and it
  is declared as one (§5, G2). It is never presented as protection.

| Item | Layer | Rule says | Verdict |
|---|---|---|---|
| `apps/console/app/server/actions/sso.ts` | routes to engine | core | ✓ file. Its entitlement check moves into the engine, behind the port |
| `apps/console/components/settings/sso/*` | display | core | ✓ |
| `apps/console/lib/db/schema/sso.ts` | schema | core (i) | ✓ (its header says "best-effort match … reconcile", `:13-14`, a separate hygiene item) |
| `apps/console/app/(public)/sso/[slug]/route.ts` | route stub | core (C4) | ✓ |
| *(not in audit)* `lib/rpc/procedures/sso.ts`, `app/api/cli/sso/**`, `settings/sso/page.tsx`, `lib/query/use-sso-query.ts` | display / reads | core | ✓ |
| `lib/authz/fga-hierarchy.ts`, `fga-tuples.ts` | describe core grants. Used by core grant code (`app/server/actions/grants.ts`, `lib/authz/grant-scope.ts`, `lib/validations/grants.ts`) | core | ✓ |
| `lib/authz/fga-model.ts`, `fga-mapping.ts` | translate the core registry into OpenFGA terms. Only `enterprise.ts:23-24` consumes them (`fga-model.ts:18-19`: "no @openfga/sdk import — this stays in core") | core ("describes") | ✓, borderline. Moving them would require injecting the registry for zero licensing gain, because the engine using them is in `ee/` |
| `Entitlements` (`lib/authz/types.ts:175-244`), `COMMUNITY_ENTITLEMENTS` (`lib/billing/plan.ts:16`) | vocabulary, community answer | core | ✓ |
| Plan ladder `planEntitlements` (`lib/billing/plan.ts:44-81`), `resolveOrgEntitlements` (`lib/billing/queries.ts:53-62`) | **policy** | `ee/` | ⚠ **misplaced by the rule**. Low leakage: community never consults it (`scope.ts:29-31`). Coupled to hosted billing quotas read in core (`lib/billing/usage-guard.ts:40`, `lib/billing/paddle/overage-sweeper.ts:252`, `lib/rpc/procedures/usage.ts:136`). ⚠ **Wrong comment:** `plan.ts:7-8` says the commercial decision "lives in ee/ (it reads the billing record…)", but the billing read is core `queries.ts:53-62` |
| `ALL_ENTITLEMENTS` (`ee/src/index.ts:53-75`) | policy | `ee/` | ✓ place. ⚠ **a second copy** of the enterprise grant ("mirrors the ladder … inlined", `:64-65`). Give it one home |
| `ALETHIA_LICENSE_ACTIVE` | policy (dev switch) | `ee/` | ✓, **an audit false positive**. Read only at `ee/src/license.ts:60,307`, and honoured only outside a release image (`:298-310`). `queries.ts:51` is a comment, and "replacing" there is half-true |
| `lib/alerts/emit.ts` gate read | gate read | via seam | ✓ **fixed** by #8031 (reads through the enterprise seam), then moved into `ee/` by #8107 |
| `activityExport`, `customRoles`, `advancedAlerting` | was: implementation **in core**, flag-only gate | engine | ✓ **moved** behind capability ports: activity export (#8087, `ee/src/activity-export/`), custom roles authoring (#8101, `ee/src/custom-roles/`; evaluation stays in core's PDP), advanced alerting (#8107, `ee/src/advanced-alerting/`). The core author ceiling for custom roles stays in core |
| `enterprise_contract` (`packages/platform/src/schema.ts:37`) | Alethia's own operator record, not a shipped feature | core chain (i) | ✓ for the chain. Used only by `apps/admin` (`app/orgs/actions.ts:117`, `lib/platform/queries.ts:143`); the console only migrates it (`lib/db/schema/platform.ts:4-9`). It is **not an `ee/` question**: it belongs to the admin split / ops-repo decision |
| `ee/src/index.ts` registry, `organization()`/`sso()` config, the SSO guard | engine glue | `ee/` | ✓ (the guard's coverage: see the first row) |
| `ee/src/license.ts`, `license-keys.ts`, `license-issue.ts`, `ee/scripts/*` | policy and issuance tooling | `ee/` | ✓ |
| `ee/src/openfga-pdp.ts`, `fga-tuple-sync.ts`, `scope.ts` | engine | `ee/` | ✓ (`scope.ts` is Pro's multi-org, see Q4) |
| `ee/src/sso-provisioning.ts`, `sso-provider-cap.ts` | engine | `ee/` | ✓ |
| `ee/src/new-org-setup-hooks.ts`, `org-slug-hooks.ts` | adapters that run injected core invariants | `ee/` with the logic in core (ii) | ✓ (`enterprise.ts:325-337`) |
| `ee/src/agent-policy/` | policy | `ee/` | ✓ (its columns are in core, `types.ts:209-216`) |

---

## 5. Enforcement: what a guard can and cannot see

- **G1, existing: no core import of `@alethia/ee`.**
  - What it does: `scripts/check-open-core-boundary.mjs:62-92` scans all tracked files except
    `.md`/`.mdx`. `apps/console/scripts/lib/ee-boundary.mjs:14` (run by `check-ee-boundary.mjs`) scans only
    `app`/`lib`/`components`/`hooks`.
  - Blind to: logic **copied** out of `ee/`, and untracked files (`OPEN_CORE_BOUNDARY_DECISION.md:51-57`).
- **G2, new: a placement ledger.** Proposed file:
  `apps/console/lib/authz/entitlement-placement.yaml`.
  - What it does: one row per `Entitlements` key, with class `engine` (naming its `ee/` paths) or
    `honour` (with a reason). It is checked in both directions: the keys parsed from `types.ts`
    must equal the ledger keys, every named `ee/` path must exist, and every `honour` row must carry
    a reason.
  - Blind to: whether the named engine really implements the capability, and whether core grows a
    second implementation. It checks a *declaration*, in the same way the shared-surface `reason:`
    ledger does.
  - Note: parsing the interface from text is a rendering, not the type. An entry nested under
    `quotas` must be excluded explicitly.
- **G3, new: entitlement resolution only through the seam.**
  - What it does: an import allowlist for `resolveOrgEntitlements` and `resolvePlanEntitlements`.
    It would have caught `emit.ts:13`. The allowlist would hold `enterprise.ts`, the
    `collaboration.ts` default and the billing and metering readers.
  - Blind to: a re-export under another name, and a direct `organization_billing.plan` read fed to
    `planEntitlements`.
- **G4, new: SPDX by directory.**
  - What it does: every non-JSON file under `ee/` must carry `LicenseRef-Alethia-Commercial`, and no
    file outside `ee/` (docs excepted) may. Today `ee/README.md` states the first half and **nothing
    checks it**. By a manual scan, all 28 non-JSON files comply.
  - Precision: exact for headers.
  - Blind to: copied logic, and to the GitLab-style question of whether built client output inherits
    a header.
- **G5, new: the shape of `ee/`.**
  - What it does: no `pgTable(`, no `drizzle-orm/pg-core`, no `CREATE|ALTER TABLE` literal (rule i);
    no `.tsx`, no `react` and no `next/` import (keeps (d) from drifting into (b)).
  - Blind to: SQL built by concatenation, and tables created outside the repo by an operator running
    a Better Auth migrator.
- **G6, existing: the community image build** (`ci.yml:5351`).
  - What it does: proves that the image *builds* without `ee/`. This is stronger than the string
    check at `check-open-core-boundary.mjs:94-106`.
  - Blind to: commercial code *outside* `ee/`, which would build in. G4 covers that.
  - It runs only when console paths change, and only in the batch lane.
- **G7, a test rather than a guard: port gates.**
  - What it does: for each `engine` row whose port has operations, a unit test in `ee/` that every
    operation refuses without the entitlement.
  - Blind to: operations added to the engine but not to the port.

**No guard can decide the classification itself.** "Does this code perform the capability?" is
semantic. G2 makes the answer explicit and reviewable; it does not make it true.

---

## 6. Open questions for the founder

1. **Rule (d) or (b)?** Should the UI and schema stay in core, with `ee/` holding engine + policy
   (recommended)? Or should `ee/` take the UI too, accepting a second build graph and deciding the
   licence of the client bundles?
2. **The honour gates** `activityExport`, `customRoles` and `advancedAlerting`: should they be
   declared as honour gates, or should their engines move into `ee/`?
3. **The plan ladder:** should the capability grants move into `ee/` policy, with the quotas kept in
   core for hosted metering? Or should it stay in core, with only the wrong comment at `plan.ts:7-8`
   fixed?
4. **Multi-org is commercial code but a Pro feature.** Should AGPL self-hosters stay single-tenant
   (the Coder precedent: `FeatureMultipleOrganizations` is a licensed feature), or should
   `organizations` move to core?
5. **Where do ports live:** in `packages/enterprise-api` (Apache-2.0, reusable by third-party
   editions), or in `apps/console/lib/enterprise.ts` (AGPL)?
6. **`enterprise_contract`:** should it be confirmed as out of scope here and routed to the admin
   split / ops-repo decision?
