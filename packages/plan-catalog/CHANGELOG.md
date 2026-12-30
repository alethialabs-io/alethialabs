# @repo/plan-catalog

## 3.1.0

### Minor Changes

- f7e559e: Catalog versions and a feature registry. `PLAN_CATALOG_VERSIONS` and `AI_CATALOG_VERSIONS` hold the terms of every published version of each line (price, overage rate, limits, and the AI tiers' switches), append-only, with `planCatalogVersion`, `aiCatalogVersion`, `currentPlanCatalogVersion` and `currentAiCatalogVersion` to read them. `FEATURES` registers every plan and AI-tier switch and limit with its class (`security`, `paid`, `operational`), and `PLAN_SWITCH_KEYS`, `PLAN_LIMIT_KEYS`, `AI_SWITCH_KEYS` and `AI_LIMIT_KEYS` list them. Each entry says whether it is protected (`PROTECTED_FEATURE_KEYS`: the sign-in, offboarding and audit controls, which no staff switch-off and no experiment can remove once a plan includes them) and what it depends on. `RemovableFeatureKey` is the type of a feature staff may switch off, and `ExperimentChange` the only shape of change an experiment makes: a switch turned on or a limit raised, for any organization (`experimentAdds` checks it against the baseline). `PLAN_CATALOG`, `AI_PLAN_CATALOG` and `RUNNER_MINUTE_OVERAGE_PER_1000` now read their amounts from the current version; every value is unchanged.

## 3.0.0

### Major Changes

- d035451: `EU_COUNTRIES` is renamed `EUR_BILLING_COUNTRIES`, because it is no longer only the EU and EEA: Andorra, Monaco, San Marino and Vatican City (AD, MC, SM, VA) are now billed in EUR too, so `resolveCurrency` returns `"eur"` for them. The set decides the billing currency only; whether a buyer is in the EU for VAT is `EU_MEMBER_STATES` in `@repo/legal/commerce`, which is unchanged.
- 08322cf: Pro no longer carries an included usage credit: `PlanCatalogEntry.includedCredit`, `planIncludedCreditCents` and `CheckoutFeature.creditSuffix` are removed. Pro's checkout lines now state the included runner-minutes and an "Extra runner-minutes" line priced per minute in the buyer's currency (`CheckoutFeature.overageRateSuffix`, filled by `checkoutFeaturesIn`). `formatRunnerMinuteRate(currency, locale?, per1000Minor?)` formats that rate with three or four decimals, in Bulgarian with the decimal comma, and `checkoutFeaturesIn` takes an optional `{ locale, consumerGrossPer1000 }` to state the VAT-inclusive rate beside the net one.

## 2.1.3

### Patch Changes

- Updated dependencies [854a223]
  - @repo/cloud-catalog@0.2.1

## 2.1.2

### Patch Changes

- Updated dependencies [42afadd]
  - @repo/cloud-catalog@0.2.0

## 2.1.1

### Patch Changes

- 2222e69: Bulgarian plan taglines rewritten in plain, natural Bulgarian (no calques); Enterprise's price label reads „По запитване“, and custom roles are „Собствени роли“ as on the pricing page.

## 2.1.0

### Minor Changes

- caf4546: Bulgarian interface text for the purchase path: `localizePlan` / `localizeAiPlan` and a `locale` argument on the price-label and availability copy (plan-catalog), `openMarketSummary(cells, "bg")` (legal), and a `locale` and `languageSwitch` on `SiteShell` with the chrome's words in `site-text` (brand). English output is unchanged.

## 2.0.0

### Major Changes

- 604e4ab: The deprecated plan id `team` is gone (#8323). `PlanId` is `CatalogPlanId` (`community | pro | enterprise`) again, `PlanCatalogEntry.id` is typed `CatalogPlanId`, and `LegacyProPlanId` and `resolvePlanId` are removed. `planMeta("team")` no longer reads as Pro. Callers that still name `team` must use `pro`.

## 1.0.2

### Patch Changes

- 563f543: `checkoutFeaturesIn(currency)` and a `creditSuffix` on the plan features let a checkout state the included usage credit in the currency the buyer is charged ("€18/mo toward metered runner-minutes" for an EU consumer), instead of always in USD. The static `detail` text is unchanged.

## 1.0.1

### Patch Changes

- 74ed2a2: Paddle is stopped: ALETHIA LABS sells self-serve plans directly by card through Stripe from 1 January 2027. The Terms, Privacy Policy, Consumer rights page and imprint move to version 2026-12-03 (effective the same day; the Terms change means every user re-accepts). Card checkout itself stays closed until the NRA e-shop number is issued. The Refund Policy and the subprocessors page drop Paddle. Prices are stated as excluding VAT, with VAT added at checkout. The imprint shows the NRA e-shop registration number from `LEGAL_ENTITY.eShopRegistrationNumber`, which says it is pending until the number is issued. The Paddle party leaves the processing register. The pricing billing lines say "by card" and "Prices exclude VAT; any VAT due is added at checkout." instead of naming a reseller.

  The founder's acceptance of the explainer's legal items (2026-12-01): the Terms and the Refund Policy gain a Bulgarian version (`#bg`) beside the English, like the Consumer rights page, and the Terms are registered in `en` and `bg-BG`; the Consumer rights page carries the model withdrawal form in both languages; the imprint renders no e-shop line until `LEGAL_ENTITY.eShopRegistrationNumber` is set; the pages say credit notes are emailed. `@repo/legal/commerce` adds `consumerGrossPrice` and `consumerPriceLabel` ("€18.00 incl. 20% VAT for EU consumers"), which the console's plan cards show beside each list price, and `@repo/legal` now depends on `@repo/format`. The pricing billing lines add "EU consumers see the price including VAT next to each price."

## 1.0.0

### Major Changes

- 7fa8783: The plan sold as Pro has the id `pro`, not `team` (#7989). The catalog entry says `pro`, and the new `CatalogPlanId` is the strict id. For one release `PlanId` still admits the deprecated `team` (`LegacyProPlanId`), and `planMeta`/`resolvePlanId` read it as `pro`; #8323 removes it. `@repo/platform`'s `console-refs` declares `billing_plan` as `community | pro | enterprise` to match the console's migrated enum. `@repo/legal`'s refunds page reads the Pro plan's name through the new id; the rendered text is unchanged.

## 0.1.1

### Patch Changes

- ee66a06: Each package ships a README.
- Updated dependencies [ee66a06]
  - @repo/cloud-catalog@0.1.1

## 0.1.0

### Minor Changes

- 4797c47: First npm release, as `@alethialabs/assets`, `@alethialabs/cloud-catalog` and `@alethialabs/plan-catalog`, so the marketing site can build outside this repository (#7969). `assets` ships its `static/` directory verbatim.

### Patch Changes

- Updated dependencies [4797c47]
  - @repo/cloud-catalog@0.1.0
