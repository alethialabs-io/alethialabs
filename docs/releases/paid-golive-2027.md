<!--
SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
SPDX-License-Identifier: AGPL-3.0-only
-->

# Paid go-live, January 2027: the runbook

This runbook opens direct card sales of Pro on the hosted service. Alethia Labs is the seller and
Stripe is the card processor (Payment Element, card only). The steps are in the order they run.

There are two dates:

- **31 December 2026.** Everything is deployed, but the card checkout stays **closed**. No paid sale
  may happen in 2026.
- **2 January 2027.** The maintainer confirms that the company preconditions for opening sales are
  met. Then the checkout is switched on with one vault key and a redeploy.

Before the NRA issues the e-shop number, one code change is still open. Everything else is
configuration.

## What decides whether a card sale can run

Every gate is read at runtime. None of them is a code flag that is flipped on the day.

| Gate | Where | State until 2 Jan |
|---|---|---|
| `STRIPE_CARD_CHECKOUT` is exactly `1` | `apps/console/lib/billing/provider/direct-card.ts` (`directCardCheckoutStatus`) | unset, so every live sale is refused (`card_checkout_disabled`) |
| `NRA_ESHOP_NUMBER` has the right shape (1–10 letters, digits or `-`) | same file (`nraEshopNumber`) | set on 31 Dec |
| `NRA_ESHOP_NUMBER` equals `LEGAL_ENTITY.eShopRegistrationNumber` (the number the imprint shows) | same file (`nra_eshop_number_unpublished`) | equal from 31 Dec |
| `STRIPE_TAX_ENABLED` is exactly `true` | `apps/console/lib/billing/stripe-tax-switch.ts` | set on 31 Dec |
| The buyer's market cell is open for a Stripe sale | `packages/legal/src/commerce.ts` (`directSaleCell`), asked by `apps/console/lib/billing/eligibility.ts` (`marketOpen`) only when the three keys above are set | EU consumers, Bulgarian organizations, EU organizations with a VAT number, and organizations outside the EU |
| The sales provider is Stripe | `BILLING_PROVIDER`, which defaults to `stripe` in `scripts/ci/deploy-console-assemble-env.sh` | `stripe` |
| Sales are made as a VAT-registered supplier | `apps/console/lib/billing/seller-vat.ts` (`sellerVatRegistered`): the registration date (01.12.2026) has passed **and** the three keys above are set | false, so an EU business with a VAT number is offered complimentary Early Access |

The card-less Pro trial opens at the same moment as paid checkout. `trialSalesOpen` is
`paidSalesOpen` (`apps/console/lib/billing/trial/index.ts`).

`LEGAL_ENTITY.vatRegistered` in `packages/legal/src/entity.ts` stays `false`. It is not flipped for
go-live, and the console's commerce code does not read it
(`apps/console/tests/lib/billing/seller-vat.test.ts` fails if it does).

A vault key reaches the console only through the emit list in
`scripts/ci/deploy-console-assemble-env.sh`. A changed vault value takes effect only on the next
`deploy-console` run.

## Tools used below

- `bash scripts/ops/paid-golive-vault.sh status | set KEY=VALUE | unset KEY [--dry-run]` reads or
  changes exactly the three keys above in `alethia/prod/env`. It reads the vault's location from the
  `prod-env` profile in `scripts/creds/profiles.json` and uses the `alethia-sso` AWS profile. None of
  the three keys is a secret. The script never prints any other key. It refuses
  `STRIPE_CARD_CHECKOUT=1` before 1 January 2027 (Sofia time), and it refuses it until the vault holds
  the e-shop number and `STRIPE_TAX_ENABLED=true`.
- `gh workflow run deploy-console.yml --ref main` redeploys `main` with the current vault.

Run the vault script from a checkout of this repository. If the AWS session has expired, sign in
first with `aws sso login --profile alethia-sso`.

## Step 0: when the NRA issues the e-shop number (mid-December)

The format is not known yet. The code accepts 1 to 10 letters, digits or hyphens: the `e_shop_n`
field in the Наредба Н-18 Прил. 38 XSD. If the issued number has any other shape, **stop**. Widen
`NRA_ESHOP_NUMBER_SHAPE` in `apps/console/lib/billing/provider/direct-card.ts` and `ESHOP_RE` in
`scripts/ops/paid-golive-vault.sh` first, in one PR, with tests.

