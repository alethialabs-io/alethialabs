---
"@repo/plan-catalog": minor
---

Catalog versions and a feature registry. `PLAN_CATALOG_VERSIONS` and `AI_CATALOG_VERSIONS` hold the terms of every published version of each line (price, overage rate, limits, and the AI tiers' switches), append-only, with `planCatalogVersion`, `aiCatalogVersion`, `currentPlanCatalogVersion` and `currentAiCatalogVersion` to read them. `FEATURES` registers every plan and AI-tier switch and limit with its class (`security`, `paid`, `operational`), and `PLAN_SWITCH_KEYS`, `PLAN_LIMIT_KEYS`, `AI_SWITCH_KEYS` and `AI_LIMIT_KEYS` list them. `PLAN_CATALOG`, `AI_PLAN_CATALOG` and `RUNNER_MINUTE_OVERAGE_PER_1000` now read their amounts from the current version; every value is unchanged.
