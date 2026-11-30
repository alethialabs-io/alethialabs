---
"@repo/legal": minor
---

Ships the public security page's text as `./pages/security-text`: `SECURITY_PAGE` carries its metadata, opening statement, the cloud-by-cloud credential ledger, the three cards, the related links, the displayed date and the closing note, word for word as the page renders them. Unlike the other pages it carries no layout — the site's security page renders through `@repo/brand`, which depends on this package — so the site keeps its layout and renders this text into it.
