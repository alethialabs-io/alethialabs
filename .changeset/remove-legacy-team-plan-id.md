---
"@repo/plan-catalog": major
---

The deprecated plan id `team` is gone (#8323). `PlanId` is `CatalogPlanId` (`community | pro | enterprise`) again, `PlanCatalogEntry.id` is typed `CatalogPlanId`, and `LegacyProPlanId` and `resolvePlanId` are removed. `planMeta("team")` no longer reads as Pro. Callers that still name `team` must use `pro`.
