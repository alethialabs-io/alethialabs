---
"@repo/email": patch
---

`@repo/email/components/lockup` imports only `@react-email/components`, so a sender outside Next can render `EmailLockup`. Its `origin` defaults to `https://console.alethialabs.io`; the console's header and footer pass `emailAssetOrigin()` from `@repo/email/components/asset-origin`, which reads `BETTER_AUTH_URL`, then `NEXT_PUBLIC_APP_URL`.
