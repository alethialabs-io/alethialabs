# @repo/legal

## 0.14.2

### Patch Changes

- Updated dependencies [1c57163]
  - @repo/format@0.7.0

## 0.14.1

### Patch Changes

- Updated dependencies [f7e559e]
  - @repo/plan-catalog@3.1.0

## 0.14.0

### Minor Changes

- f0f6096: The Terms of Service move to version 2026-12-30, in English and Bulgarian. Section 5 gains "Changes to your plan's price or what it includes": a removed or reduced included benefit is treated like a price rise (a valid reason, at least 30 days' emailed notice to the organization's owners, billing admins and billing email, the change applies from the first renewal after that, and the subscriber may cancel before it); a consumer may also end the contract free of charge within 30 days of a change that reduces an included benefit in more than a minor way, with a refund of the prepaid unused part; a lower price or an added benefit applies by the next renewal without notice; and a paid feature is switched off for one organization only for abuse, a security incident, a failed payment or a legal requirement, with a recorded reason and an email to the owners. Sections 8 and 15 point to it. `LegalDocumentVersion` gains an optional `whatChanged` line (English and Bulgarian) that the console's re-acceptance gate shows.

### Patch Changes

- Updated dependencies [d035451]
- Updated dependencies [08322cf]
- Updated dependencies [8bc382e]
  - @repo/plan-catalog@3.0.0
  - @repo/privacy@0.1.5

## 0.13.6

### Patch Changes

- Updated dependencies [a9f72f2]
  - @repo/format@0.6.0

## 0.13.5

### Patch Changes

- Updated dependencies [64a52f0]
  - @repo/format@0.5.1

## 0.13.4

### Patch Changes

- Updated dependencies [5954864]
  - @repo/format@0.5.0

## 0.13.3

### Patch Changes

- @repo/plan-catalog@2.1.3

## 0.13.2

### Patch Changes

