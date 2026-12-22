# @repo/support

## 0.3.7

### Patch Changes

- Updated dependencies [f84fe4c]
  - @repo/email@0.4.2

## 0.3.6

### Patch Changes

- Updated dependencies [292e34a]
  - @repo/email@0.4.1

## 0.3.5

### Patch Changes

- Updated dependencies [6c03415]
  - @repo/email@0.4.0

## 0.3.4

### Patch Changes

- f012672: Smaller first-load JavaScript for pages that use these packages, with no change in behaviour. The consent schemas are built with `zod/mini`. `SUPPORT_STATUS_LABELS` is now also exported from `@repo/support/status`, which loads without drizzle; `@repo/support/validations` still re-exports it. `CountrySelect` loads its flag images the first time it mounts, and each flag's box keeps its size until they arrive.

## 0.3.3

### Patch Changes

- Updated dependencies [79cc80d]
  - @repo/email@0.3.3

## 0.3.2

### Patch Changes

- Updated dependencies [966267a]
  - @repo/email@0.3.2

## 0.3.1

### Patch Changes

- Updated dependencies [2dc5fc7]
  - @repo/email@0.3.1

## 0.3.0

### Minor Changes

- da0b6f5: `sendEmail` takes an optional `replyTo` address and optional extra `headers` (for example `In-Reply-To` and `References`), on SES Simple and Raw content and over SMTP. A header SES sets itself (`Message-ID`, `From`, `Reply-To`, `Subject` and the rest of `SES_RESERVED_HEADERS`), a malformed name, or a value containing a line break is refused with an error before anything is sent. `checkedHeaders` is exported.

  `@repo/support/email-thread` exports `staffReplyThreading`, which returns the headers, subject and stored id for a staff reply email so that the customer's emailed answer threads back onto the same support case. SES replaces any `Message-ID` a sender sets, so the generated id travels as the newest `References` entry.

### Patch Changes

- Updated dependencies [da0b6f5]
  - @repo/email@0.3.0

## 0.2.0

### Minor Changes

- 5fa363d: Adds the schema for inbound support email. `support_messages` gains `email_message_id`, the normalised RFC 5322 Message-ID that threads an emailed reply, with a partial unique index. A new `support_inbound_emails` ledger table (`supportInboundEmails`) and its `support_inbound_status` enum record each received message by its SES message id. New exported types: `SupportInboundEmail`, `NewSupportInboundEmail`, `SupportInboundStatus`, `SupportInboundVerdicts` and `SupportInboundVerdictStatus`. `SupportCaseContext` gains an optional `previousCaseNumber`.

## 0.1.7

### Patch Changes

- Updated dependencies [550c8df]
  - @repo/email@0.2.1

## 0.1.6

### Patch Changes

- Updated dependencies [507edab]
  - @repo/email@0.2.0

## 0.1.5

### Patch Changes

- a079021: Dev dependency bump: `@types/react` 19.3.3 (with the root `pnpm.overrides` moved to match). Types only; no runtime or API change.
- Updated dependencies [a079021]
  - @repo/email@0.1.5

## 0.1.4

### Patch Changes

- Updated dependencies [29ce36f]
  - @repo/email@0.1.4

## 0.1.3

### Patch Changes

- Updated dependencies [fabd978]
  - @repo/email@0.1.3

## 0.1.2

### Patch Changes

- Updated dependencies [85f786b]
  - @repo/email@0.1.2

## 0.1.1

### Patch Changes

- 08f55f5: Describe each package on npm instead of the placeholder "Alethia <name>".
- Updated dependencies [08f55f5]
  - @repo/email@0.1.1

## 0.1.0

### Minor Changes

- eaeb9a3: First public release on npm as `@alethialabs/*`.

### Patch Changes

- Updated dependencies [eaeb9a3]
  - @repo/email@0.1.0
