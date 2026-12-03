---
"@repo/support": minor
---

Adds the schema for inbound support email. `support_messages` gains `email_message_id`, the normalised RFC 5322 Message-ID that threads an emailed reply, with a partial unique index. A new `support_inbound_emails` ledger table (`supportInboundEmails`) and its `support_inbound_status` enum record each received message by its SES message id. New exported types: `SupportInboundEmail`, `NewSupportInboundEmail`, `SupportInboundStatus`, `SupportInboundVerdicts` and `SupportInboundVerdictStatus`. `SupportCaseContext` gains an optional `previousCaseNumber`.