- c2bc474: Dependency update from Dependabot (#9599).

## 0.13.1

### Patch Changes

- Updated dependencies [f012672]
  - @repo/privacy@0.1.4

## 0.13.0

### Minor Changes

- 331d47a: The Consumer rights page moves to version 2026-12-15, in English and Bulgarian: "If something goes wrong" says that the General Conciliation Commission in Sofia also hears consumers who live in another EU country, that we say in writing whether we agree to use it when a complaint is not resolved, names the European Consumer Centres (ECC Bulgaria and the European Commission's ECC-Net list) as free help that is not a dispute resolution body, and gives the ODR platform's dates (complaints stopped 20 March 2025, closed 20 July 2025). The Terms keep version 2026-12-07 (re-sealed under the same version, no re-acceptance): section 13 names the General Conciliation Commission, Sofia, and its website directly, in both languages.

## 0.12.4

### Patch Changes

- 79cc80d: Dependency update from Dependabot (#9344).

## 0.12.3

### Patch Changes

- 0c1ee3c: Dependency update from Dependabot (#9312).

## 0.12.2

### Patch Changes

- @repo/plan-catalog@2.1.2

## 0.12.1

### Patch Changes

- Updated dependencies [966267a]
  - @repo/privacy@0.1.3

## 0.12.0

### Minor Changes

- 9a33a51: Adds `@repo/legal/pages/security-text.bg`: `SECURITY_PAGE_BG`, the public security page's text in Bulgarian, with the same shape (`SecurityPageText`) as `SECURITY_PAGE`. The English `security-text.ts` is unchanged.

### Patch Changes

- Updated dependencies [00dabd9]
  - @repo/format@0.4.0

## 0.11.2

### Patch Changes

- 2fe8418: Documentation only: `LEGAL_ENTITY.vatRegistered` is no longer the console's commerce switch (the console derives it from the registration date and a live direct card sale), and `eShopRegistrationNumber` must equal the deploy's `NRA_ESHOP_NUMBER` before a live sale can run. No exported value changes.

## 0.11.1

### Patch Changes

- Updated dependencies [3a445b5]
  - @repo/format@0.3.0

## 0.11.0

### Minor Changes

- 2222e69: Bulgarian translations of the Privacy Policy, the Cookie Notice and the Acceptable Use Policy (`pages/privacy.bg`, `pages/cookies.bg`, `pages/acceptable-use.bg`, indexed by English title in `pages/bulgarian-translations`), each rendered as the page's `#bg` section beside the unchanged sealed English; the Privacy Policy and Cookie Notice records now list `bg-BG`. The Bulgarian site chrome keeps the English tagline and names the console link „Конзола“.

### Patch Changes

- Updated dependencies [2222e69]
  - @repo/plan-catalog@2.1.1

## 0.10.0

### Minor Changes

- caf4546: Bulgarian interface text for the purchase path: `localizePlan` / `localizeAiPlan` and a `locale` argument on the price-label and availability copy (plan-catalog), `openMarketSummary(cells, "bg")` (legal), and a `locale` and `languageSwitch` on `SiteShell` with the chrome's words in `site-text` (brand). English output is unchanged.

### Patch Changes

- Updated dependencies [caf4546]
  - @repo/plan-catalog@2.1.0

## 0.9.4

### Patch Changes

- 878ff1e: The imprint gives the NRA e-shop registration number RF0008781 (Наредба Н-18), issued on 2026-12-09.

## 0.9.3

### Patch Changes

- b777650: The subprocessor register (dated 2026-12-07) names Google Workspace as the company mailbox that receives mail sent to the published addresses, and adds two purposes to Amazon Web Services: receiving support mail for the support queue, and the encrypted off-box backup copies. Cloudflare's purpose no longer lists inbound email routing, which was turned off on 2026-11-22.

## 0.9.2

### Patch Changes

- 2dc5fc7: Dependency update from Dependabot (#8928).

## 0.9.1

### Patch Changes

- Updated dependencies [604e4ab]
  - @repo/plan-catalog@2.0.0

## 0.9.0

### Minor Changes

- 3eb76fd: The Terms of Service move to version 2026-12-07 for the public beta, in English and Bulgarian. Section 8 states that Alethia is in public beta until general availability, that features may change or be removed and preview features may be withdrawn, that a bug can cause an unexpected change or cost in a customer's cloud account, that paid plans keep their full price, refund and withdrawal terms during the beta (with a refund of the unused period if a change takes away something material that was paid for), that feedback may be used freely, and that no plan bought through the Service carries a service level or service credits. Section 5 states paid plans given without payment (Early Access grants, gifts and guest passes) and what happens when one ends. Section 2 names the federated clouds and says a non-federated cloud's token is stored encrypted. Section 10 says a beta label reduces neither the care owed nor consumer rights, and section 15 names the re-acceptance prompt. The Privacy Policy moves to version 2026-12-07: it names the federated clouds, says non-federated cloud tokens and connector API keys are stored encrypted, and lists AI assistant conversations.
- 0165062: Ships the site's security.txt (RFC 9116) verbatim as `static/.well-known/security.txt`, exported as `@alethialabs/legal/security.txt`: Contact security@alethialabs.io, Expires 2027-06-01, Preferred-Languages en and bg, Policy https://alethialabs.io/security, Canonical https://alethialabs.io/.well-known/security.txt. A site serves the file unchanged at /.well-known/security.txt. A test fails 30 days before it expires.

## 0.8.0

### Minor Changes

- 238961f: The Privacy Policy moves to version 2026-12-04 and covers release emails. Account holders get one email per official Alethia release by default, on legitimate interests, and can object at any time in account settings or from any release email. People who subscribe on the Releases page do so by consent, confirmed by email. Amazon SES in eu-central-1 delivers release emails as well as transactional email and keeps the release-email list. An address stays on the list until the person unsubscribes or deletes the account, and an unsubscribe is kept on record so the address is never added again. The processing register adds both release-email purposes to the existing Amazon SES party, one per legal basis; no new processor.

## 0.7.3

### Patch Changes

- Updated dependencies [507edab]
  - @repo/format@0.2.0

## 0.7.2

### Patch Changes

- Updated dependencies [563f543]
  - @repo/plan-catalog@1.0.2

## 0.7.1

### Patch Changes

- a079021: Dev dependency bump: `@types/react` 19.3.3 (with the root `pnpm.overrides` moved to match). Types only; no runtime or API change.
- Updated dependencies [a079021]
  - @repo/privacy@0.1.2

## 0.7.0

### Minor Changes

- 74ed2a2: Paddle is stopped: ALETHIA LABS sells self-serve plans directly by card through Stripe from 1 January 2027. The Terms, Privacy Policy, Consumer rights page and imprint move to version 2026-12-03 (effective the same day; the Terms change means every user re-accepts). Card checkout itself stays closed until the NRA e-shop number is issued. The Refund Policy and the subprocessors page drop Paddle. Prices are stated as excluding VAT, with VAT added at checkout. The imprint shows the NRA e-shop registration number from `LEGAL_ENTITY.eShopRegistrationNumber`, which says it is pending until the number is issued. The Paddle party leaves the processing register. The pricing billing lines say "by card" and "Prices exclude VAT; any VAT due is added at checkout." instead of naming a reseller.

  The founder's acceptance of the explainer's legal items (2026-12-01): the Terms and the Refund Policy gain a Bulgarian version (`#bg`) beside the English, like the Consumer rights page, and the Terms are registered in `en` and `bg-BG`; the Consumer rights page carries the model withdrawal form in both languages; the imprint renders no e-shop line until `LEGAL_ENTITY.eShopRegistrationNumber` is set; the pages say credit notes are emailed. `@repo/legal/commerce` adds `consumerGrossPrice` and `consumerPriceLabel` ("€18.00 incl. 20% VAT for EU consumers"), which the console's plan cards show beside each list price, and `@repo/legal` now depends on `@repo/format`. The pricing billing lines add "EU consumers see the price including VAT next to each price."

### Patch Changes

- Updated dependencies [74ed2a2]
  - @repo/plan-catalog@1.0.1

## 0.6.0

### Minor Changes

- 68144ff: Adds the consumer's immediate-start request and its acknowledgement as text a checkout can render (`IMMEDIATE_START_REQUEST`, `immediateStartRequest(locale, "periodic" | "oneTime")`), in English and Bulgarian. A consumer asks for the service to start inside the 14-day withdrawal period and confirms that withdrawing then costs the part already used (CRD art. 14(3)). The wording follows the Consumer rights page.

## 0.5.2

### Patch Changes

- 62f0a0c: Correct the `launch.ts` header: it describes the `PAID_MARKETS` half of the purchase gate, which also opens cells through `MOR_MARKETS` (Paddle) and the direct-sale cells (Stripe). Comment only; no behaviour change.

## 0.5.1

### Patch Changes

- 7fa8783: The plan sold as Pro has the id `pro`, not `team` (#7989). The catalog entry says `pro`, and the new `CatalogPlanId` is the strict id. For one release `PlanId` still admits the deprecated `team` (`LegacyProPlanId`), and `planMeta`/`resolvePlanId` read it as `pro`; #8323 removes it. `@repo/platform`'s `console-refs` declares `billing_plan` as `community | pro | enterprise` to match the console's migrated enum. `@repo/legal`'s refunds page reads the Pro plan's name through the new id; the rendered text is unchanged.
- Updated dependencies [7fa8783]
  - @repo/plan-catalog@1.0.0

## 0.5.0

### Minor Changes

- 3a0dea2: Adds the direct-sale market cells for sales where Alethia Labs is the seller (Stripe as its card processor), next to `MOR_MARKETS`: `directSaleCell`, `directSaleMarketOpen`, `marketOpenFor(provider, …)`, `SELLER_FOR_PROVIDER` and `BG_STANDARD_VAT_RATE_PERCENT`. EU consumers are served at Bulgarian VAT 20%, Bulgarian organizations at 20%, other EU organizations only with a VAT number under the reverse charge, organizations outside the EU outside the scope of Bulgarian VAT, and consumers outside the EU are refused. Nothing reads them to open a sale yet.

### Patch Changes

- e92255c: The imprint and the Terms give the company's VAT number, BG208913663 (registered under ЗДДС чл. 100, ал. 1 from 1 December 2026), instead of "not registered for VAT". The Terms keep version 2026-11-24 (re-sealed: no change to what a reader agrees to); the imprint is version 2026-12-01.

## 0.4.0

### Minor Changes

- 8487ae5: Ships the public security page's text as `./pages/security-text`: `SECURITY_PAGE` carries its metadata, opening statement, the cloud-by-cloud credential ledger, the three cards, the related links, the displayed date and the closing note, word for word as the page renders them. Unlike the other pages it carries no layout — the site's security page renders through `@repo/brand`, which depends on this package — so the site keeps its layout and renders this text into it.

## 0.3.0

### Minor Changes

- fa9692b: Ships eight more public legal pages as `./pages/<id>`: privacy-requests, acceptable-use, dpa, subprocessors, source-offer, data-act, ai-transparency and refunds. Like the sealed five, each exports `default` and `metadata` and renders into the site's `@/components/legal/legal-shell` slot. The package now depends on `@repo/plan-catalog`, which the refund policy reads its plan names from.

## 0.2.0

### Minor Changes

- d0d492d: The five sealed legal pages (Terms, Privacy, Cookies, Imprint, Consumer rights) ship in the package as `@alethialabs/legal/pages/<id>`, byte-identical to the sources their `contentHash` seals, so a site renders the sealed text instead of a copy. A rendering app supplies the frame by resolving `@/components/legal/legal-shell` to its own `LegalShell`. Adds peer dependencies on `next` and `react` and a dependency on `@alethialabs/privacy` (#7969).

## 0.1.2

### Patch Changes

- 0c2b83c: Stop shipping the package's compiled tests: 0.1.1 included `dist/*.test.js` and their type definitions.

## 0.1.1

### Patch Changes

- 08f55f5: Describe each package on npm instead of the placeholder "Alethia <name>".

## 0.1.0

### Minor Changes

- eaeb9a3: First public release on npm as `@alethialabs/*`.
