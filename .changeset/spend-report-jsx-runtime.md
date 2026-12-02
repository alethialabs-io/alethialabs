---
"@repo/spend-report": patch
---

The weekly spend report sends again: `pnpm start` runs tsx under `tsconfig.run.json`, whose `include` covers `@repo/email`, so its layout compiles with the automatic JSX runtime instead of failing with "React is not defined" (#8468).
