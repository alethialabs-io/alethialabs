# @repo/legal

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
