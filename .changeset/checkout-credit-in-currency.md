---
"@repo/plan-catalog": patch
---

`checkoutFeaturesIn(currency)` and a `creditSuffix` on the plan features let a checkout state the included usage credit in the currency the buyer is charged ("€18/mo toward metered runner-minutes" for an EU consumer), instead of always in USD. The static `detail` text is unchanged.
