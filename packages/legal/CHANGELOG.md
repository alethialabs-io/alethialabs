# @repo/legal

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
