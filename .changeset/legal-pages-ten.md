---
"@repo/legal": minor
---

Ships eight more public legal pages as `./pages/<id>`: privacy-requests, acceptable-use, dpa, subprocessors, source-offer, data-act, ai-transparency and refunds. Like the sealed five, each exports `default` and `metadata` and renders into the site's `@/components/legal/legal-shell` slot. The package now depends on `@repo/plan-catalog`, which the refund policy reads its plan names from.
