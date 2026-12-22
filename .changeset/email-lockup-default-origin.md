---
"@repo/email": patch
---

`EmailLockup` and `emailAssetOrigin()` fall back to `https://alethialabs.io`, which serves `/brand/email/alethia-lockup.png`. The previous default, `https://console.alethialabs.io`, does not resolve, so an email sent without `BETTER_AUTH_URL` or `NEXT_PUBLIC_APP_URL` set showed a broken header image.
