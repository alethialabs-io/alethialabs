<!--
SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
SPDX-License-Identifier: AGPL-3.0-only
-->

# Paid go-live, January 2027: the runbook

This runbook opens direct card sales of Pro on the hosted service. Alethia Labs is the seller and
Stripe is the card processor (Payment Element, card only). The steps are in the order they run.

The code lands now and the checkout opens by itself on the **first sale day**: 00:00 in Sofia on
`DIRECT_SALE_OPENS_ON`, or on **2 January 2027** while that key is unset. Before that day every live
card sale is refused (`sale_not_started`), whatever else the vault holds. So:

- **Now, and any day before the first sale day.** The code and every vault key can be in place. The
  card checkout stays **closed**.
- **Once the maintainer says "go".** The maintainer confirms that the company preconditions for
  opening sales are met (capital paid, IP pack signed). Only then is `STRIPE_CARD_CHECKOUT=1` written,
  followed by a redeploy. It can be written before the first sale day: the date gate holds it.
- **The first sale day, 00:00 Sofia.** The checkout opens without a deploy. The console reads the
  clock on every request.

**Moving the first sale day** is one vault key and a redeploy, never a code change:
`DIRECT_SALE_OPENS_ON=<YYYY-MM-DD>`. Only the maintainer decides it. A value that is not a real day
refuses every live sale; it never falls back to the default. The web site's pricing page has its own
copy of the day (see "Known gaps").

The e-shop number (RF0008781) is already published in `packages/legal/src/entity.ts`, so nothing
else is a code change.

## What decides whether a card sale can run

Every gate is read at runtime. None of them is a code flag that is flipped on the day.

| Gate | Where | State until the first sale day |
|---|---|---|
| `STRIPE_CARD_CHECKOUT` is exactly `1` | `apps/console/lib/billing/provider/direct-card.ts` (`directCardCheckoutStatus`) | unset until the maintainer's "go"; may then be set ahead of the day |
| Today's Sofia day is on or after the first sale day | same file (`directSaleOpensOn`, `directSaleStarted`): `DIRECT_SALE_OPENS_ON`, default `DEFAULT_DIRECT_SALE_OPENS_ON` = `2027-01-02` | not yet, so every live sale is refused (`sale_not_started`) |
| `NRA_ESHOP_NUMBER` has the right shape (1–10 letters, digits or `-`) | same file (`nraEshopNumber`) | `RF0008781`, already in the vault |
| `NRA_ESHOP_NUMBER` equals `LEGAL_ENTITY.eShopRegistrationNumber` (the number the imprint shows) | same file (`nra_eshop_number_unpublished`) | equal |
| `STRIPE_TAX_ENABLED` is exactly `true` | `apps/console/lib/billing/stripe-tax-switch.ts` | set after the Stripe live check (step 1) |
| The buyer's market cell is open for a Stripe sale | `packages/legal/src/commerce.ts` (`directSaleCell`), asked by `apps/console/lib/billing/eligibility.ts` (`marketOpen`) only when every gate above passes | EU consumers, Bulgarian organizations, EU organizations with a VAT number, and organizations outside the EU except Canada (`DIRECT_SALE_CLOSED_COUNTRIES`) |
| The sales provider is Stripe | `BILLING_PROVIDER`, which defaults to `stripe` in `scripts/ci/deploy-console-assemble-env.sh` | `stripe` |
| Sales are made as a VAT-registered supplier | `apps/console/lib/billing/seller-vat.ts` (`sellerVatRegistered`): the registration date (01.12.2026) has passed **and** a live sale is configured (the keys **and** the first sale day) | false, so an EU business with a VAT number is offered complimentary Early Access |

The card-less Pro trial opens at the same moment as paid checkout. `trialSalesOpen` is
`paidSalesOpen` (`apps/console/lib/billing/trial/index.ts`).

`LEGAL_ENTITY.vatRegistered` in `packages/legal/src/entity.ts` is `true` from the go-live PR, which
also fills `PAID_MARKETS` (`packages/legal/src/paid-markets.ts`) with the cells in the table's market
row inside the decided markets: EU consumers, Bulgarian businesses, EU businesses with a VAT number,
and US businesses (Canada stays closed). Neither opens a sale: the console's commerce code does not read the flag
(`apps/console/tests/lib/billing/seller-vat.test.ts` fails if it does), and the purchase gate reads
`PAID_MARKETS` only while the gates above pass (`marketOpen` in
`apps/console/lib/billing/eligibility.ts`). What the cells change is the launch state:
`paidLaunchState()` (`packages/legal/src/launch.ts`) reads `open`, which is the first half of beta
predicate B5 (`docs/beta/README.md`), and the public pages that read the list (refunds, consumer
rights, the open-market sentence) stop saying nothing is on sale once the build that carries them
is deployed.

A vault key reaches the console only through the emit list in
`scripts/ci/deploy-console-assemble-env.sh`. A changed vault value takes effect only on the next
`deploy-console` run.

## Tools used below