1. Open a PR into `dev` that publishes the number:
   - `packages/legal/src/entity.ts`: `eShopRegistrationNumber: "<number>",`
   - `docs/legal/legal-set.json`: the claim `imprint.eshop-number-hidden-until-issued` cites
     `eShopRegistrationNumber: null,` as evidence, so `node scripts/check-legal-set.mjs` fails until
     the claim is rewritten. Its new evidence is that the imprint now shows the number.
   - a changeset: `"@repo/legal": patch`.
   - `apps/console/tests/billing/early-access-gate.test.ts`, `eligibility-provider.test.ts` and
     `paid-order.test.ts` assert that `LEGAL_ENTITY.vatRegistered` is `false`. That stays true and
     needs no change.

   The imprint's source (`packages/legal/src/pages/imprint.tsx`) does not change, so its sealed
   `contentHash` stays valid. The imprint shows the line as soon as this is deployed. That is
   correct: the number exists, and showing it opens no sale.
2. Mergify merges the PR. `version-packages.yml` then opens the "Version packages" PR. It is queued
   like any other PR.
3. The next promotion publishes the new `@alethialabs/legal` from `main`
   (`release-packages.yml`).
4. In `alethialabs-io/web`, bump `@alethialabs/legal` to that version so the public imprint shows the
   number too. Agents merge a green PR there with
   `gh pr merge <n> -R alethialabs-io/web --squash --match-head-commit <head sha>`.

## Step 1: 31 December 2026, deploy with the checkout closed

1. **Undraft this PR** (it must not be undrafted before 2026-12-31). Mergify merges it into `dev`.
   Confirm that step 0's PR has also merged.
2. **Check the Stripe live account.** Every line must pass:

   ```bash
   pnpm creds stripe-live -- pnpm -C apps/console run stripe:check -- --live \
     --webhook-url=https://alethialabs.io/api/webhooks/stripe
   ```

   This covers the head office, the Bulgarian tax registration, the account tax ID BG208913663, the
   prices and the webhook. The dashboard-only settings are in
   `apps/console/docs/stripe-prod-runbook.md` §3.
3. **Promote.** Pick the newest green `dev` commit that contains both PRs, and check:
   `git merge-base --is-ancestor <commit of each PR> <sha>`. Then dispatch the promotion:

   ```bash
   gh workflow run promote.yml --ref main -f sha=<sha>
   ```

   When `gh pr checks <n>` shows no failed or pending check, and every `Release gate (<leg>)` has
   passed, merge it:

   ```bash
   gh pr merge <n> --merge --match-head-commit <head sha>
   ```

   The push to `main` runs `deploy-console.yml`, because this PR changes
   `scripts/ci/deploy-console-assemble-env.sh`. Wait for it to go green, including the smoke test.
4. **Write the two keys that do not open the checkout:**

   ```bash
   bash scripts/ops/paid-golive-vault.sh set NRA_ESHOP_NUMBER=<number> --dry-run
   bash scripts/ops/paid-golive-vault.sh set NRA_ESHOP_NUMBER=<number>
   bash scripts/ops/paid-golive-vault.sh set STRIPE_TAX_ENABLED=true
   bash scripts/ops/paid-golive-vault.sh status
   ```

   `status` must show the number, `true`, and `STRIPE_CARD_CHECKOUT (unset)`. Use the number exactly
   as `LEGAL_ENTITY.eShopRegistrationNumber` holds it. If the two differ, the checkout stays closed
   on 2 January (`nra_eshop_number_unpublished`).
5. **Redeploy** with `gh workflow run deploy-console.yml --ref main`, and wait for it to go green.
6. **Confirm it is still closed.** Sign in at `https://alethialabs.io` with an organization and open
   Upgrade to Pro. The sheet must say Pro is not on sale yet. Then open
   `https://alethialabs.io/imprint`. It must show the e-shop registration number.

## Step 2: 2 January 2027, open the checkout

1. **Get the maintainer's go-ahead.** The maintainer confirms that the company preconditions for
   opening sales are met. This cannot be checked from the repository. Do not go on without an
   explicit "go".
