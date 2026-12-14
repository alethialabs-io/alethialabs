# @repo/email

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
