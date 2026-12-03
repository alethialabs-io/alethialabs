# What lives in this repository

This repository is **Alethia, the product**. A person who clones it should find the product, what they need to build, test and contribute to it, and the commercial tier in `ee/`. They should not find the company that makes it.

`pnpm check:public-surface` (`scripts/check-public-surface.mjs`) enforces the path half of this policy.

## Belongs here

| What | Where |
|---|---|
| The product | `apps/console`, `apps/cli`, `apps/runner`, `apps/docs`, `packages/*` (except the company packages below), `infra/templates`, `infra/connector`, helm charts, `deploy/selfhost` |
| The product's health contract | `packages/status-contract`, published as `@alethialabs/status-contract`: the probes, monitored hosts and summary payload that the status page and the console's `/api/health` share. It stayed here when the status page itself moved to `alethialabs-io/web` |
| The commercial tier | `ee/`, under `LicenseRef-Alethia-Commercial`. Enterprise features live in `ee/`; the core keeps only the interface and the loader (`check:open-core`) |
| Contributor tooling | CI, lint and test configuration; `AGENTS.md`; the agent skills and guards a contributor uses |
| Worked examples | `examples/` (add-on values), read by the console's tests |
| The product's own test estate | The e2e cloud-account stacks that the product's e2e runs use, until they get their own home |
| This repository's own settings | `infra/github`: the rulesets, environments and variables of this repository. It stays public (maintainer ruling 2026-12-03, #7970): GitHub's API exposes the rulesets anyway, and the required `check-required-checks.mjs` parses it |
| The e2e token issuer | `infra/e2e-issuer`, `apps/e2e-issuer`, `infra-e2e-issuer.yml`, `deploy-e2e-issuer.yml`. Product test infrastructure, like `infra/aws-e2e` (ruling 2026-12-03, #7970) |
| The self-host SES reference stack | `infra/email-ses` and `infra-email-ses.yml`, which the self-host email docs point at. Its company half, `infra/email-ses/bootstrap/` and the `RETIRE.md` runbook, moved to the private ops repo (ruling 2026-12-03, #7970) |

## Does not belong here

| Class | Why | Where it goes |
|---|---|---|
| `staff-app` | The staff admin app operates the hosted service | `alethialabs-io/web` |
| `marketing-site` | The marketing site, blog and the site's own assets describe the company | `alethialabs-io/web` (copied at `cfc74bc6`, frozen, deleted here in #7969 step 6) |
| `marketing` | The status page and the brand skill describe the company | `alethialabs-io/web` for the status page (web#19), the private harness for the brand skill (harness#5); frozen, deleted here in #7969 step 7 |
| `company-finance` | Alethia Labs' own invoicing, VAT filing and legal facts. Not `packages/legal/src/pages/`: the sealed legal page text ships in the public `@alethialabs/legal` | A private package behind a console billing interface |
| `company-estate-infra` | Infrastructure for the company's own accounts, mail, backups and books | A private ops repo |
| `hosted-prod-deploy` | The deploy of the hosted service | To be designed: the box runs compose from this checkout today |
| `company-ops-notes` | The agents' programme ledger, coordination rules and credential broker | Private, per the harness curation |
| `dead` | Left over from before Alethia | Deleted |

The exact path prefixes for each class are in `CLASSES` in `scripts/check-public-surface.mjs`. The files still here are listed in `scripts/public-surface-ledger.json`, and the cleanup board starts at #7967.

## How the check works

- **A tracked file in a class that the ledger does not list fails.** That is new company content: put it in its destination instead.
- **A ledger entry whose file is gone also fails.** A change that moves a directory out runs `node scripts/check-public-surface.mjs --prune` in the same diff, so the ledger only shrinks.
- **Nothing adds entries automatically.** Growing the ledger is a reviewed hand edit.

## Frozen classes

When a class is copied to its destination repo, it is marked `frozen: true` in `CLASSES`, in the same PR that starts the copy. From then on a PR may delete its files here, but may not add, modify or rename into them, so every change goes to the destination. The admin split skipped this step. The two copies diverged for two days, and production ran the copy without six later changes, two of them security fixes.

Before production switches to the destination, diff the destination against this repo's tree at the commit it was copied from.

### Frozen now

| Class | Copied to | At `dev` commit |
|---|---|---|
| `marketing-site` (`apps/marketing/`, `apps/blog/`, `packages/assets/static/mkt-assets/`) | `alethialabs-io/web` (#7969 step 3) | `cfc74bc6c09395ef4177c0edaccb753148b23d3c` |
| `marketing` (`packages/status/`, `infra/status/`, `.github/workflows/infra-status.yml`, `.claude/skills/alethia-design/`) | `alethialabs-io/web` (web#19) and the private harness (harness#5) | deleted in #7969 step 7 |

Neither class holds files any more. Step 6 of #7969 deleted `marketing-site`, and production runs web's images. Step 7 deleted `marketing`: the status page is applied from `alethialabs-io/web` (since 2026-12-01), and the brand skill installs from the private harness. Both classes stay in `CLASSES`, frozen, so a file added back under one of their prefixes fails twice: as new content with no ledger entry, and as a change to a frozen class.

### The versioning bot's exemption

On every release, the package-versioning bot (changesets) edits every workspace app, frozen or not. It bumps the `version` in `package.json`, rewrites workspace dependency ranges and prepends to `CHANGELOG.md`. Those edits reach the freeze in the merge queue's batch PR. On 11-29 they dequeued #8120, the PR that froze `apps/admin`. So, in a frozen class:

- A `CHANGELOG.md` is always allowed.
- A **modified** `package.json` is allowed only when its two versions, parsed as JSON, differ in nothing but:
  - the string value of `version`;
  - the string values of keys that already exist in `dependencies`, `devDependencies`, `peerDependencies` or `optionalDependencies`.

  The check reads both versions from the contents API, at the PR's merge base and at its head. A file it cannot read or parse fails.
- Everything else is still a violation: adding or removing a dependency, changing a script or any other field, and adding or renaming a `package.json`.

The exemption tests what the change looks like, not who made it. A person who bumps a frozen app's version passes as well. That edit changes nothing the destination's copy runs, and the destination's copy is the only thing the freeze protects.

## What the check does not see

- **Git history.** Moving a file does not remove it from public history, and the history is not rewritten.
- **Text inside product files**, such as an internal hostname or an account identifier in a comment. `check:forbidden-names` and gitleaks cover text, each for its own stated set.
- **Commercial code outside `ee/`.** That is `check:open-core`'s question.
- **A new kind of company content.** The classes are a hand-written list. When something new appears, add a class.
