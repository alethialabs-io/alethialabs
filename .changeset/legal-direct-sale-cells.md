---
"@repo/legal": minor
---

Adds the direct-sale market cells for sales where Alethia Labs is the seller (Stripe as its card processor), next to `MOR_MARKETS`: `directSaleCell`, `directSaleMarketOpen`, `marketOpenFor(provider, …)`, `SELLER_FOR_PROVIDER` and `BG_STANDARD_VAT_RATE_PERCENT`. EU consumers are served at Bulgarian VAT 20%, Bulgarian organizations at 20%, other EU organizations only with a VAT number under the reverse charge, organizations outside the EU outside the scope of Bulgarian VAT, and consumers outside the EU are refused. Nothing reads them to open a sale yet.
