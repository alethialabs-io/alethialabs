---
"@repo/plan-catalog": major
"@repo/platform": major
"@repo/legal": patch
---

The plan sold as Pro has the id `pro`, not `team` (#7989). The catalog entry says `pro`, and the new `CatalogPlanId` is the strict id. For one release `PlanId` still admits the deprecated `team` (`LegacyProPlanId`), and `planMeta`/`resolvePlanId` read it as `pro`; #8323 removes it. `@repo/platform`'s `console-refs` declares `billing_plan` as `community | pro | enterprise` to match the console's migrated enum. `@repo/legal`'s refunds page reads the Pro plan's name through the new id; the rendered text is unchanged.