2. **Switch it on:**

   ```bash
   bash scripts/ops/paid-golive-vault.sh set STRIPE_CARD_CHECKOUT=1 --dry-run
   bash scripts/ops/paid-golive-vault.sh set STRIPE_CARD_CHECKOUT=1
   gh workflow run deploy-console.yml --ref main
   ```

   Wait for the deploy to go green.
3. **Smoke test: a real purchase, then a refund.** The maintainer does this on production, with a
   real card:
   1. In an organization, open Upgrade to Pro. Declare yourself as an individual (consumer) with a
      billing address in Bulgaria. Tick the box that asks for the service to start now. A consumer
      order requires it (`apps/console/lib/billing/immediate-start.ts`).
   2. Pay. The charge must be **€21.60**: €18.00 plus 20% Bulgarian VAT (€3.60). In the Stripe
      dashboard, the payment and its invoice must show €3.60 of tax.
   3. Check the console's receipt email. It must have the фактура PDF attached, and the фактура must
      show:
      - 20% VAT
      - the supplier VAT number BG208913663
      - the Наредба Н-18 чл. 52о block with the e-shop number
   4. Check that the organization is on Pro. Check that Billing lists the фактура.
   5. Withdraw **on the same day**: Billing → withdraw from the contract. The retained amount is
      proportional to whole days supplied, so a same-day withdrawal refunds the full €21.60
      (`withdrawalOutcome` in `packages/legal/src/commerce.ts`). Stripe must show the refund. A
      credit note (кредитно известие) against the фактура must be emailed, and it must be listed in
      Billing. If the console refunds less, refund the rest in the Stripe dashboard. That also issues
      a credit note, through the `charge.refunded` webhook.
   6. The order and its refund go into January's e-shop report (Наредба Н-18 Прил. 38).
4. **Check the other cells.** With a second organization, declare an organization in Germany with a
   VAT number. Checkout must now be offered (reverse charge). Until step 2 it was routed to
   complimentary Early Access. Stop before paying.

## Rollback

**Close the checkout.** This is always allowed and takes one key:

```bash
bash scripts/ops/paid-golive-vault.sh unset STRIPE_CARD_CHECKOUT
gh workflow run deploy-console.yml --ref main
```

New card sales are then refused (`card_checkout_disabled`), and the trial is no longer offered. An EU
business with a VAT number is routed back to complimentary Early Access.

**Leave `NRA_ESHOP_NUMBER` and `STRIPE_TAX_ENABLED` set.** A subscription that already exists keeps
renewing through Stripe. The фактура for a renewal paid by card needs the e-shop number
(`apps/console/lib/billing/factura/issue.ts`, `no_eshop_number`). Stripe Tax must stay on, or the
renewal is invoiced with no VAT. Unset them only once no subscription bought by card is active.

**Bad code** goes back through `deploy-console`'s own rollback (`scripts/ci/deploy-console-rollback.sh`
restores the previous image tags) or a revert PR into `dev` and a promotion. The vault is not part of
either. Close the checkout first if the bad code is on the payment path.

**Refund a customer** with a consumer withdrawal in the console, or with a refund in the Stripe
dashboard. Either one issues the credit note.

## Known gaps on 2 January

- **The public pricing page in `alethialabs-io/web` will still say Pro is not on sale.**
  `apps/marketing/components/landing/pricing.tsx` reads `paidLaunchState()`, and the home page reads
  `openMarketSummary()`, both from `@alethialabs/legal/launch`. Both read only the old `PAID_MARKETS`
  table, which stays empty: a direct sale is opened by the console's environment, which the web site
  cannot see (`packages/legal/src/launch.ts`, header). The web site needs its own way to know that
  sales are open before 2 January, for example its own deploy flag set in the same step as
  `STRIPE_CARD_CHECKOUT`. This is not part of this PR.
- **`PAID_LAUNCH_ANNOUNCED_FOR`** (`packages/legal/src/launch.ts`) is `null`. Setting it to
  `"2027-01-02"` would make every surface that reads the launch state say "available from 2 Jan 2027"
  during December. That is a public promise, so only the maintainer decides it.
