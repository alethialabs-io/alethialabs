---
"@repo/privacy": patch
"@repo/support": patch
"@repo/ui": patch
---

Smaller first-load JavaScript for pages that use these packages, with no change in behaviour. The consent schemas are built with `zod/mini`. `SUPPORT_STATUS_LABELS` is now also exported from `@repo/support/status`, which loads without drizzle; `@repo/support/validations` still re-exports it. `CountrySelect` loads its flag images the first time it mounts, and each flag's box keeps its size until they arrive.
