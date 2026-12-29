# @repo/privacy

## 0.1.5

### Patch Changes

- 8bc382e: The consent banner's and sheet's headings use the `font-grotesk` display role instead of naming `--font-space-grotesk`, so they follow the app's display face: Space Grotesk on the site and in the docs, as before, and IBM Plex Sans in the console.

## 0.1.4

### Patch Changes

- f012672: Smaller first-load JavaScript for pages that use these packages, with no change in behaviour. The consent schemas are built with `zod/mini`. `SUPPORT_STATUS_LABELS` is now also exported from `@repo/support/status`, which loads without drizzle; `@repo/support/validations` still re-exports it. `CountrySelect` loads its flag images the first time it mounts, and each flag's box keeps its size until they arrive.

## 0.1.3

### Patch Changes

- 966267a: Dependency update from Dependabot (#9194).

## 0.1.2

### Patch Changes

- a079021: Dev dependency bump: `@types/react` 19.3.3 (with the root `pnpm.overrides` moved to match). Types only; no runtime or API change.

## 0.1.1

### Patch Changes

- 08f55f5: Describe each package on npm instead of the placeholder "Alethia <name>".

## 0.1.0

### Minor Changes

- eaeb9a3: First public release on npm as `@alethialabs/*`.
