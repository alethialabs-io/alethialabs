# @repo/assets

## 0.3.1

### Patch Changes

- 02697c6: Add the Helm mark (CNCF artwork, Linux Foundation trademark guidelines) for the Helm repository connector.
- 854a223: OVHcloud is listed as a hidden cloud: its catalog entry, provider label and mark.

## 0.3.0

### Minor Changes

- 6c03415: Vendor marks are their owners' current ones (2026-12-21). AWS is the logo introduced at re:Invent 2026 (`static/aws/aws-logo.svg` for light surfaces, `aws-logo-dark.svg` for dark), replacing the `static/aws/favicon_*.png` tiles. DigitalOcean is its black/white mark (`static/digitalocean/digitalocean-mark{,-dark}.svg`, replacing `favicon_*.png`); Google Cloud's favicons are the gradient cloud (no 256 px file any more); Docker (`icons/dockerhub/docker-mark-{ether,zero}.svg`), Bitbucket (`icons/bitbucket/bitbucket-tile-{light,dark}.svg`) and Vault (`icons/vault/Vault-LogoMark_on{Light,Dark}.svg`) replace their PNGs; `icons/google/g-logo.png`, `icons/googlechat/chat_2026_192px.svg` and GitHub's Invertocat SVGs are new. Each file's source is in `brand-marks.json`, which is not published. `ProviderIcon` renders AWS, DigitalOcean and Bitbucket as a light/dark pair (`VECTOR_MARKS`), Google's colour "G" as Google's gradient file (`GOOGLE_G_FILE`), and GitHub from GitHub's own path (`GITHUB_MARK`), which `@repo/brand`'s footer now shares. `@repo/brand` drops `IntegrationLogo` and `IntegrationId` from `site-primitives`: nothing rendered them, and they requested files `@repo/assets` stopped shipping on 2026-09-30.
- 6c03415: Email headers and footers show the website's lockup, `[ Alethia · LABS ]`, instead of the older `[·] Alethia Labs` drawing. Email clients strip inline SVG (Gmail showed no mark at all) and load no web fonts, so the lockup is a PNG that `@repo/brand` renders from `AlethiaLockup` itself (`static/brand/email/alethia-lockup.png` in `@repo/assets`, on the card's white so a client that darkens the page keeps it legible). The new `EmailLockup` component (`@repo/email/components/lockup`) loads it from the console origin (`BETTER_AUTH_URL`, else `NEXT_PUBLIC_APP_URL`, else console.alethialabs.io) with the alt text "Alethia Labs". The `Mark` component is removed.

## 0.2.0

### Minor Changes

- 2da1d65: Removes `static/mkt-assets/` (the marketing site's own photograph and film poster). The marketing site moved to the private alethialabs-io/web repo, which carries them in its own `public/`; nothing in this repository reads them (#7969).

## 0.1.1

### Patch Changes

- ee66a06: Each package ships a README.

## 0.1.0

### Minor Changes

- 4797c47: First npm release, as `@alethialabs/assets`, `@alethialabs/cloud-catalog` and `@alethialabs/plan-catalog`, so the marketing site can build outside this repository (#7969). `assets` ships its `static/` directory verbatim.
