<!--
SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
SPDX-License-Identifier: AGPL-3.0-only
-->

# `compat` — the version-compatibility matrix + preflight engine (seam)

Cluster Kubernetes, the platform components (ArgoCD / Talos / Cilium / hcloud CCM +
CSI), and the add-on charts are **independently versioned** with real compatibility
constraints — constraints that today are discovered **only at apply time, per config**.
The overnight real-apply proved the cost: ArgoCD chart 7.1.3 (v2.11) couldn't diff
Deployments on a K8s 1.33+ cluster (`.status.terminatingReplicas`, [#1165]) → `sync=Unknown`
and GitOps never converged. That knowledge lived only as scattered code comments.

This package makes it **data** — a declarative matrix (`matrix.json`) — and a pure engine
that evaluates a proposed config against it into a structured `Report`. It is the
interface-first **seam** of epic #1186: the loader, the types, and the engine, seeded with
the known couplings. Downstream units enrich the data and wire the two gates.

## Single source of truth, two projections

`matrix.json` is embedded here for the Go engine (`//go:embed`) and code-generated into
TypeScript (`apps/console/scripts/gen-matrix.mjs` → `apps/console/lib/compat/generated/matrix.ts`)
for the console — the same discipline the `catalog` package uses, so Go and TS never drift.
The Kubernetes-version SSOT itself stays in `packages/core/catalog/catalog.json`; this matrix
**references** those version families, it does not redefine them.

## Why "honest" is load-bearing

The matrix does **not** know everything: an add-on's upstream `kubeVersion` window may not be
recorded yet, or a component version may be one we've never pinned. The cardinal rule (borrowed
verbatim from [`verify`](../verify/README.md)): **never report a pass on something we could not
judge.** Such cases are `not_evaluable` with a plain-language `coverage` note — never a vacuous
pass. A version with **no recorded window** (both bounds empty) is `not_evaluable`; an empty
*single* bound is unbounded on that side (a real, evaluable constraint).

## The Report contract

`compat.Report` mirrors `verify.Report` 1:1 — `Status` (`pass` / `fail` / `warn` /
`not_evaluable`), `Severity`, `Finding`, `ControlResult`, `Summary`, plus `Override` and
`Report.Unwaived`. The shapes are **redeclared** here, not imported: the two engines stay
disjoint and independently versioned (`compat-matrix-0.2.0` vs `elench-controls-0.5.2`). The
Go type names match `verify` (`compat.Report`); the generated TS mirror is `CompatReport`
(no package namespace).

`Evaluate(Subject) *Report` is pure and deterministic — same config → same verdict, no I/O,
no clock — and emits granular per-coupling controls:

| Control ID | Checks |
| --- | --- |
| `COMPAT-K8S-CLOUD-<PROVIDER>` | the cluster K8s minor is offered by the cloud |
| `COMPAT-COMPONENT-<ID>` | the K8s minor is within the component version's window |
| `COMPAT-ADDON-<ID>` | the K8s minor is within the add-on's window |

`Verdict` rolls up by precedence **fail > warn > not_evaluable > pass** (an empty report is
`not_evaluable`).

## The two gates (downstream)

The matrix feeds a **two-gate** design (epic #1186), neither wired by this seam:

- **Warn at config** (non-blocking) — `buildConfigSnapshot` surfaces `warn`/`fail` in the UI so
  a mismatch is guided away before save.
- **Block at apply** (fail-closed, override-only) — a blocking `Report` surfaces as `COMPAT-001`
  (the reserved `ControlGateID`) through the same `Unwaived`/`Override` machinery `verify` uses,
  plus `terraform_data` preconditions. Only an authorized, time-boxed `Override` lets a real
  apply proceed.

## Seeded couplings

`matrix.json` seeds the known couplings from the code they previously hid in:

- **ArgoCD ↔ K8s** — `9.5.11`→`v3.3.9`→`≥1.33` (shipped); `8.6.4`→`v3.1.8`→`≥1.33`;
  `7.1.3`→`v2.11`→`≤1.32` (`argocd/versions.go`, #1165 for the floor, #2717 for the 8.6.4→9.5.11 bump).
- **ArgoCD support window** — `components[argocd].supported` declares the ArgoCD versions Alethia
  supports *operating*, on the **app-version** axis (`v3.3.9+`, no ceiling). This is a different
  axis from the row above: a chart version is what we install, an app version is what a live
  cluster reports, and a cluster somebody else installed from the upstream manifests has no chart
  version at all. #2717 was expensive because the two were reasoned about interchangeably.

  The floor tracks the evidence rather than being an opinion: releases the matrix records as
  known-broken carry `"unsupported": true`, and `TestCouplingArgoCD` (plus its
  `apps/console/scripts/check-compat.mjs` mirror) fails if the window admits one of them, or if the
  shipped pin falls outside it. So lowering the floor means recording a known-good release beneath
  it — not editing the number. The ceiling is **undeclared, which is not the same as tested-open**;
  exercising the range edges is #3126 item 3.
- **Talos ↔ K8s** — `v1.13.6`→`1.31–1.36` (`cloud/hetzner_provider.go`, `hetzner/variables.tf`).
- **Cilium ↔ K8s** — `1.19.6`→`≤1.35` (`hetzner/cilium.tf`).
- **hcloud-CSI ↔ K8s** — `2.22.0`→`1.34–1.36` (`hetzner/csi.tf`).
- **K8s ↔ cloud** — supported minors per managed cloud (mirrored from the catalog).
- **Add-on ↔ K8s** — the 19 charts, seeded with **empty windows** (no upstream data yet →
  honest `not_evaluable`); deriving real windows is #1213/#1216.
- **Static build couplings** — infracost / OpenTofu Go const ↔ Dockerfile ARG ↔ the CI workflows
  that must run the same engine, carried as data (the SSOT a CI guard asserts against); no
  per-config subject, so the engine emits no control. A coupling's `workflows` are the third
  copies the drift test used not to see — `infra-templates.yml` gated every project template with
  OpenTofu 1.10.10 while the runner applied 1.9.0 (#1931). A `workflow_exclusions` entry is the
  one way a workflow may run something else: reason, upstream reference and `retire_when`
  required, and its literal is drift-checked like any other. There is none today: hetzner's
  `tofu test` exclusion retired when the runner moved to OpenTofu 1.13 (#9056).

## The engine catalog

`engines` is the IaC engine catalog (IAC-P2b, #9061; contract: `docs/design/iac-engine-selection.md`
§1 and §7). It says which OpenTofu releases Alethia knows, which one a new environment gets
(`default`), which minors the template gate runs (`supported`) and the runner image carries
(`baked`), which releases are refused (`deny`, the only catalog-driven refusal) or warned about
(`flagged`), and the keyless cosign identity every engine binary is verified against.

- **One engine family.** Founder ruling Q1 (OpenTofu only) admits exactly one entry, `opentofu`.
  It stays an array so a second family is a data change.
- **Rules are enforced on load.** `ValidateEngines` (Go, called by `Load`) and `gen-matrix.mjs`
  (TypeScript) refuse the same malformed catalog: an inexact default, a default that is not the
  latest of a supported, baked minor or that differs from `static_couplings[tofu].value`, unsorted
  or duplicate minors, a `latest` outside its minor, a non-ISO `support_ends`, a supported minor
  that is not baked (or the reverse), an unparseable or reason-less rule, a denied default.
- **Held to its copies.** `TestEngineCatalogCouplings` asserts the default equals the `tofu`
  coupling and `tofu.DefaultIaCVersion`; the image bakes exactly `Baked()`, each with both sha256
  ARGs; `scripts/verify-opentofu-release.sh` verifies against the catalog's identity; and
  `infra-templates.yml` reads its engine list from this file rather than a literal.
- **The gate runs every supported minor.** `infra-templates.yml`'s `engines` job emits the supported
  minors' `latest`; `check` runs as a matrix over it. Today that is `["1.13.11"]`.
- **Where the data comes from.** `latest` is the newest `v<minor>.<patch>` release tag in
  `github.com/opentofu/opentofu`. `support_ends` is the date the `CHANGELOG.md` on the minor's
  `v<minor>` branch states (1.11 onwards); for 1.6–1.10, whose changelogs state none, it is the date
  upstream support ended as recorded by endoflife.date's OpenTofu page. Those five are unsupported
  here either way; the date only decides when a pin to them starts carrying the end-of-support
  warning.
- **This repository is public.** A `deny` or `flagged` reason states the effect and the way out,
  never an advisory identifier or an affected package.

## Regenerate

```sh
node apps/console/scripts/gen-matrix.mjs   # → apps/console/lib/compat/generated/matrix.ts (committed)
```

The `gen:matrix` package script + CI drift-check are #1217.

[#1165]: https://github.com/alethialabs-io/alethialabs/issues/1165
