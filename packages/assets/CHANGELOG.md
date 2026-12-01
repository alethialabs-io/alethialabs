# @repo/assets

## 0.2.0

### Minor Changes

- 2da1d65: Removes `static/mkt-assets/` (the marketing site's own photograph and film poster). The marketing site moved to the private alethialabs-io/web repo, which carries them in its own `public/`; nothing in this repository reads them (#7969).

## 0.1.1

### Patch Changes

- ee66a06: Each package ships a README.

## 0.1.0

### Minor Changes

- 4797c47: First npm release, as `@alethialabs/assets`, `@alethialabs/cloud-catalog` and `@alethialabs/plan-catalog`, so the marketing site can build outside this repository (#7969). `assets` ships its `static/` directory verbatim.
