---
"@repo/email": minor
"@repo/assets": minor
---

Email headers and footers show the website's lockup, `[ Alethia · LABS ]`, instead of the older `[·] Alethia Labs` drawing. Email clients strip inline SVG (Gmail showed no mark at all) and load no web fonts, so the lockup is a PNG that `@repo/brand` renders from `AlethiaLockup` itself (`static/brand/email/alethia-lockup.png` in `@repo/assets`, on the card's white so a client that darkens the page keeps it legible). The new `EmailLockup` component (`@repo/email/components/lockup`) loads it from the console origin (`BETTER_AUTH_URL`, else `NEXT_PUBLIC_APP_URL`, else console.alethialabs.io) with the alt text "Alethia Labs". The `Mark` component is removed.
