# @repo/cloud-catalog

## 0.2.1

### Patch Changes

- 854a223: OVHcloud is listed as a hidden cloud: its catalog entry, provider label and mark.

## 0.2.0

### Minor Changes

- 42afadd: Alibaba Cloud is offered again: `AVAILABLE_CLOUDS` and `PROVISIONABLE_CLOUDS` now include `alibaba`, `HIDDEN_CLOUDS` is `digitalocean` and `civo`, and `cloudListLabel()` reads "AWS, GCP, Azure, Alibaba and Hetzner".

## 0.1.1

### Patch Changes

- ee66a06: Each package ships a README.

## 0.1.0

### Minor Changes

- 4797c47: First npm release, as `@alethialabs/assets`, `@alethialabs/cloud-catalog` and `@alethialabs/plan-catalog`, so the marketing site can build outside this repository (#7969). `assets` ships its `static/` directory verbatim.
