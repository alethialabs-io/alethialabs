# `lib/enterprise-plan` — Enterprise requests, activations and their plan

The server side of selling Enterprise: the contact-sales leads, the activation staff send to one admin
contact, what an activation does to the organization's plan, and the sweep that starts and ends it.
The staff screens live in the staff app; they reach this module through the platform API
(`app/api/internal/platform/enterprise/**`).

| File | What it holds |
| --- | --- |
| `leads.ts` | The in-app contact-sales form, the public one, and the staff queue over both |
| `lead-confirm.ts` | The confirmation link of a request from the public form |
| `turnstile.ts` | The challenge on the public form |
| `activations.ts` | Staff acts: create, resend, revoke, extend a pilot, retry a Pro handover |
| `activate.ts` | The admin contact's acts: bind the org, acknowledge the order form, activate, start a pilot |
| `start.ts` | Starting a contract on its organization |
| `pro-handover.ts` | Ending the org's Pro subscription at the provider when a contract starts |
| `overlay.ts` | A pilot running beside a paid Pro subscription |
| `contract-end.ts` | The notices before a contract ends, the grace, and the move to Hobby |
| `sweep.ts` | The hourly pass that runs all of the above on time |
| `notice-sender.ts` | The welcome email and the confirmation email |
| `audit.ts` | Writing plan acts to `platform_audit` |
| `staff-role.ts` | `admin` and `support` on the platform API |
| `plan.ts`, `records.ts`, `link.ts`, `order-forms.ts`, `constants.ts` | The shared pieces |

## Maintainer rulings

Ruled 2026-11-28, revised 2026-11-30 (#8227).

1. **Pro ends at the contract's start.** When a contract starts on an org that pays a Pro
   subscription, Pro is ended that day through the provider's API (Paddle, or Stripe where the
   subscription lives there), with no refund. The unused part of the Pro period is credited on the
   first Enterprise invoice (`plan.ts` `proCredit`), and the handover is an Enterprise event
   (`pro_handover_ended`). If the provider call fails, the activation still stands: the org stays on the
   Pro it pays for, the handover is the staff queue's "Pro still active" item
   (`GET …/activations?queue=pro_still_active`), and it is retried by every sweep pass and by an admin
   (`POST …/activations/{id}/pro-handover`).
2. **Pilots are allowed on a paid-Pro org.** The pilot adds Enterprise for its window and leaves Pro
   billing untouched: nothing writes the billing row; `getOrgPlanStanding` reads the pilot beside it
   (`overlay.ts`). When the pilot ends, the org is back on Pro.
3. **A welcome email when Enterprise starts**, to the org's owners, once per activation: what is
   unlocked, when it ends, and who to contact (the deal's sales owner).
4. **Activation stays existing-org only.** An activation is bound to an organization that already
   exists — staff bind it, or the contact picks one they own. Activation never creates an org.
5. **A contract that ends goes to Hobby after its 30-day grace.** Through the grace everything keeps
   working. Then the org is on Hobby: owners keep working within Hobby's limits, everyone else is
   view-only, and nothing is deleted (`contract-end.ts`). A pilot on Pro returns to Pro when it ends.
6. **A public contact-sales intake.** The marketing site's form posts to `POST /api/enterprise/leads`:
   work email, company, message, a Turnstile token. It is rate-limited per network and per address.
   The request is recorded unconfirmed and counts only once the emailed link is followed (`POST
   /api/enterprise/leads/confirm` with the token in the body). It then joins the same queue as the
   in-app form, marked `source: marketing`.
7. **Staff roles.** `admin` and `support`, from the verified staff identity (`staff-role.ts`). Support
   reads leads and activations. Only an admin creates, resends, revokes or extends an activation, retries
   a Pro handover, stores an order form or changes a lead.

## Where tokens travel

An activation link and a confirmation link carry their token in the URL **fragment**. The page reads it
and sends it in a request body. No route takes a token in its path.

## Configuration

| Variable | Used for |
| --- | --- |
| `PLATFORM_ADMIN_EMAILS` | The staff members who are `admin`. Unset: nobody is, and every mutation is refused |
| `CONTACT_SALES_TURNSTILE_SECRET_KEY` | The public form's Turnstile secret. Falls back to `TURNSTILE_SECRET_KEY`. Neither: the form answers 503 |
| `ENTERPRISE_INTAKE_ORIGINS` | Browser origins allowed to post the public form. Default `https://alethialabs.io`, `https://www.alethialabs.io` |
| `ENTERPRISE_LEAD_CONFIRM_URL` | The marketing page (https) the confirmation link opens; it POSTs the fragment's token to the confirm route. No default: unset, the intake answers 503. Production sets it to `https://alethialabs.io/contact/sales/confirm` (`scripts/ci/deploy-console-assemble-env.sh`) |
| `CONTACT_SALES_TURNSTILE_SITE_KEY` | Read by the marketing app, not here: the site key its form at `/contact/sales` renders the widget with. Falls back to `NEXT_PUBLIC_TURNSTILE_SITE_KEY` |

The marketing side lives in `apps/marketing/lib/contact-sales/` (the request and answer contract) and
`apps/marketing/components/contact-sales/` (the form, the check-your-email card, the confirm page). A
confirmation answers `{ ok: true, alreadyConfirmed, request: { email, company, message } }`; the
`request` echo lets the page repeat what arrived, and only the holder of the emailed link sees it.
