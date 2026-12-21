---
"@repo/assets": minor
"@repo/ui": minor
"@repo/brand": minor
---

Vendor marks are their owners' current ones (2026-12-21). AWS is the logo introduced at re:Invent 2026 (`static/aws/aws-logo.svg` for light surfaces, `aws-logo-dark.svg` for dark), replacing the `static/aws/favicon_*.png` tiles. DigitalOcean is its black/white mark (`static/digitalocean/digitalocean-mark{,-dark}.svg`, replacing `favicon_*.png`); Google Cloud's favicons are the gradient cloud (no 256 px file any more); Docker (`icons/dockerhub/docker-mark-{ether,zero}.svg`), Bitbucket (`icons/bitbucket/bitbucket-tile-{light,dark}.svg`) and Vault (`icons/vault/Vault-LogoMark_on{Light,Dark}.svg`) replace their PNGs; `icons/google/g-logo.png`, `icons/googlechat/chat_2026_192px.svg` and GitHub's Invertocat SVGs are new. Each file's source is in `brand-marks.json`, which is not published. `ProviderIcon` renders AWS, DigitalOcean and Bitbucket as a light/dark pair (`VECTOR_MARKS`), Google's colour "G" as Google's gradient file (`GOOGLE_G_FILE`), and GitHub from GitHub's own path (`GITHUB_MARK`), which `@repo/brand`'s footer now shares. `@repo/brand` drops `IntegrationLogo` and `IntegrationId` from `site-primitives`: nothing rendered them, and they requested files `@repo/assets` stopped shipping on 2026-09-30.
