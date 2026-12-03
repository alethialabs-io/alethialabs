<!--
SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
SPDX-License-Identifier: AGPL-3.0-only
-->

# infra/email-ses

AWS SES for transactional email — codified. The defaults are the values the hosted alethialabs.io instance used.

> **Status: a self-hosting reference, not a deployment target of ours.** AWS denied SES
> production access for the platform account (both `eu-central-1` and `us-east-1`, "final
> decision"). Hosted alethialabs.io email is **`infra/email-ses-account`**, in the dedicated
> `alethia-email` account. This stack is kept for self-hosters who run
> SES in their **own** account and have production access; the email transport is pluggable
> (SMTP / SES), see docs → Self-Hosting → Email. CI only validates it. The resources it
> created in the platform account were retired by hand, with a company runbook kept outside this
> repository.
>
> The account, bucket, role and domain names below are the values the hosted instance used. A
> self-hoster replaces them with their own (`terraform.tfvars`, `backend.hcl`).

- **Account:** `270587882865` · **Region:** `eu-central-1`
- Two reputation-isolated sending subdomains: `auth.alethialabs.io` (auth/security,
  `AUTH_EMAIL_FROM`) and `mail.alethialabs.io` (product/general, `EMAIL_FROM`).
- Per stream: SES domain identity + Easy DKIM + custom MAIL FROM (`bounce.<sub>`) +
  configuration set → **SNS events** → the console `/api/webhooks/ses` handler → the
  `email_suppression` table.
- Account VDM, two reputation CloudWatch alarms, a least-privilege send policy on the
  existing runtime user.
- **AWS-only** — this stack does **not** manage DNS (set the records once with any DNS
  provider, see below) and does **not** receive mail (send-only; no receipt rules).

## State backend

OpenTofu state lives in **AWS S3** in the same account (the hosted instance used
`alethia-tofu-state-270587882865`, eu-central-1, versioned/encrypted/private), so the credentials
that apply the stack also authenticate the backend natively — **no static state keys**. Copy
`backend.hcl.example` → `backend.hcl` (gitignored), set your bucket, then
`tofu init -backend-config=backend.hcl`.

## 0. Before the first apply (once)

- **A state bucket.** Create an S3 bucket for the backend in the same account and region:
  versioning on, default encryption, all public access blocked. Put its name in `backend.hcl`.
- **An identity that may apply the stack.** It creates SES identities and configuration sets, SNS
  topics, a KMS key, CloudWatch alarms and an IAM policy, so apply it as an account administrator,
  or as a deploy role you scope to those services. Nothing in this stack creates that role for you.

## 1. DNS records (set once, any provider — NOT managed here)

SES needs these records on `alethialabs.io`. Get the exact values from
`aws sesv2 get-email-identity --region eu-central-1 --email-identity auth.alethialabs.io`
(and `mail.…`). Per sending subdomain (`auth`, `mail`):

| Record | Host | Type | Value |
| --- | --- | --- | --- |
| DKIM ×3 | `<token>._domainkey.<sub>` | CNAME | `<token>.dkim.amazonses.com` |
| MAIL FROM | `bounce.<sub>` | MX (10) | `feedback-smtp.eu-central-1.amazonses.com` |
| MAIL FROM SPF | `bounce.<sub>` | TXT | `v=spf1 include:amazonses.com ~all` |

Once for the root domain: `_dmarc` TXT `v=DMARC1; p=none; rua=mailto:dmarc@alethialabs.io; fo=1`.
(For alethialabs.io these are already live in Cloudflare; this stack intentionally does not
manage them so it stays AWS-only and OSS-friendly.)

**Apex send-as identity:** the `alethialabs.io` apex identity (used to send *as* apex
addresses such as `support@` over SES SMTP) also needs its **3 DKIM CNAMEs** — `<token>._domainkey` on the apex, value
`<token>.dkim.amazonses.com`, from `tofu output -json dkim_tokens_apex`. This gives
`d=alethialabs.io` DKIM so replies from `support@`/`sales@`/… pass DMARC.

## 2. Apply the main stack

The SES identities / config sets are already applied for alethialabs.io. For a fresh
environment, import any pre-existing SES identities so the first plan is additive:

```bash
cp backend.hcl.example backend.hcl
tofu init -backend-config=backend.hcl
# only if the identities already exist:
tofu import 'aws_sesv2_email_identity.stream["auth"]'    auth.alethialabs.io
tofu import 'aws_sesv2_email_identity.stream["general"]' mail.alethialabs.io
tofu import 'aws_sesv2_email_identity_mail_from_attributes.stream["auth"]'    auth.alethialabs.io
tofu import 'aws_sesv2_email_identity_mail_from_attributes.stream["general"]' mail.alethialabs.io

tofu plan -var events_webhook_url=""   # webhook deferred until the console route is live
tofu apply -var events_webhook_url=""
```

## 3. Wire the app

Set in the deployed console's runtime env (so sends are tagged → events flow):

```bash
ALETHIA_SES_AUTH_CONFIG_SET=alethia-auth
ALETHIA_SES_GENERAL_CONFIG_SET=alethia-general
```

Deploy the console (with the `/api/webhooks/ses` route), then drop the
`-var events_webhook_url=""` and re-apply so SNS creates + auto-confirms the HTTPS
subscription (it can only confirm once that endpoint is live).

## 4. Leave the SES sandbox (one-time, not Terraform)

```bash
aws sesv2 put-account-details --region eu-central-1 \
  --production-access-enabled \
  --mail-type TRANSACTIONAL \
  --website-url https://alethialabs.io \
  --use-case-description "Transactional email for the Alethia control plane: sign-in codes, email verification, org invites, and operational alerts. No marketing/bulk." \
  --additional-contact-email-addresses borislav@alethialabs.io \
  --contact-language EN
```

AWS reviews in ~24h. Until then sending is sandbox-limited to verified addresses + the simulator.

## 5. Verify

**One shot:** `./verify.sh` (after `apply`, or pass `SES_EVENTS_TOPIC_ARN=…`). It checks DKIM,
sends a real message (asserts a MessageId), then sends a simulator bounce + complaint and asserts
both land on the events topic — captured via a throwaway SQS queue, so it does not need the console
webhook deployed. Run it with credentials that may send through SES, subscribe to the SNS topic and
create and delete a throwaway SQS queue; the identity that applied the stack does.

## CI

`.github/workflows/infra-email-ses.yml` is **validate-only**: pull requests that touch
`infra/email-ses/**` run `tofu validate` with no backend, plus fmt, tflint and Trivy. It references
no secret, no variable and no role, and there is no job on push to `main`. Until 2026-11-15 a push
to `main` also applied this stack as `alethia-ses-deployer` through GitHub OIDC; that job was
removed when the hosted resources were retired. A self-hoster applies the stack
locally, with their own credentials and state backend.
