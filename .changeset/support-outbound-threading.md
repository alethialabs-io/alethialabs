---
"@repo/email": minor
"@repo/support": minor
---

`sendEmail` takes an optional `replyTo` address and optional extra `headers` (for example `In-Reply-To` and `References`), on SES Simple and Raw content and over SMTP. A header SES sets itself (`Message-ID`, `From`, `Reply-To`, `Subject` and the rest of `SES_RESERVED_HEADERS`), a malformed name, or a value containing a line break is refused with an error before anything is sent. `checkedHeaders` is exported.

`@repo/support/email-thread` exports `staffReplyThreading`, which returns the headers, subject and stored id for a staff reply email so that the customer's emailed answer threads back onto the same support case. SES replaces any `Message-ID` a sender sets, so the generated id travels as the newest `References` entry.
