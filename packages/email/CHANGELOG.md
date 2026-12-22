# @repo/email

## 0.4.2

### Patch Changes

- f84fe4c: `EmailLockup` and `emailAssetOrigin()` fall back to `https://alethialabs.io`, which serves `/brand/email/alethia-lockup.png`. The previous default, `https://console.alethialabs.io`, does not resolve, so an email sent without `BETTER_AUTH_URL` or `NEXT_PUBLIC_APP_URL` set showed a broken header image.

## 0.4.1

### Patch Changes

- 292e34a: `@repo/email/components/lockup` imports only `@react-email/components`, so a sender outside Next can render `EmailLockup`. Its `origin` defaults to `https://console.alethialabs.io`; the console's header and footer pass `emailAssetOrigin()` from `@repo/email/components/asset-origin`, which reads `BETTER_AUTH_URL`, then `NEXT_PUBLIC_APP_URL`.

## 0.4.0

### Minor Changes

- 6c03415: Email headers and footers show the website's lockup, `[ Alethia · LABS ]`, instead of the older `[·] Alethia Labs` drawing. Email clients strip inline SVG (Gmail showed no mark at all) and load no web fonts, so the lockup is a PNG that `@repo/brand` renders from `AlethiaLockup` itself (`static/brand/email/alethia-lockup.png` in `@repo/assets`, on the card's white so a client that darkens the page keeps it legible). The new `EmailLockup` component (`@repo/email/components/lockup`) loads it from the console origin (`BETTER_AUTH_URL`, else `NEXT_PUBLIC_APP_URL`, else console.alethialabs.io) with the alt text "Alethia Labs". The `Mark` component is removed.

## 0.3.3

### Patch Changes

- 79cc80d: Dependency update from Dependabot (#9344).

## 0.3.2

### Patch Changes

- 966267a: Dependency update from Dependabot (#9194).

## 0.3.1

### Patch Changes

- 2dc5fc7: Dependency update from Dependabot (#8928).

## 0.3.0

### Minor Changes

- da0b6f5: `sendEmail` takes an optional `replyTo` address and optional extra `headers` (for example `In-Reply-To` and `References`), on SES Simple and Raw content and over SMTP. A header SES sets itself (`Message-ID`, `From`, `Reply-To`, `Subject` and the rest of `SES_RESERVED_HEADERS`), a malformed name, or a value containing a line break is refused with an error before anything is sent. `checkedHeaders` is exported.

  `@repo/support/email-thread` exports `staffReplyThreading`, which returns the headers, subject and stored id for a staff reply email so that the customer's emailed answer threads back onto the same support case. SES replaces any `Message-ID` a sender sets, so the generated id travels as the newest `References` entry.

## 0.2.1

### Patch Changes

- 550c8df: Dependency update from Dependabot (#8583).

## 0.2.0

### Minor Changes

- 507edab: `formatDate` takes an optional `locale` (`en-GB`, the default, or `bg-BG`), and the email layout and footer take a `lang` (`en` or `bg`) for a Bulgarian email.

## 0.1.5

### Patch Changes

- a079021: Dev dependency bump: `@types/react` 19.3.3 (with the root `pnpm.overrides` moved to match). Types only; no runtime or API change.

## 0.1.4

### Patch Changes

- 29ce36f: Dependency patch bumps: `@aws-sdk/client-sesv2` 3.1179.0 and `nodemailer` 10.6.1 in `@repo/email`, `jose` 6.2.18 in `@repo/platform`, and `tailwind-merge` 3.7.1 in `@repo/ui`. No API change.

## 0.1.3

### Patch Changes

- fabd978: The Enterprise welcome email follows the signed-off design: when it started, what is unlocked, the contract's term, seats and order form, and an Open billing button (#8255).

## 0.1.2

### Patch Changes

- 85f786b: Enterprise welcome and contact-sales confirmation email templates; Enterprise fields on the platform audit input (#8227).

## 0.1.1

### Patch Changes

- 08f55f5: Describe each package on npm instead of the placeholder "Alethia <name>".

## 0.1.0

### Minor Changes

- eaeb9a3: First public release on npm as `@alethialabs/*`.
