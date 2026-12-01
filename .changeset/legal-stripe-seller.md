---
"@repo/legal": minor
"@repo/plan-catalog": patch
---

Paddle is stopped: ALETHIA LABS sells self-serve plans directly by card through Stripe from 1 January 2027. The Terms, Privacy Policy, Consumer rights page and imprint move to version 2026-12-31 (effective 2027-01-01; the Terms change means every user re-accepts). The Refund Policy and the subprocessors page drop Paddle. Prices are stated as excluding VAT, with VAT added at checkout. The imprint shows the NRA e-shop registration number from `LEGAL_ENTITY.eShopRegistrationNumber`, which says it is pending until the number is issued. The Paddle party leaves the processing register. The pricing billing lines say "by card" and "Prices exclude VAT; any VAT due is added at checkout." instead of naming a reseller.

The founder's acceptance of the explainer's legal items (2026-12-01): the Terms and the Refund Policy gain a Bulgarian version (`#bg`) beside the English, like the Consumer rights page, and the Terms are registered in `en` and `bg-BG`; the Consumer rights page carries the model withdrawal form in both languages; the imprint renders no e-shop line until `LEGAL_ENTITY.eShopRegistrationNumber` is set; the pages say credit notes are emailed. `@repo/legal/commerce` adds `consumerGrossPrice` and `consumerPriceLabel` ("€18.00 incl. 20% VAT for EU consumers"), which the console's plan cards show beside each list price, and `@repo/legal` now depends on `@repo/format`. The pricing billing lines add "EU consumers see the price including VAT next to each price."
