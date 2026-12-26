---
"@repo/legal": minor
---

Paid go-live, 2027-01-01: `PAID_MARKETS` lists the direct-sale cells inside the decided markets (individuals in the 27 EU member states, businesses in Bulgaria, businesses in the other member states that give a VAT number, and businesses in the US; Canada stays closed), and `LEGAL_ENTITY.vatRegistered` is `true` (BG208913663, registered from 2026-12-01). `paidLaunchState()` now reads `open`, `anyPaidMarketOpen()` is true, and `openMarketSummary()` describes the open cells. The refunds and consumer-rights pages stop saying that nothing is on sale.
