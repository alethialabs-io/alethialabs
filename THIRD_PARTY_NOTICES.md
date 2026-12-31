# Third-party notices

This file is the human-readable attribution index. It must be regenerated and
reviewed from clean production artifacts before each public release.

## Directly identified materials

| Component | Use | Licence | Required action |
|---|---|---|---|
| Space Grotesk | Brand/display font, vendored (`latin` subset) in `packages/brand/src/fonts/` | SIL Open Font License 1.1 | Retain OFL text and copyright notice: `packages/brand/src/fonts/OFL-SpaceGrotesk.txt` |
| Geist / Geist Mono | Interface fonts, vendored (`latin` subsets) in `packages/brand/src/fonts/` | SIL Open Font License 1.1 | Retain OFL text and copyright notice: `packages/brand/src/fonts/OFL-Geist.txt`, `OFL-GeistMono.txt` |
| Noto Sans | Text font where bundled; Regular and Bold TTF vendored unmodified in `apps/console/lib/billing/factura/fonts/` and embedded (subset) in the фактура PDF | SIL Open Font License 1.1 | Retain OFL text and copyright notice: `apps/console/lib/billing/factura/fonts/OFL.txt` |
| Lucide | Interface icons | ISC | Retain copyright and licence notice |
| Base UI / Radix / shadcn-derived components | UI primitives | Upstream permissive terms | Retain applicable notices and modification records |
| Sharp / libvips runtime | Image processing | Mixed; libvips includes LGPL terms | Preserve notices and verify the distributed linking/source obligations |
| AWS Load Balancer Controller IAM policy, from `kubernetes-sigs/aws-load-balancer-controller` v2.7.1 (`docs/install/iam_policy.json`) | Infrastructure template; copied unmodified to `infra/templates/project/aws/modules/eks/policies/aws-load-balancer-controller-v2.7.1.json` | Apache-2.0 | Retain the Apache licence text (`LICENSES/Apache-2.0.txt`) and the file-level notice (`aws-load-balancer-controller-v2.7.1.json.license`); the upstream repository has no NOTICE file at that tag |
| `cloudposse/terraform-aws-rds-cluster` v2.6.0 (commit `03c1ad7f1a8d5c9fa3268913dfcc3fb2a5210391`), the module's `.tf` files | Infrastructure template; copied to `infra/templates/project/aws/modules/rds/rds-cluster/` with the changes listed in that directory's `README.md` (an added `final_snapshot_identifier` input, three refresh-safe index rewrites, and `versions.tf` renamed `terraform.tf`) | Apache-2.0 | Retain the Apache licence text (`LICENSES/Apache-2.0.txt`), each file's SPDX header naming Cloud Posse, LLC as copyright holder, and the change record in `README.md`; the upstream repository has no NOTICE file at that tag |

## Generated release inventory

The complete Node, Go, container, binary, and vendored inventory is generated as
a release artifact. If this section has no attached release inventory, this file
must not be represented as a complete dependency notice.

No entry changes an upstream licence or implies endorsement by an upstream
project.