- `bash scripts/ops/paid-golive-vault.sh status | set KEY=VALUE | unset KEY [--dry-run]` reads or
  changes exactly four keys in `alethia/prod/env`: `NRA_ESHOP_NUMBER`, `STRIPE_TAX_ENABLED`,
  `STRIPE_CARD_CHECKOUT` and `DIRECT_SALE_OPENS_ON`. It reads the vault's location from the
  `prod-env` profile in `scripts/creds/profiles.json` and uses the `alethia-sso` AWS profile. None of
  the four keys is a secret. The script never prints any other key. It refuses
  `STRIPE_CARD_CHECKOUT=1` until the vault holds the e-shop number and `STRIPE_TAX_ENABLED=true`, and
  a `DIRECT_SALE_OPENS_ON` that is not a real `YYYY-MM-DD` day. It does not refuse on the calendar:
  the console's date gate does that.
- `gh workflow run deploy-console.yml --ref main` redeploys `main` with the current vault.

Run the vault script from a checkout of this repository. If the AWS session has expired, sign in
first with `aws sso login --profile alethia-sso`.

## Step 0: the e-shop number (done)

The NRA issued `RF0008781` on 2026-12-09. It is published in `packages/legal/src/entity.ts`
(`eShopRegistrationNumber`) and is already in the vault as `NRA_ESHOP_NUMBER`. If the web site's
imprint does not show it yet, bump `@alethialabs/legal` in `alethialabs-io/web` to the version that
carries it.

## Step 1: now, deploy with the checkout closed

1. **This PR lands now.** It is safe before the first sale day: the date gate refuses every live sale
   until then. Mergify merges it into `dev`.
2. **Check the Stripe live account.** Every line must pass:

   ```bash
   pnpm creds stripe-live -- pnpm -C apps/console run stripe:check -- --live \
     --webhook-url=https://alethialabs.io/api/webhooks/stripe
   ```

   This covers the head office, the Bulgarian tax registration, the account tax ID BG208913663, the
   prices and the webhook. The dashboard-only settings are in
   `apps/console/docs/stripe-prod-runbook.md` §3.
3. **Promote.** Pick the newest green `dev` commit that contains this PR, and check:
   `git merge-base --is-ancestor <commit of this PR> <sha>`. Then dispatch the promotion:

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
4. **Write the key that does not open the checkout** (the e-shop number is already there), once the
   Stripe live check in item 2 passes:

   ```bash
   bash scripts/ops/paid-golive-vault.sh set STRIPE_TAX_ENABLED=true --dry-run
   bash scripts/ops/paid-golive-vault.sh set STRIPE_TAX_ENABLED=true
   bash scripts/ops/paid-golive-vault.sh status
   ```

   `status` must show `RF0008781`, `true`, `STRIPE_CARD_CHECKOUT (unset)` and
   `DIRECT_SALE_OPENS_ON (unset: 2027-01-02, the default)`. The number must be exactly
   `LEGAL_ENTITY.eShopRegistrationNumber`, or the checkout stays closed (`nra_eshop_number_unpublished`).
5. **Redeploy** with `gh workflow run deploy-console.yml --ref main`, and wait for it to go green.
6. **Confirm it is still closed.** Sign in at `https://alethialabs.io` with an organization and open
   Upgrade to Pro. The sheet must say Pro is not on sale yet. Then open
   `https://alethialabs.io/imprint`. It must show the e-shop registration number.

## Step 2: arm the switch, then the first sale day opens it

1. **Get the maintainer's go-ahead.** The maintainer confirms that the company preconditions for
   opening sales are met. This cannot be checked from the repository. Do not go on without an
   explicit "go". The go may come any day before the first sale day.
2. **Arm the switch:**

   ```bash
   bash scripts/ops/paid-golive-vault.sh set STRIPE_CARD_CHECKOUT=1 --dry-run
   bash scripts/ops/paid-golive-vault.sh set STRIPE_CARD_CHECKOUT=1
   gh workflow run deploy-console.yml --ref main
   ```

   Wait for the deploy to go green. Before the first sale day, repeat step 1's item 6: the checkout
   must still say Pro is not on sale (`sale_not_started`).
3. **On the first sale day, after 00:00 Sofia,** open Upgrade to Pro. The checkout must now be
   offered. No deploy is needed.
4. **Smoke test: a real purchase, then a refund.** The maintainer does this on production, with a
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
5. **Check the other cells.** With a second organization, declare an organization in Germany with a
   VAT number. Checkout must now be offered (reverse charge). Until the first sale day it was routed
   to complimentary Early Access. Stop before paying.

## Rollback

**Close the checkout.** This is always allowed and takes one key:

```bash
bash scripts/ops/paid-golive-vault.sh unset STRIPE_CARD_CHECKOUT
gh workflow run deploy-console.yml --ref main
```

New card sales are then refused (`card_checkout_disabled`), and the trial is no longer offered.
Before the first sale day, `set DIRECT_SALE_OPENS_ON=<a later day>` and a redeploy also postpones the
opening without disarming the switch. An EU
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

- **The web site's pricing page keeps its own copy of the first sale day.** Since web#86 it reads the
  console's keys from the box `.env` (`apps/marketing/lib/billing/paid-availability.ts`), which this
  PR now emits, but its day is the constant `DIRECT_SALE_OPENS_ON = "2027-01-02"` in that repo. If
  the vault's `DIRECT_SALE_OPENS_ON` moves the day, the pricing page does not follow until the web
  site reads the same key (this PR emits it into the same `.env`) or its constant is changed.
- **`PAID_LAUNCH_ANNOUNCED_FOR`** (`packages/legal/src/launch.ts`) is `null`. Setting it to
  `"2027-01-02"` would make every surface that reads the launch state say "available from 2 Jan 2027"
  during December. That is a public promise, so only the maintainer decides it.
