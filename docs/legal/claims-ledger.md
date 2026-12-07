# Claims ledger: the audit's written record

Effective: 2026-11-22

Owner: LEG-L1 (#6920)

This is the written record of the LEG-L1 audit: every legal page in the unit's scope, read
against what the code does with personal data. The machine-checked part lives in
[`legal-set.json`](legal-set.json): each statement listed below is either a **claim** there (tied
to the code that makes it true, or `outside-repo` with what would settle it) or a **finding**
(a statement the code does not bear out, with the unit that fixes it). This file says what was
read, what was decided, and what was left, so the next reader can tell an examined page from an
unexamined one.

No lawyer reviewed this. By the maintainer's decision of 2026-11-17, agents write and audit the
legal set.

## What "data statement" meant

A sentence about what is collected, why, where it is stored or sent, who processes it, how long it
is kept, how it is deleted, cookies and device storage, analytics, or the email provider. Pure
contract language (liability, governing law, audit rights) and descriptions of a person's rights
were read but are not data statements and are not listed.

## Sealed pages could not be edited here

The Privacy Policy, the Cookie Notice and the imprint are hash-sealed in
`packages/legal/src/documents.ts`, which belongs to LEG-L2 (#6949), the unit that re-seals after
LEG-L1 and LEG-L4. Changing a sealed page without re-sealing fails CI. So where a sealed page is
wrong, this audit records a finding owned by LEG-L2 with proposed replacement text, and LEG-L2
applies it when it re-seals. The unsealed pages were corrected directly.

## Page by page

### Privacy Policy (`/privacy`, sealed)

| Statement | Result |
| --- | --- |
| Social sign-in providers; email one-time code | claim `privacy.sign-in-methods` |
| Cloud connections keep only federation configuration; "Alethia does not store static cloud access keys" | finding `privacy.static-cloud-keys` (LEG-L2): true only for the federated clouds |
| Stripe is the payment processor | claim `privacy.subprocessor.stripe` (LEG-S1) |
| Card fields are Stripe-hosted | claim `privacy.card-fields-stripe-hosted` (replaced on 2026-11-24 by `privacy.card-fields-paddle-checkout` when card sales moved to Paddle; restored on 2026-12-01, tied to the Payment Element, when Paddle was stopped) |
| Invoices and accounting records kept 10 years | claim `privacy.factura-retention-ten-years` (2026-12-01) |
| No session replay; GPC honoured; withdrawal purges storage | claims `privacy.no-session-replay`, `privacy.global-privacy-control`, `privacy.withdrawal-purges-storage` |
| Analytics uses internal identifiers | claim `privacy.analytics-internal-ids` |
| Server errors and operational logs go to PostHog | claim `privacy.operational-data-posthog` |
| Infrastructure and service data categories | finding `privacy.ai-conversations-not-listed` (LEG-L2): assistant conversations are missing |
| Hetzner `fsn1` hosts the control plane, database and object store | claim `privacy.hosting-fsn1` |
| Cloudflare processes edge data | claim `privacy.cloudflare-edge` |
| Email through Amazon SES, eu-central-1 | claim `privacy.email-provider` (outside-repo: the vault may name the SMTP rollback) |
| PostHog EU Cloud | claim `privacy.posthog-eu` |
| Job logs 30 days; fleet actions 90; authorization activity 365; removed inventory 7 | claims `privacy.retention.*` |
| Support correspondence up to 3 years | finding `privacy.support-retention-not-enforced` (LEG-L4, #7220): nothing deletes it |
| Backup rotation; restores re-apply deletion | claim `privacy.backup-rotation-and-replay` (outside-repo: that the timers run in production) |
| Account records deleted or anonymized after closure | read against `apps/console/lib/privacy/erasure-plan.ts`; deletion is a case a person fulfils, and no staff screen exists yet (#7222) |
| Invoices kept for the statutory period | superseded on 2026-12-01 by `privacy.factura-retention-ten-years` |
| PostHog retention "available on request" | not tied: provider configuration, recorded as not established in `GDPR_ACCOUNTABILITY.md` |

### Cookie Notice (`/cookies`, sealed)

| Statement | Result |
| --- | --- |
| One optional choice, off until turned on | claim `cookies.analytics-off-until-consent` (LEG-S1) |
| Session cookie names | claim `cookies.session-cookie-name` |
| Consent cookie name, contents and 183 days | claim `cookies.consent-cookie.lifetime` (LEG-S1) |
| PostHog EU after consent; internal identifiers | claims `cookies.posthog-eu-after-consent`, `cookies.analytics-attributes` |
| Recording cannot start; GPC wins | claims `cookies.no-session-replay`, `cookies.global-privacy-control` (LEG-S1) |
| Interface storage (theme, workspace, local state) | read: next-themes `theme`, a session-change broadcast key, and per-tab drafts in sessionStorage. Not tied: the line is a category, not a list |

No finding. The Cookie Notice matches the code.

### Company information (`/imprint`, sealed)

Claim `imprint.vat-number`. The rest is the entity record, not data processing.

### Privacy requests (`/privacy/requests`) — corrected

- "analytics and replay consent" → "your analytics choice": there is no replay consent (closes the
  LEG-S1 finding `privacy-requests.replay-consent`).
- Added the console's **Delete account** request: claim
  `privacy-requests.console-deletion-request`.

### Subprocessors (`/legal/subprocessors`) — corrected through `processing.ts`

The page renders `PROCESSING_PARTIES` and `CUSTOMER_DIRECTED_PARTIES`. Against the services the
code calls:

| Service | Called by | Register |
| --- | --- | --- |
| Hetzner | control plane, runners, server backups | listed (claim `subprocessors.hetzner-backups`) |
| Cloudflare | tunnel, DNS, admin access | listed; "inbound email routing" removed (disabled 2026-11-22, #7223) |
| PostHog EU | consented analytics; operational logs | listed |
| Stripe | billing | listed |
| Amazon SES | transactional email; inbound support mail; off-box backups (S3) | listed; the two later purposes **added** (claims `subprocessors.ses-inbound-support-mail`, `subprocessors.aws-off-box-backups`, #7223) |
| **Anthropic** | the assistant's default models, on Alethia's own key | **added** (claim `subprocessors.anthropic-default-provider`, outside-repo: whether the assistant is on) |
| "The AI model endpoint you configure" | nothing: the hosted product offers no such choice | **removed** |
| OpenAI | only an operator's `openai/*` model override | not listed; no default resolves to it |
| Off-box backup store | `deploy/prod/backup/backup.sh` | Amazon S3, `eu-central-1`: listed under Amazon SES's entry (#7223) |
| Inbound mailbox | the apex MX | **added**: Google Workspace (claim `subprocessors.google-workspace-mailbox`, #7223) |
| Slack | support-case notifications, if configured | not listed: the webhook is not set in production (claim `subprocessors.slack-not-configured`, outside-repo, #7223) |
| Odoo | invoice of record, if configured | not listed: self-hosted on Hetzner, so covered by Hetzner |
| Rekor (Sigstore) | evidence-receipt anchoring, if enabled | not listed: receives a hash only, no personal data |
| GitHub, GitLab, Bitbucket, Google | sign-in and repositories | customer-directed categories and independent controllers for sign-in |

### Data Processing Addendum (`/legal/dpa`)

Claim `dpa.processing-in-germany`. The 14-day notice for new subprocessors is a procedure, not
code; adding Anthropic to the list now is recorded in #7223 with the question of whether it already
receives data.

### Switching and data portability (`/legal/data-act`) — corrected

- "under credentials we never store" was false for token clouds and connector keys: now says the
  federated clouds store no key and the others are held encrypted (claims
  `data-act.federated-clouds-store-no-key`, `data-act.tokens-encrypted`).
- "their state … stay where they are" was false: Alethia holds the OpenTofu state (claim
  `data-act.state-held`).
- "You can export all of it … from the console" was false: there is no export yet (LEG-L3 builds
  it). Now says so and offers the export by email (claim `data-act.no-self-service-export`; closes
  the LEG-S1 finding `data-act.console-export`).
- Deletion at the end of the retrieval window is a procedure (claim
  `data-act.deleted-after-retrieval`, outside-repo); what is kept is tied
  (`data-act.retained-after-deletion`).

### Consumer rights (`/consumer-rights`) — corrected

- The missing VAT registration was given as the reason no individual can pay; the reason is that
  no market is open (claim `consumer-rights.no-consumer-market`; closes the LEG-S1 finding).
- "from the billing settings in the console": no component calls the withdrawal action. Now says
  email, and that the console control comes before consumer sales (finding
  `consumer-rights.withdrawal-control-missing`, REL-L4, #7221).
- 2026-11-23, the maintainer's legal review (#7351): the control exists (#7221), so the page names it
  again (claim `consumer-rights.console-withdrawal`; the finding is removed). It adds the sentence
  for an owed refund that could not be issued automatically (claim `consumer-rights.refund-arranged`,
  outside-repo: a person acts on the operator alert), and a Bulgarian section, `#bg`. The page is now
  hash-sealed in `LEGAL_DOCUMENTS` for `en` and `bg-BG`.

### Security (`/security`) — corrected

- Token clouds encrypted, federated clouds hold nothing: claims `security.token-clouds-encrypted`,
  `security.federated-clouds-store-nothing`.
- "What we do hold" named only the identity provider's signing key; it now also says Alethia holds
  the credentials given for git providers and connectors.

### Acceptable Use Policy, legal index, source offer

Read. No data statements beyond enforcement wording; nothing to tie.

### 2026-12-01: Paddle stopped, Alethia sells by card through Stripe

The founder's decision of 2026-12-01 removed Paddle from every public page. New versions
2026-12-03 (effective the same day; first sealed as 2026-12-31, re-dated before any deployment on the founder's
instruction of 2026-12-02 to publish now) of the Terms, the Privacy Policy, the Consumer rights page and
the imprint; the Refund Policy and the subprocessors page are unsealed and changed in place.

| Statement | Result |
| --- | --- |
| Alethia is the seller and the contracting party | claims `terms.alethia-seller`, `consumer-rights.alethia-seller` (the Stripe provider's seller is `alethia`; direct checkout needs the NRA e-shop number) |
| No sale to consumers outside the EU; EU businesses outside Bulgaria need a VAT number | claim `terms.who-can-buy` |
| Prices exclude VAT, VAT added at checkout | claim `terms.prices-exclude-vat` |
| The фактура is the Н-18 document, with the e-shop number and QR code, emailed at payment | claim `terms.factura-eshop-document` |
| Refund to the card, with a credit note | claim `terms.refund-credit-note` |
| 30 days' notice of a price change | claim `terms.price-change-notice` (outside-repo: a procedure; the founder confirmed 30 days on 2026-12-01) |
| Stripe is the processor and computes the VAT | claim `privacy.subprocessor.stripe`, re-quoted |
| The e-shop number is shown once issued, and the line is absent until then | claim `imprint.eshop-number-hidden-until-issued` (replaces `imprint.eshop-number-pending`) |
| The checkout records the immediate-start request and acknowledgement | resolved below ("Same date, later"): claims `consumer-rights.immediate-start-required` and `terms.immediate-start-requested` |

#### Same date: the founder's acceptance of the explainer's legal items (15–25)

The founder accepted all of the stripe-direct explainer's recommendations on 2026-12-01. The
sealed pages were re-sealed under the same version (then 2026-12-31, now 2026-12-03), which no user had accepted
(it was not yet deployed).

| Item | Statement | Result |
| --- | --- | --- |
| 15 | Next to each list price (excl. VAT) the VAT-inclusive EU consumer price is shown | claims `terms.consumer-vat-inclusive-price`, `consumer-rights.consumer-vat-inclusive-price` and their `.bg.` twins (one helper, `consumerPriceLabel` in `@repo/legal/commerce`; the console's plan cards render it); claim `terms.consumer-price-on-website` (outside-repo, LEG-L2): the pricing page is in the private web repo, see below |
| 16 | The Terms, the Consumer rights page and the Refund Policy in Bulgarian (`#bg`), one version and hash per page | claim `terms.bulgarian-version`; the Terms' commerce claims have `terms.bg.*` twins quoting the Bulgarian text |
| 17 | The model withdrawal form (Directive 2011/83/EU Annex I(B)) in English and Bulgarian, with our name, address and email | claims `consumer-rights.model-withdrawal-form`, `consumer-rights.bg.model-withdrawal-form`; the Terms link it from section 13 |
| 18 | Plans, usage and AI credit packs are services (art. 14(3)) | claim `consumer-rights.services-basis`; the checkout capture is claim `consumer-rights.immediate-start-required` (below) |
| 19, 20, 21, 23 | 30 days' notice; "the rate that applies to the sale"; 10 years from 1 January of the following year; Stripe as processor and independent controller | kept as drafted (claims `terms.price-change-notice`, `privacy.factura-retention-ten-years`, `privacy.subprocessor.stripe`) |
| 22 | The imprint hides the e-shop line while no number is issued | claim `imprint.eshop-number-hidden-until-issued` |
| 25 | Credit notes are emailed when issued | claims `terms.credit-note-emailed`, `consumer-rights.credit-note-emailed`, `refunds.credit-note-emailed` and their `.bg.` twins (were findings until #8420, below) |

#### Same date, later: the checkout and the credit-note email landed (#8434, #8420)

Two dev changes made the open findings above false; the pages were re-read against them and the
Terms and the Consumer rights page re-sealed again under the same undeployed version (then 2026-12-31, now 2026-12-03).

| Statement | Result |
| --- | --- |
| The service starts as soon as a consumer orders; the checkout asks for that start and the acknowledgement of the proportional charge, and takes no consumer order without them; the 14-day right remains, and on withdrawal the consumer pays only for the part provided | claims `consumer-rights.immediate-start-required`, `terms.immediate-start-requested` and their `.bg.` twins (`requireOrderPerformance` before every mint; `recordPaidOrder` writes `performance_start`, `proportional_charge_acknowledged_at`, `withdrawal_period_ends_at`). Replaces finding `consumer-rights.immediate-start-not-captured`. The pages no longer present "start now or wait 14 days" as a checkout choice: there is no deferred start |
| The order button reads „Поръчка със задължение за плащане“ for a Bulgarian consumer | claim `consumer-rights.bg-payment-obligation-label` now also points at `orderLabelFor`, which the purchase surfaces render |
| Credit notes are emailed when issued | claims `*.credit-note-emailed` and their `.bg.` twins, tied to `emailCreditNote` → `sendCreditNoteEmail` (PDF attached) |
| The VAT-inclusive consumer price is shown on the public pricing page | claim `terms.consumer-price-on-website`, `outside-repo`: alethialabs-io/web PR #33 renders it and ships with this change; settled by reading the production pricing page |

The sentences the withdrawal-acknowledgement email quotes from the Consumer rights page
(`PAGE_SENTENCES`, `SUPPORT_SENTENCE` in `apps/console/emails/withdrawal-acknowledgement.tsx`) were
left word for word.

Removed with Paddle: `privacy.card-fields-paddle-checkout`, `privacy.paddle-independent-controller`,
`terms.paddle-reseller`, `consumer-rights.paddle-seller`, and the `paddle` party in `processing.ts`.

### 2026-12-03: release emails

Account holders get one email per official release by default (#8605), and visitors can subscribe on
the Releases page by double opt-in. The Privacy Policy moves to version 2026-12-04: a new purpose
applied to every account holder is material, and 2026-12-03 was already published, so it is a new
version rather than a re-seal.

| Statement | Result |
| --- | --- |
| Release emails to account holders, on legitimate interests, with an objection in settings or any email | claim `privacy.release-emails.objection` (the switch and its OPT_OUT write) |
| Release emails to Releases-page subscribers, on consent, confirmed by email, withdrawable from any email | claim `privacy.release-emails.unsubscribe-link` (outside-repo: the double opt-in and the sender are not in this repository) |
| SES delivers release emails too and keeps the list, in eu-central-1 | claim `privacy.email-provider`, re-quoted; the SES region and the sender are vault and outside-repo facts |
| On the list until unsubscribe or account deletion; the opt-out is kept | claim `privacy.retention.release-email-list` (the OFF write keeps the contact; `VENDOR_ERASURES` now names the contact) |
| Subprocessors page | `processing.ts` adds two SES purposes, one per basis; no new party |

### 2026-12-04: public beta Terms (LEG-L2, #6949)

Founder ruling 2026-12-04: an agent drafts the beta, no-SLA and paid-plans-without-payment text, modelled
on GitHub's Pre-release License Terms and Terms of Service section K, Vercel's Terms section 24 and
Public Beta Agreement, and Linear's Terms (Free Version, 5.2); the founder approves it in one read. The
Terms and the Privacy Policy move to version 2026-12-07, so every user re-accepts the Terms through the
console gate.

| Statement | Result |
| --- | --- |
| A guest pass gives Pro for 14 days | claim `terms.guest-pass-length` |
| Guest passes only for people whose organizations never paid; one per person, ever | claim `terms.guest-pass-eligibility` |
| Nothing deleted when a grant ends; owner keeps Hobby, the rest read-only | claim `terms.grant-end-nothing-deleted` |
| Federated clouds store no key; token clouds store the token encrypted (Terms section 2, Privacy section 1) | fixes finding `privacy.static-cloud-keys`, removed |
| AI assistant conversations listed (Privacy section 1) | fixes finding `privacy.ai-conversations-not-listed`, removed |
| Public beta, preview features, no service level | a statement of what is NOT promised; nothing in the code to tie |

## Internal records

- `GDPR_ACCOUNTABILITY.md`: the cloud-key rule now matches the token clouds; the AI row names
  Anthropic; support rows name Slack and the unnamed mailbox; backups describe the real rotation;
  the paid-markets gap pointed at the wrong file and said billing was live while no market is open;
  three recipients configured outside the repository are listed as not established.
- `PRIVACY_REQUEST_RUNBOOK.md`: intake now uses the console's privacy cases and says which steps have
  no screen yet (#7222); the search map adds the AI provider, Slack and both backups; "counsel" is
  gone.
- `PERSONAL_DATA_BREACH_RUNBOOK.md`: "counsel" is gone; points at the subprocessor register.

## Left open, and why

- Sealed-page corrections wait for LEG-L2's re-seal (#6949): `privacy.static-cloud-keys`,
  `privacy.ai-conversations-not-listed`.
- Code changes are filed, not made here: #7220 (support retention, stale register entries), #7221
  (consumer withdrawal control), #7222 (staff screen for privacy cases).
- Facts held outside the repository are asked of the maintainer in #7223.
