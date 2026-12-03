---
"@repo/spend-report": patch
---

The weekly spend report sends again: the package tsconfig's `include` now covers `@repo/email`, so its layout compiles with the automatic JSX runtime instead of failing with "React is not defined" (#8468).
