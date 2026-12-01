# @repo/plan-catalog

## 1.0.0

### Major Changes

- 7fa8783: The plan sold as Pro has the id `pro`, not `team` (#7989). The catalog entry says `pro`, and the new `CatalogPlanId` is the strict id. For one release `PlanId` still admits the deprecated `team` (`LegacyProPlanId`), and `planMeta`/`resolvePlanId` read it as `pro`; #8323 removes it. `@repo/platform`'s `console-refs` declares `billing_plan` as `community | pro | enterprise` to match the console's migrated enum. `@repo/legal`'s refunds page reads the Pro plan's name through the new id; the rendered text is unchanged.

## 0.1.1

### Patch Changes

- ee66a06: Each package ships a README.
- Updated dependencies [ee66a06]
  - @repo/cloud-catalog@0.1.1

## 0.1.0

### Minor Changes

- 4797c47: First npm release, as `@alethialabs/assets`, `@alethialabs/cloud-catalog` and `@alethialabs/plan-catalog`, so the marketing site can build outside this repository (#7969). `assets` ships its `static/` directory verbatim.

### Patch Changes

- Updated dependencies [4797c47]
  - @repo/cloud-catalog@0.1.0
