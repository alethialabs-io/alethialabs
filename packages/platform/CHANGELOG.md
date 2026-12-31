# @repo/platform

## 1.0.4

### Patch Changes

- c64207e: `PlatformAuditInput` can name the entitlements-ledger feature, incident kind and grant an operator act was on (`featureKey`, `incident`, `grantId`), for the console's staff incident switch-off and grant revocation.

## 1.0.3

### Patch Changes

- 79cc80d: Dependency update from Dependabot (#9344).

## 1.0.2

### Patch Changes

- 966267a: Dependency update from Dependabot (#9194).

## 1.0.1

### Patch Changes

- 2dc5fc7: Dependency update from Dependabot (#8928).

## 1.0.0

### Major Changes

- 7fa8783: The plan sold as Pro has the id `pro`, not `team` (#7989). The catalog entry says `pro`, and the new `CatalogPlanId` is the strict id. For one release `PlanId` still admits the deprecated `team` (`LegacyProPlanId`), and `planMeta`/`resolvePlanId` read it as `pro`; #8323 removes it. `@repo/platform`'s `console-refs` declares `billing_plan` as `community | pro | enterprise` to match the console's migrated enum. `@repo/legal`'s refunds page reads the Pro plan's name through the new id; the rendered text is unchanged.

## 0.6.2

### Patch Changes

- 29ce36f: Dependency patch bumps: `@aws-sdk/client-sesv2` 3.1179.0 and `nodemailer` 10.6.1 in `@repo/email`, `jose` 6.2.18 in `@repo/platform`, and `tailwind-merge` 3.7.1 in `@repo/ui`. No API change.

## 0.6.1

### Patch Changes

- 85f786b: Enterprise welcome and contact-sales confirmation email templates; Enterprise fields on the platform audit input (#8227).

## 0.6.0

### Minor Changes

- ead8cc6: Adds `@repo/platform/contract` with `enterpriseContractRow()`. It builds an enterprise contract record, and both the admin app's Enterprise flows and the console's contract activation use it, so the two write the same shape (#8081).

## 0.5.0

### Minor Changes

- 6c27ec7: Adds `@repo/platform/audit`, the attempt-then-result `platform_audit` discipline the staff app used, so the console's test-organization routes write the same rows. The audit input type gains the test-organization fields (`isTestOrg`, `aiTier`, `usagePreset`) (#7985).

## 0.4.0

### Minor Changes

- 6a4ad00: Adds `@repo/platform/access-jwt`, the Cloudflare Access token verifier the admin app used, so the console can verify the same token. It also exports `STAFF_ACCESS_TOKEN_HEADER`, the header admin uses to forward the staff member's token on privacy calls (#7951).

## 0.3.0

### Minor Changes

- a185e2c: Add `./paddle` (the Paddle customer-id pattern and hint shared by the staff app and the console), the `paddle_customer_id` column on the console-refs organization billing reference, and the customer-link fields on the platform audit metadata.

## 0.2.0

### Minor Changes

- 6e53e39: Add `./console-refs`: read-only Drizzle references to the console-owned tables the staff app reads (organization, user, member, organization billing, AI usage ledger) and the `billing_plan` / `billing_status` enums. A console test holds them to the console's real schema.

## 0.1.1

### Patch Changes

- 08f55f5: Describe each package on npm instead of the placeholder "Alethia <name>".

## 0.1.0

### Minor Changes

- eaeb9a3: First public release on npm as `@alethialabs/*`.
