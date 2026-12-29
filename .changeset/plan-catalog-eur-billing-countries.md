---
"@repo/plan-catalog": major
---

`EU_COUNTRIES` is renamed `EUR_BILLING_COUNTRIES`, because it is no longer only the EU and EEA: Andorra, Monaco, San Marino and Vatican City (AD, MC, SM, VA) are now billed in EUR too, so `resolveCurrency` returns `"eur"` for them. The set decides the billing currency only; whether a buyer is in the EU for VAT is `EU_MEMBER_STATES` in `@repo/legal/commerce`, which is unchanged.
