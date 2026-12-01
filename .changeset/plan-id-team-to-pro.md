---
"@repo/plan-catalog": major
"@repo/platform": major
"@repo/legal": patch
---

The plan sold as Pro has the id `pro`, not `team` (#7989). `PlanId` and the catalog entry say `pro`, and `@repo/platform`'s `console-refs` declares `billing_plan` as `community | pro | enterprise` to match the console's migrated enum. `@repo/legal`'s refunds page reads the Pro plan's name through the new id; the rendered text is unchanged.
