---
"@repo/plan-catalog": major
---

Pro no longer carries an included usage credit: `PlanCatalogEntry.includedCredit`, `planIncludedCreditCents` and `CheckoutFeature.creditSuffix` are removed. Pro's checkout lines now state the included runner-minutes and an "Extra runner-minutes" line priced per minute in the buyer's currency (`CheckoutFeature.overageRateSuffix`, filled by `checkoutFeaturesIn`). `formatRunnerMinuteRate(currency, locale?, per1000Minor?)` formats that rate with three or four decimals, in Bulgarian with the decimal comma, and `checkoutFeaturesIn` takes an optional `{ locale, consumerGrossPer1000 }` to state the VAT-inclusive rate beside the net one.
