# Licensing

Alethia is a public open-core project. Licence identifiers below use SPDX
identifiers. This file maps repository paths to their governing terms; it does
not replace the licence texts.

## Repository licence map

| Path | Licence | Notes |
|---|---|---|
| Default, including `apps/`, `infra/`, `deploy/`, `scripts/`, and most `packages/` | `AGPL-3.0-only` | Community core |
| `ee/` | `LicenseRef-Alethia-Commercial` | Source-visible enterprise code; production use requires an executed commercial agreement |
| `packages/enterprise-api/` | `Apache-2.0` | Edition-neutral registration protocol; contains no Enterprise implementation |
| `packages/billing-api/` | `Apache-2.0` | Invoice document port between Community and an optional hosted package; contains no issuing logic |
| `packages/typescript-config/` | `MIT` | Permissive shared configuration |
| Identified vendored files | Their original licence | The file-level notice and `THIRD_PARTY_NOTICES.md` control |

When a file carries its own SPDX identifier, that file-level identifier controls.
The default AGPL licence applies only when no more specific repository exception
or third-party notice applies.

The root [`LICENSE`](LICENSE) file holds the verbatim `AGPL-3.0-only` text, so
that tools such as GitHub can identify it. It is the default licence above and
does not widen it: content under `ee/` is governed by [`ee/LICENSE`](ee/LICENSE),
third-party components incorporated into this repository stay under the licence
their owner provided (for example, the AWS Load Balancer Controller IAM policy
under `infra/templates/project/aws/modules/eks/policies/` is under Apache-2.0),
and the other exceptions in the map keep their own licences. Until 2026-12-30 the
same scope statement stood at the top of `LICENSE`; it moved here unchanged in
meaning.

What may live in this repository at all — the product, its contributor tooling and `ee/`, but
not the company's own finance, marketing, infrastructure or operations — is stated in
`docs/public-surface.md` and enforced by `pnpm check:public-surface`.

### Repositories outside this monorepo

The map above covers paths in this repository only. Other public repositories in
the `alethialabs-io` organisation are governed by their own `LICENSE` and
`NOTICE` files, not by this file.

| Repository | Licence | Notes |
|---|---|---|
| `alethia-starter-apps`, `alethia-starter-chart`, `alethia-starter-ai`, `alethia-examples` | `Apache-2.0` | Template repositories. They are deliberately not AGPL: an application built from a template does not have to be published |
| `agent-plugin` | `Apache-2.0` | Agent configuration and skills that users install into their own coding agents and adapt there, so the same reasoning as the templates applies |

## Copyright and chain-of-title status

ALETHIA LABS is registered in Bulgaria as a single-member variable capital company
under EIK 208913663. Founder-created pre-incorporation works remain owned by the
founder until a written assignment
to the registered company is completed. External contributors retain copyright
in their contributions and grant rights under the applicable project licence and,
after activation, the Contributor Licence Agreement.

The CLA is a licence, not a copyright assignment. It is intended to give the
registered company sufficient rights to offer accepted contributions under both
open-source and commercial terms. It must not be described as consolidating
ownership.

See [`COPYRIGHT.md`](COPYRIGHT.md) for the current chain-of-title status.

## AGPL community core

The community core is licensed under GNU Affero General Public License version 3
only. A licensee that modifies the covered program and lets users interact with
that modified version remotely through a computer network must provide those
users a qualifying opportunity to receive the Corresponding Source under AGPL
section 13. Distribution of copies can create additional source and notice
obligations under the licence.

The copyright holder may offer its own code under additional licences. That does
not permit Alethia to override the licence of third-party AGPL code or code for
which it lacks sufficient relicensing rights.

Program output, customer configuration, Terraform, manifests, and other generated
material are not automatically AGPL-covered merely because Alethia processed
them. Separate analysis is required if generated output contains substantial
copyrightable portions of covered source.

## Enterprise code

Files in `ee/` are not offered under the AGPL. Public visibility of their source
does not itself grant production, distribution, or sublicensing rights.
Repository access is governed by [`ee/LICENSE`](ee/LICENSE); production use
requires a separate executed subscription or order agreement.

The architectural boundary is maintained through one optional registration
interface and a community build that operates with `ee/` absent. Architecture
alone does not settle whether components are separate works under copyright law.
Alethia does not rely on repository layout as a legal conclusion.

## Source transparency

Each hosted release records its source commit and links to the community source
from `/legal/source`. Release automation can create an archive with:

```sh
scripts/create-community-source.sh <commit>
```

The archive excludes `ee/` and CLA signature records. This transparency promise
does not expand the commercial licence or make enterprise files AGPL-covered.

## Contributions

Third-party contributions remain paused until a versioned ICLA or CCLA is active,
its exact document hash is recorded, and the required CLA status check passes.
Company registration does not by itself activate those agreements. See
[`CONTRIBUTING.md`](CONTRIBUTING.md) and [`cla/README.md`](cla/README.md).

## Third-party software

Third-party software remains under its own terms. Required attribution and
licence information belong in [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md)
and release SBOMs. A dependency's presence in a package lockfile does not mean it
is shipped in every Alethia artifact.
