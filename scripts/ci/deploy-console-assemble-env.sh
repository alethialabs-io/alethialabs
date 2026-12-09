#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# The production deploy: read alethia/prod/env from the vault, assemble the box's `.env`, ship it,
# and roll the stack — then prove the public URL serves. Run by `deploy-console.yml`'s `deploy`
# job, step "Assemble .env from the vault and deploy", and by nothing else.
#
# WHY THIS IS A FILE AND NOT A `run:` BLOCK (#6582). It was a 22 KB block scalar, over the
# 21000-byte ceiling Actions puts on a template expression. It loaded only because it contained no
# GitHub expression (dollar-double-brace): one interpolation written into it — even inside a comment — would have made Actions
# compile the whole block as an expression and refuse the WHOLE FILE, which is a run with zero jobs,
# no red check on any PR, and production silently not deploying. `check-workflow-shape.mjs` now
# fails on any block over its budget, templated or not.
#
# THE ENV CONTRACT. Everything this reads comes from the environment, never from interpolation:
#
#   ASM_SECRET_ID, ASM_REGION   job env (literals)
#   IMAGE_TAG                   job env, the `github.sha` expression
#   APPS_BUILT                  job env, the `needs.changes.outputs.apps_build` expression
#   AWS_* credentials           exported by aws-actions/configure-aws-credentials (OIDC)
#   GITHUB_OUTPUT               optional; receives `marketing_image_tag` for the smoke (#7969), and
#                               `previous_{image,marketing_image,blog_image}_tag`, the tags live
#                               before the swap, for the rollback (#8213)
#
# Do not add a GitHub expression (dollar-double-brace) to this file — it is not a template, and the text would reach bash
# verbatim. A new input is a new `env:` entry on the step or job.
#
# `deploy/prod/README.md` calls the `emit` list below "the real gate": a vault key reaches the box
# only if a line here writes it. `scripts/ci/check-deploy-required-keys.py` reads the
# `[ -n "$X" ] || … exit 1` gates from this file, and
# `apps/console/tests/unit/dockerfile-runtime-public-env.test.ts` reads the emit lines.

set -euo pipefail
# The contract above, checked before anything touches the vault or the box. `?` without `:` refuses
# only an UNSET variable: an EMPTY `APPS_BUILT` was accepted by the inline step and still is. `set -u`
# would catch an unset one anyway; what this adds is WHEN. The first three are read before the
# first ssh, so for them nothing changes. `APPS_BUILT` is first read by the second ssh, AFTER the
# first one has pruned the box's images and the scp has shipped the .env — checking it here
# refuses before either.
: "${ASM_SECRET_ID?ASM_SECRET_ID is not set — run this from the deploy job of deploy-console.yml}"
: "${ASM_REGION?ASM_REGION is not set — run this from the deploy job of deploy-console.yml}"
: "${IMAGE_TAG?IMAGE_TAG is not set — run this from the deploy job of deploy-console.yml}"
: "${APPS_BUILT?APPS_BUILT is not set — run this from the deploy job of deploy-console.yml}"
json="$(aws secretsmanager get-secret-value --secret-id "$ASM_SECRET_ID" --region "$ASM_REGION" --query SecretString --output text)"
val() { printf '%s' "$json" | jq -r --arg k "$1" '.[$k] // ""'; }

# The tunnel is the only deploy route, so its three keys are required (deploy/prod/required-vault-keys.txt).
# Only presence is checked; no value is printed.
REQ_TUNNEL_HOST="$(val DEPLOY_SSH_TUNNEL_HOST)"
[ -n "$REQ_TUNNEL_HOST" ] || { echo "::error::DEPLOY_SSH_TUNNEL_HOST not in $ASM_SECRET_ID: the tunnel is the only deploy route."; exit 1; }
REQ_TUNNEL_ID="$(val DEPLOY_SSH_ACCESS_CLIENT_ID)"
[ -n "$REQ_TUNNEL_ID" ] || { echo "::error::DEPLOY_SSH_ACCESS_CLIENT_ID not in $ASM_SECRET_ID: the tunnel route needs it."; exit 1; }
REQ_TUNNEL_SECRET="$(val DEPLOY_SSH_ACCESS_CLIENT_SECRET)"
[ -n "$REQ_TUNNEL_SECRET" ] || { echo "::error::DEPLOY_SSH_ACCESS_CLIENT_SECRET not in $ASM_SECRET_ID: the tunnel route needs it."; exit 1; }
unset REQ_TUNNEL_HOST REQ_TUNNEL_ID REQ_TUNNEL_SECRET
# The ssh route to the box: the tunnel (scripts/ci/deploy-ssh-route.sh).
# shellcheck source=scripts/ci/deploy-ssh-route.sh
source "$(dirname "${BASH_SOURCE[0]}")/deploy-ssh-route.sh"
deploy_ssh_route "$json" || { echo "::error::no tunnel route to the box from $ASM_SECRET_ID."; exit 1; }
HOST="$DEPLOY_SSH_TARGET"
APP_URL="$(val PUBLIC_APP_URL)"; APP_URL="${APP_URL:-https://alethialabs.io}"
SERVER_TYPE="$(val HCLOUD_SERVER_TYPE)"; SERVER_TYPE="${SERVER_TYPE:-cax21}"
PUBLIC_PHONE="$(val ALETHIA_PUBLIC_PHONE)"
[ -n "$PUBLIC_PHONE" ] || { echo "::error::ALETHIA_PUBLIC_PHONE is required for the production company-information surface."; exit 1; }
# Present is not enough: /imprint published "+359 2 000 0000" because the vault held that
# placeholder and the gate above only asks whether the key is set. Refuse anything that is not an
# international number (+, then 8-15 digits, spaces allowed) and any number ending in six zeros,
# the placeholder's shape and never a real subscriber line. The value is public (it is printed on
# /imprint), but it is still not echoed: the run log is not where it belongs.
PUBLIC_PHONE_DIGITS="$(printf '%s' "$PUBLIC_PHONE" | tr -d ' ')"
if ! [[ "$PUBLIC_PHONE_DIGITS" =~ ^\+[1-9][0-9]{7,14}$ ]] || [[ "$PUBLIC_PHONE_DIGITS" =~ 000000$ ]]; then
  echo "::error::ALETHIA_PUBLIC_PHONE in $ASM_SECRET_ID is not a real international number (or is the +359 2 000 0000 placeholder); /imprint would publish it."
  exit 1
fi
unset PUBLIC_PHONE_DIGITS
# Instance secrets docker-compose.yml references as `${NAME:?…}` (#6803). `emit` writes an absent
# vault key as an empty value, which compose would refuse on the box after the images are built;
# refusing here, and in the preflight through deploy/prod/required-vault-keys.txt, says so first.
# Only presence is checked; no value is printed.
REQ_DB_PASSWORD="$(val ALETHIA_DB_PASSWORD)"
[ -n "$REQ_DB_PASSWORD" ] || { echo "::error::ALETHIA_DB_PASSWORD is required: docker-compose.yml refuses to render without it."; exit 1; }
REQ_APP_DB_PASSWORD="$(val ALETHIA_APP_DB_PASSWORD)"
[ -n "$REQ_APP_DB_PASSWORD" ] || { echo "::error::ALETHIA_APP_DB_PASSWORD is required: docker-compose.yml refuses to render without it."; exit 1; }
REQ_CRED_ENCRYPTION_KEY="$(val ALETHIA_CRED_ENCRYPTION_KEY)"
[ -n "$REQ_CRED_ENCRYPTION_KEY" ] || { echo "::error::ALETHIA_CRED_ENCRYPTION_KEY is required: docker-compose.yml refuses to render without it."; exit 1; }
REQ_OPENFGA_DB_PASSWORD="$(val OPENFGA_DB_PASSWORD)"
[ -n "$REQ_OPENFGA_DB_PASSWORD" ] || { echo "::error::OPENFGA_DB_PASSWORD is required: docker-compose.yml refuses to render without it."; exit 1; }
REQ_STORAGE_ACCESS_KEY_ID="$(val ALETHIA_STORAGE_ACCESS_KEY_ID)"
[ -n "$REQ_STORAGE_ACCESS_KEY_ID" ] || { echo "::error::ALETHIA_STORAGE_ACCESS_KEY_ID is required: docker-compose.yml refuses to render without it."; exit 1; }
REQ_STORAGE_SECRET_ACCESS_KEY="$(val ALETHIA_STORAGE_SECRET_ACCESS_KEY)"
[ -n "$REQ_STORAGE_SECRET_ACCESS_KEY" ] || { echo "::error::ALETHIA_STORAGE_SECRET_ACCESS_KEY is required: docker-compose.yml refuses to render without it."; exit 1; }
# The Cloudflare Access verification the staff app performs (alethialabs-io/web: apps/admin, #7765),
# and the console repeats on the token the staff app forwards to its privacy routes
# (packages/platform/src/access-jwt.ts, #7951).
# With either value empty the admin app admits NOBODY in production, so an absent key is not a
# degraded admin but a locked-out one, and the staff support surface goes with it. Refused here and
# in the preflight, through deploy/prod/required-vault-keys.txt, before any image is built — the
# previous admin keeps serving until the vault holds both. Presence only; no value is printed.
REQ_CF_ACCESS_TEAM_DOMAIN="$(val CF_ACCESS_TEAM_DOMAIN)"
[ -n "$REQ_CF_ACCESS_TEAM_DOMAIN" ] || { echo "::error::CF_ACCESS_TEAM_DOMAIN is required: the staff app (admin) refuses every request in production without it."; exit 1; }
REQ_CF_ACCESS_AUD="$(val CF_ACCESS_AUD)"
[ -n "$REQ_CF_ACCESS_AUD" ] || { echo "::error::CF_ACCESS_AUD is required: the staff app (admin) refuses every request in production without it."; exit 1; }
unset REQ_DB_PASSWORD REQ_APP_DB_PASSWORD REQ_CRED_ENCRYPTION_KEY REQ_OPENFGA_DB_PASSWORD REQ_STORAGE_ACCESS_KEY_ID REQ_STORAGE_SECRET_ACCESS_KEY REQ_CF_ACCESS_TEAM_DOMAIN REQ_CF_ACCESS_AUD
# The hosted GitHub App (#7011). Sign-in no longer asks for the OAuth `repo` scope, so without the
# App no new account can reach a repository. Presence only; no value is printed.
REQ_GITHUB_APP_ID="$(val GITHUB_APP_ID)"
[ -n "$REQ_GITHUB_APP_ID" ] || { echo "::error::GITHUB_APP_ID is required: repository access comes from the GitHub App."; exit 1; }
REQ_GITHUB_APP_SLUG="$(val GITHUB_APP_SLUG)"
[ -n "$REQ_GITHUB_APP_SLUG" ] || { echo "::error::GITHUB_APP_SLUG is required: repository access comes from the GitHub App."; exit 1; }
REQ_GITHUB_APP_CLIENT_ID="$(val GITHUB_APP_CLIENT_ID)"
[ -n "$REQ_GITHUB_APP_CLIENT_ID" ] || { echo "::error::GITHUB_APP_CLIENT_ID is required: repository access comes from the GitHub App."; exit 1; }
REQ_GITHUB_APP_CLIENT_SECRET="$(val GITHUB_APP_CLIENT_SECRET)"
[ -n "$REQ_GITHUB_APP_CLIENT_SECRET" ] || { echo "::error::GITHUB_APP_CLIENT_SECRET is required: repository access comes from the GitHub App."; exit 1; }
REQ_GITHUB_APP_PRIVATE_KEY="$(val GITHUB_APP_PRIVATE_KEY)"
[ -n "$REQ_GITHUB_APP_PRIVATE_KEY" ] || { echo "::error::GITHUB_APP_PRIVATE_KEY is required: repository access comes from the GitHub App."; exit 1; }
REQ_GITHUB_APP_WEBHOOK_SECRET="$(val GITHUB_APP_WEBHOOK_SECRET)"
[ -n "$REQ_GITHUB_APP_WEBHOOK_SECRET" ] || { echo "::error::GITHUB_APP_WEBHOOK_SECRET is required: repository access comes from the GitHub App."; exit 1; }
unset REQ_GITHUB_APP_ID REQ_GITHUB_APP_SLUG REQ_GITHUB_APP_CLIENT_ID REQ_GITHUB_APP_CLIENT_SECRET REQ_GITHUB_APP_PRIVATE_KEY REQ_GITHUB_APP_WEBHOOK_SECRET
# The transport, chosen in the VAULT so switching between SES and an SMTP relay is a vault edit and
# a redeploy, not a PR (infra/email-ses-account/README.md, "Rollback"). Unset means ses: hosted
# production sends from the alethia-email account. Hosted production accepts only ses and smtp;
# `resend` is refused by name (the transport was removed). packages/email throws in hosted mode for
# a named provider without credentials, but SES with only a region would fall back to the AWS
# default chain, which the box does not have, and fail at the first send instead.
#
# Each transport's keys are refused here only when it is selected, so they are NOT in
# deploy/prod/required-vault-keys.txt (that list is unconditional). The preflight job runs the same
# conditional check before any image is built: scripts/ci/check-email-provider-keys.sh.
MAIL_PROVIDER="$(val EMAIL_PROVIDER)"; MAIL_PROVIDER="${MAIL_PROVIDER:-ses}"
EMAIL_PROVIDER_JSON="$json" bash "$(dirname "$0")/check-email-provider-keys.sh"
# The exact SNS topic(s) the console's SES webhook accepts (apps/console/lib/email/ses-events-topic.ts).
# Not a secret. The default is the events topic infra/email-ses-account creates; its checks.tftest.hcl
# pins the same literal. Emitted whichever transport is selected, so the webhook is ready before
# the subscription exists.
# The SALES provider (apps/console/lib/billing/provider/select.ts). The console FAILS CLOSED on it:
# unset or unknown means no provider, and billing goes dark even with Stripe keys present. So it is
# defaulted HERE, to stripe — production's provider until the Paddle go-live switch — and a vault value
# (stripe | paddle) overrides it. Anything else is refused before the .env is written, because a typo
# would silently take billing down on deploy.
SALES_PROVIDER="$(val BILLING_PROVIDER)"; SALES_PROVIDER="${SALES_PROVIDER:-stripe}"
case "$SALES_PROVIDER" in
  stripe|paddle) ;;
  *) echo "::error::BILLING_PROVIDER must be stripe or paddle (got '$SALES_PROVIDER')."; exit 1 ;;
esac
SES_TOPIC_ARNS="$(val ALETHIA_SES_EVENTS_TOPIC_ARNS)"
SES_TOPIC_ARNS="${SES_TOPIC_ARNS:-arn:aws:sns:eu-central-1:604925221417:alethia-ses-events}"
# Release emails: the alethia-email account's contact list and its configuration set (alethialabs-io/ops).
# Fixed, non-secret names, defaulted here so nobody types them into the vault; a vault value overrides.
SES_CONTACT_LIST="$(val ALETHIA_SES_CONTACT_LIST)"; SES_CONTACT_LIST="${SES_CONTACT_LIST:-alethia}"
SES_RELEASES_CONFIG_SET="$(val ALETHIA_SES_RELEASES_CONFIG_SET)"; SES_RELEASES_CONFIG_SET="${SES_RELEASES_CONFIG_SET:-alethia-releases}"

# Sender addresses — vault first, apex fallback. The fallback domain MUST be one the
# provider has verified; a subdomain here is rejected at send time, long after this job
# has reported success. See the note at the emit site below.
AUTH_FROM="$(val AUTH_EMAIL_FROM)"; AUTH_FROM="${AUTH_FROM:-Alethia <no-reply@alethialabs.io>}"
GENERAL_FROM="$(val EMAIL_FROM)"; GENERAL_FROM="${GENERAL_FROM:-Alethia <hello@alethialabs.io>}"

# SSH private key from the vault (never touches the runner env / logs).
mkdir -p ~/.ssh && chmod 700 ~/.ssh
val DEPLOY_SSH_PRIVATE_KEY > ~/.ssh/deploy_key
chmod 600 ~/.ssh/deploy_key

# Assemble .env locally, then scp it to the box. Internal service URLs
# (Postgres/SeaweedFS) come from the compose files, not here.
umask 077
emit() { printf '%s=%s\n' "$1" "$(val "${2:-$1}")"; }
{
  echo "NEXT_PUBLIC_APP_URL=$APP_URL"
  echo "BETTER_AUTH_URL=$APP_URL"
  echo "NEXT_PUBLIC_SITE_URL=$APP_URL"
  echo "NEXT_PUBLIC_LEGAL_URL=$APP_URL"
  # This IS the hosted control plane. Without it deploymentMode() defaults to "self-managed"
  # (lib/billing/config.ts), which hides the feedback widget and exposes self-managed runner /
  # fleet UI to customers. Constant here — the box is always hosted.
  echo "ALETHIA_DEPLOYMENT_MODE=hosted"
  emit ALETHIA_PUBLIC_PHONE
  emit BETTER_AUTH_SECRET
  # Stable Next.js Server Actions encryption key — shared by console/admin/marketing (one
  # .env, one env_file). Unset ⇒ random per build ⇒ "Server Action was not found" skew when
  # a page is open across a deploy. Generated once into the vault by bootstrap-secrets.sh.
  emit NEXT_SERVER_ACTIONS_ENCRYPTION_KEY
  emit CLI_JWT_SECRET
  # Auth brute-force rate-limit kill-switch (default on; set =0 in the vault to disable).
  # Emit so the disable path actually reaches the console.
  emit ALETHIA_AUTH_RATE_LIMIT
  emit ALETHIA_CRED_ENCRYPTION_KEY
  # config_snapshot authenticity HMAC (lib/runners/snapshot-sig.ts). Absent → signing off.
  emit ALETHIA_SNAPSHOT_HMAC_KEY
  # Credential-encryption key id (keyring) for ONLINE key rotation. Defaults to "1" if the
  # vault key is absent (secrets.ts falls back), so this emit is safe even when unset.
  emit ALETHIA_CRED_ENCRYPTION_KID
  # To ROTATE the credential key with no downtime: add the previous active key to the vault as
  # ALETHIA_CRED_ENCRYPTION_KEY_<oldkid>, add an `emit ALETHIA_CRED_ENCRYPTION_KEY_<oldkid>`
  # line here, set the new active key + bump ALETHIA_CRED_ENCRYPTION_KID, deploy, then run
  # `pnpm -C apps/console run db:reencrypt` on the box. Drop the retired key + its emit line once every
  # row has been re-encrypted. See lib/crypto/secrets.ts for the runbook + ordering.
  echo "ALETHIA_DB_USER=alethia"
  echo "ALETHIA_DB_NAME=alethia"
  emit ALETHIA_DB_PASSWORD
  emit ALETHIA_APP_DB_PASSWORD
  emit OPENFGA_DB_PASSWORD
  emit ALETHIA_STORAGE_ACCESS_KEY_ID
  emit ALETHIA_STORAGE_SECRET_ACCESS_KEY
  echo "ALETHIA_STORAGE_AUTO_CREATE_BUCKETS=true"
  emit TUNNEL_TOKEN
  # PostHog — the all-in-one suite (analytics + replay + web vitals). One external project key;
  # host defaults to eu.i.posthog.com. When set, the console runs PostHog (leave Umami unset).
  emit NEXT_PUBLIC_POSTHOG_KEY
  emit NEXT_PUBLIC_POSTHOG_HOST
  # Structured logs → PostHog Logs over OTLP (lib/observability/otel.ts). Unset ⇒ emitted empty
  # ⇒ the logs provider never registers (the pino→OTel bridge stays a no-op). Endpoint is
  # https://eu.i.posthog.com/i/v1/logs; headers carry `Authorization=Bearer <phc_ project key>`.
  emit OTEL_EXPORTER_OTLP_LOGS_ENDPOINT
  emit OTEL_EXPORTER_OTLP_LOGS_HEADERS
  # --- Operability suite (the ~19-PR program). Every one is OFF unless its value is set in the
  # vault: unset ⇒ emitted empty ⇒ the code's gate treats it as disabled (like the AI keys /
  # analytics above). Without these lines the vault vars could never reach the box's .env, so
  # the whole suite would be un-enable-able in prod (the prod-env-emit-gaps trap). ---
  # Generic OTel collector seam and first-party operational controls. Hosted production does
  # not configure the dormant Sentry/GlitchTip adapter.
  emit OTEL_EXPORTER_OTLP_ENDPOINT
  emit OTEL_SERVICE_NAME
  emit ALETHIA_PLATFORM_ALERT_ORG_ID
  emit ALETHIA_LOG_LEVEL
  # Break-glass privileged-recovery surface — DEFAULT-OFF (404 unless ENABLED="true"): the master
  # switch, the operator allowlist (distinct from support staff), the CF-Access proxy secret, and
  # the orphan-clean arm flag (still 501 even when armed). State-surgery's runner arm flag +
  # ALETHIA_CANCEL_GRACE_SECONDS live in the runner's env, not the console .env.
  emit ALETHIA_BREAKGLASS_ENABLED
  emit BREAKGLASS_OPERATORS
  emit BREAKGLASS_ACCESS_PROXY_SECRET
  emit ALETHIA_BREAKGLASS_ORPHAN_CLEAN_ENABLED
  # Reconcile/GC tunables — safe code defaults (converge 5m; log 30d; fleet_actions 90d), set
  # only to override.
  emit ALETHIA_CONVERGE_MIN_AGE_MINUTES
  emit ALETHIA_JOB_LOG_RETENTION_DAYS
  emit ALETHIA_FLEET_ACTION_RETENTION_DAYS
  # Managed runner fleet is OFF by default (no warm Hetzner VMs billed when there
  # are no prod users). A non-"hcloud" value makes the in-app scaler a no-op
  # (getFleetProvider → ManualFleetProvider). Re-enable purely from the vault by
  # setting FLEET_PROVIDER=hcloud in alethia/prod/env — no code change/redeploy-PR needed.
  FLEET_PROVIDER_VAL="$(val FLEET_PROVIDER)"
  echo "FLEET_PROVIDER=${FLEET_PROVIDER_VAL:-manual}"
  echo "HCLOUD_TOKEN=$(val HCLOUD_FLEET_TOKEN)"   # runtime fleet token (not the CP token)
  emit FLEET_POOLS                                 # declarative warm-pool set → seedFleetPoolsFromEnv on boot
  emit HCLOUD_SSH_KEYS
  echo "HCLOUD_SERVER_TYPE=$SERVER_TYPE"
  echo "FLEET_RUNNER_IMAGE_TAG=latest"
  echo "FLEET_RUNNER_SLOTS=1"
  emit ALETHIA_RUNNER_BOOTSTRAP_TOKEN
  emit ALETHIA_CRON_SECRET
  # The public status page (#7148; source and IaC in alethialabs-io/web). The probe token is the bearer
  # status.alethialabs.io's Worker presents to /api/health for one boolean per component — the SAME
  # value the status stack binds as the Worker's STATUS_PROBE_TOKEN. The URL drives every status link
  # (sign-in line, sidebar, support hub, email footer); EMPTY HIDES THEM, so until the page is live
  # the vault leaves it unset and no link points at a host that does not answer.
  emit ALETHIA_STATUS_PROBE_TOKEN
  emit NEXT_PUBLIC_STATUS_URL
  emit RELEASE_API_SECRET
  # Workload-identity OIDC issuer signing key (lib/oidc/issuer.ts) — powers keyless Azure +
  # Alibaba federation. Auto-generated by bootstrap-secrets.sh; served via /api/oidc JWKS.
  emit ALETHIA_OIDC_SIGNING_KEY
  # Second, published-but-not-signing key set ONLY during a rotation (scripts/rotate-oidc-key.sh)
  # so the outgoing key keeps verifying in-flight assertions through the overlap. Empty otherwise.
  emit ALETHIA_OIDC_SIGNING_KEY_PREVIOUS
  # Signs the evidence receipt (packages/core/verify, SigningKeyFromEnv). Auto-generated by
  # bootstrap-secrets.sh. Absent, signing degrades SILENTLY: the apply still succeeds and
  # still attaches a receipt, but with algorithm:"none" — evidence that proves nothing.
  emit ALETHIA_RECEIPT_SIGNING_KEY
  # Evidence receipt Rekor anchoring (#885, lib/evidence/receipt-anchor.ts). The anchor key
  # (ECDSA-P256) is auto-generated by bootstrap-secrets.sh; the flag/URL/log-key are set in
  # the vault by the operator to enable + point at a log. All empty ⇒ anchoring stays off.
  emit ALETHIA_REKOR_ANCHOR_ENABLED
  emit ALETHIA_REKOR_URL
  emit ALETHIA_REKOR_LOG_PUBLIC_KEY
  emit ALETHIA_RECEIPT_ANCHOR_KEY
  emit GITHUB_CLIENT_ID
  emit GITHUB_CLIENT_SECRET
  # The hosted GitHub App, "Alethia Cloud" (apps/console/lib/git/github-app/credentials.ts, #7011).
  # Repository access comes from its installations, so all six are required (gated above). The
  # private key is stored with its line breaks written as `\n` and is written that way, on one
  # line, so the .env stays one KEY=value per line; parseAppPrivateKey turns them back. A key stored
  # with real line breaks is folded to `\n` here rather than breaking the file.
  emit GITHUB_APP_ID
  emit GITHUB_APP_SLUG
  emit GITHUB_APP_CLIENT_ID
  emit GITHUB_APP_CLIENT_SECRET
  GH_APP_KEY="$(val GITHUB_APP_PRIVATE_KEY)"
  printf 'GITHUB_APP_PRIVATE_KEY=%s\n' "${GH_APP_KEY//$'\n'/\\n}"
  unset GH_APP_KEY
  emit GITHUB_APP_WEBHOOK_SECRET
  emit GOOGLE_CLIENT_ID
  emit GOOGLE_CLIENT_SECRET
  # GitLab + Bitbucket go through the genericOAuth plugin; without these the
  # plugin isn't mounted and /api/auth/sign-in/oauth2 404s. Names match what
  # lib/config/auth.ts reads (GitLab = APPLICATION_ID, Bitbucket = KEY).
  emit GITLAB_APPLICATION_ID
  emit GITLAB_SECRET
  emit BITBUCKET_KEY
  emit BITBUCKET_SECRET
  # AWS is KEYLESS and issuer-direct (like GCP/Azure/Alibaba): the customer's IAM role trusts the
  # Alethia OIDC issuer (an IAM OIDC provider), so the console + runner federate straight in via
  # AssumeRoleWithWebIdentity with a minted assertion — no platform AWS account, no static key,
  # nothing to emit. Availability tracks the OIDC issuer (cloud-connect-setup.ts). Only AWS_REGION
  # is set (the SDK wants a default region for the global STS call).
  echo "AWS_REGION=us-east-1"
  # Azure is KEYLESS + customer-side (like GCP/AWS/Alibaba): the customer creates a
  # user-assigned managed identity in their own subscription (its client id stored per
  # connection), and the console + runner authenticate AS it via a minted OIDC assertion —
  # no platform Entra app, no tenant/secret, NOTHING to emit. Availability tracks the OIDC
  # issuer (cloud-connect-setup.ts).
  # Alibaba is KEYLESS + ACCOUNT-FREE: the console assumes the customer RAM role via
  # AssumeRoleWithOIDC with a minted assertion (issuer above) — Alethia holds no Alibaba
  # account / AccessKey, so nothing is emitted; availability tracks the OIDC issuer.
  # GCP needs NO separate secret either — the customer WIF pool trusts the Alethia issuer
  # directly, so the console/runner mint a subject token (audience alethia-gcp-wif). Availability
  # tracks the OIDC issuer (cloud-connect-setup.ts).
  # AI: direct-to-provider (no Vercel AI Gateway). OPENAI_API_KEY is only used for openai/*
  # model overrides (emit tolerates empty). The paid AI tiers (Plus/Max) stay dark until
  # STRIPE_PRICE_AI_* below are set.
  #
  # ⚠️ A KEY IS NO LONGER ENOUGH (#2373). isAiConfigured() FAILS CLOSED until each provider
  # in use also has its DPA, transfer mechanism, retention and no-training commitment
  # recorded — a prompt carries the customer's infrastructure and code, and it does not
  # leave the system until what happens to it is written down. These MUST be emitted: the
  # list is hard-coded, so a variable missing from it never reaches prod and the assistant
  # would be dark with no vault value able to turn it on.
  #
  # The values are PUBLISHED on /ai-transparency, so a placeholder in the vault becomes a
  # false public statement.
  emit ANTHROPIC_API_KEY
  emit OPENAI_API_KEY
  emit ALETHIA_AI_ANTHROPIC_DPA
  emit ALETHIA_AI_ANTHROPIC_TRANSFER
  emit ALETHIA_AI_ANTHROPIC_RETENTION
  emit ALETHIA_AI_ANTHROPIC_NO_TRAINING
  emit ALETHIA_AI_OPENAI_DPA
  emit ALETHIA_AI_OPENAI_TRANSFER
  emit ALETHIA_AI_OPENAI_RETENTION
  emit ALETHIA_AI_OPENAI_NO_TRAINING
  # The free-AI kill switch and the free tier's platform-wide daily ceiling (apps/console/lib/abuse/,
  # docs/ops/incident-response-runbook.md §7.2). Written ONLY when the vault holds a non-empty value,
  # so an absent key stays absent from the box's .env and the console's own default applies: not
  # paused, and the ceiling in lib/abuse/limits.ts. (An empty value also reads as the default today —
  # isFreeAiSwitchedOff and parseAbuseLimitOverride both ignore it — but absent does not depend on
  # that staying true.) Optional, so NOT in deploy/prod/required-vault-keys.txt.
  [ -z "$(val ALETHIA_FREE_AI_PAUSED)" ] || emit ALETHIA_FREE_AI_PAUSED
  [ -z "$(val ALETHIA_FREE_AI_GLOBAL_DAILY_CREDITS)" ] || emit ALETHIA_FREE_AI_GLOBAL_DAILY_CREDITS
  emit STRIPE_SECRET_KEY
  emit STRIPE_WEBHOOK_SECRET
  emit NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY
  emit STRIPE_PRICE_PRO
  # Metered (usage-based) prices for managed-runner minutes — without these the usage is
  # metered but never charged through Stripe (lib/billing/config.ts meterPriceIdForPlan).
  emit STRIPE_PRICE_METER_PRO
  emit STRIPE_PRICE_METER_ENTERPRISE
  # Standalone AI subscription prices — unset ⇒ AI Plus/Max stay dark (AI Free needs none).
  emit STRIPE_PRICE_AI_PLUS
  emit STRIPE_PRICE_AI_MAX
  # Stripe Tax toggle — emit so the vault can flip automatic_tax on WITHOUT editing this
  # workflow. Unset ⇒ emitted empty ⇒ isStripeTaxEnabled() false (lib/billing/config.ts),
  # so tax stays off. Set STRIPE_TAX_ENABLED=true in the vault ONLY after the Stripe
  # account's Tax origin + registrations are configured, else Checkout errors on session create.
  emit STRIPE_TAX_ENABLED
  # Direct (Alethia-as-seller) card checkout (apps/console/lib/billing/provider/direct-card.ts). It FAILS
  # CLOSED: unset or empty ⇒ emitted empty ⇒ every live card sale is refused. Neither was emitted before
  # the paid go-live PR, so a vault value never reached the box. Not secrets. The go-live order is
  # docs/releases/paid-golive-2027.md: NRA_ESHOP_NUMBER (= LEGAL_ENTITY.eShopRegistrationNumber) and
  # STRIPE_TAX_ENABLED=true first, STRIPE_CARD_CHECKOUT=1 last. Even with all three set, no live sale
  # runs before the first sale day: DIRECT_SALE_OPENS_ON (YYYY-MM-DD, Sofia), and when it is unset or
  # empty the code's default, 2027-01-02. A malformed value refuses every live sale. The marketing
  # container reads the same .env, so the pricing page can follow the same key.
  emit NRA_ESHOP_NUMBER
  emit STRIPE_CARD_CHECKOUT
  emit DIRECT_SALE_OPENS_ON
  # The sales provider, validated above (defaults to stripe). Existing subscriptions keep following
  # their own row's provider whatever this says.
  echo "BILLING_PROVIDER=$SALES_PROVIDER"
  # Paddle Billing (merchant of record). Emitted empty until the vault holds them; an empty
  # PADDLE_API_KEY means Paddle is not configured (lib/billing/paddle/config.ts). When set, the key
  # prefix, PADDLE_ENVIRONMENT and the client token must agree or the console refuses the config.
  emit PADDLE_ENVIRONMENT
  emit PADDLE_API_KEY
  emit PADDLE_WEBHOOK_SECRET
  emit NEXT_PUBLIC_PADDLE_CLIENT_TOKEN
  emit PADDLE_PRICE_PRO
  emit PADDLE_PRICE_AI_PLUS
  emit PADDLE_PRICE_AI_MAX
  emit PADDLE_PRODUCT_RUNNER_MINUTES
  emit PADDLE_PRODUCT_AI_CREDITS
  # 1 turns on the Paddle overage sweeper (lib/billing/paddle/overage-sweeper.ts); empty = off.
  emit ALETHIA_PADDLE_OVERAGE_SWEEP
  # 1 turns on the daily Paddle transaction-mirror backfill (lib/billing/events/backfill.ts); empty = off.
  emit ALETHIA_PADDLE_TRANSACTION_BACKFILL
  # Transactional email: the vault-selected transport (ses unless the vault says smtp; validated
  # above). Both transports' keys are emitted so the two stay one vault edit apart. The SES ones
  # are the alethia-email account's (infra/email-ses-account); the SMTP ones are empty unless the
  # vault holds a relay, which the app ignores under EMAIL_PROVIDER=ses.
  echo "EMAIL_PROVIDER=$MAIL_PROVIDER"
  emit ALETHIA_SES_REGION
  emit ALETHIA_SES_ACCESS_KEY_ID
  emit ALETHIA_SES_SECRET_ACCESS_KEY
  emit ALETHIA_SES_AUTH_CONFIG_SET
  emit ALETHIA_SES_GENERAL_CONFIG_SET
  emit SMTP_HOST
  emit SMTP_PORT
  emit SMTP_USER
  emit SMTP_PASS
  emit SMTP_SECURE
  echo "ALETHIA_SES_EVENTS_TOPIC_ARNS=$SES_TOPIC_ARNS"
  # Support: staff Slack ping on a new case/reply (lib/support/slack-notify.ts). Unset → no-op.
  emit SUPPORT_SLACK_WEBHOOK_URL
  # Inbound support mail (MAIL-L3 #7250; contract apps/console/lib/support/inbound/env.ts): support@
  # → SES receiving → S3 + SNS → /api/webhooks/support-inbound. The four non-secret values come from
  # alethialabs-io/ops `tofu output support_inbound`; the key pair is alethia-support-inbound-reader's,
  # minted outside tofu (ops infra/email-ses-account/README.md step 11). OPTIONAL, deliberately not in
  # required-vault-keys.txt: emitted empty until the vault holds all six, and the console treats an
  # empty or partial set as "not configured" (the route answers 503, the sweep does nothing).
  emit ALETHIA_SUPPORT_INBOUND_TOPIC_ARNS
  emit ALETHIA_SUPPORT_INBOUND_BUCKET
  emit ALETHIA_SUPPORT_INBOUND_PREFIX
  emit ALETHIA_SUPPORT_INBOUND_REGION
  emit ALETHIA_SUPPORT_INBOUND_ACCESS_KEY_ID
  emit ALETHIA_SUPPORT_INBOUND_SECRET_ACCESS_KEY
  # Admin staff dashboard @ admin.alethialabs.io (source in the private alethialabs-io/web
  # repo; it runs on this box from this .env): the staff allowlist, the Cloudflare Access team
  # domain + application AUD the app verifies the Access token against (both empty ⇒ admin
  # admits nobody in production), and the console URL its case deep-links target.
  # COMPOSE_PROFILES activates the profiled `admin` service on the box (docker compose reads it
  # from this .env).
  emit SUPPORT_STAFF_EMAILS
  emit CF_ACCESS_TEAM_DOMAIN
  emit CF_ACCESS_AUD
  echo "NEXT_PUBLIC_CONSOLE_URL=$APP_URL"
  echo "COMPOSE_PROFILES=admin"
  # Platform-operator plane (Enterprise onboarding, the staff app's /orgs → console internal
  # routes). The dedicated provisioning bearer is [auto] (bootstrap-secrets.sh, NOT the cron
  # secret); the operator + system-user are the maintainer's own account (const, not
  # secrets); the Stripe Product for enterprise line items comes from the vault ([ext]).
  emit PLATFORM_PROVISION_SECRET
  echo "PLATFORM_ADMIN_EMAILS=borislav@alethialabs.io"
  echo "PLATFORM_SYSTEM_USER_EMAIL=borislav@alethialabs.io"
  # The public contact-sales form (#8257): the marketing page the confirmation link opens. A constant,
  # not a secret; unset, the console's intake answers 503 (lib/enterprise-plan/README.md).
  echo "ENTERPRISE_LEAD_CONFIRM_URL=https://alethialabs.io/contact/sales/confirm"
  # Its Turnstile widget (hostname alethialabs.io, action contact-sales): the console verifies with the
  # secret, the marketing page renders with the site key (both containers read this .env). OPTIONAL,
  # deliberately not in required-vault-keys.txt: until the widget exists both are emitted empty, the
  # secret falls back to TURNSTILE_SECRET_KEY, and with neither the intake answers 503 while the form
  # says it is not taking requests and points at sales@.
  emit CONTACT_SALES_TURNSTILE_SECRET_KEY
  emit CONTACT_SALES_TURNSTILE_SITE_KEY
  emit STRIPE_ENTERPRISE_PRODUCT_ID
  # The published egress addresses of audit-stream delivery (EDN-E8; apps/console/lib/validations/
  # audit-stream.ts `readEgressIps`), served at /api/meta/egress-ips. OPTIONAL, deliberately not in
  # required-vault-keys.txt: emitted empty until a set is published, and empty means the endpoint
  # answers `published: false`.
  emit ALETHIA_EGRESS_IPS
  # Release emails (one email per official release, through SES). The list is the SES contact list
  # (list `alethia`, topic `releases`); sends go through its own configuration set. Both names are
  # defaulted above. The console's account-dialog switch and the marketing site's double-opt-in box
  # both read the contact list and reuse the ALETHIA_SES_* sender key above; the marketing site also
  # signs its confirmation links with the token secret ([auto], bootstrap-secrets.sh). The secret is
  # OPTIONAL, deliberately not in required-vault-keys.txt: emitted empty until the vault holds it, and
  # then the marketing box says sign-ups are not working.
  echo "ALETHIA_SES_CONTACT_LIST=$SES_CONTACT_LIST"
  echo "ALETHIA_SES_RELEASES_CONFIG_SET=$SES_RELEASES_CONFIG_SET"
  emit RELEASE_EMAILS_TOKEN_SECRET
  # SENDER ADDRESSES COME FROM THE VAULT. They used to be hardcoded here, on two
  # SUBDOMAINS (no-reply@auth. and hello@mail.), and that silently broke every send:
  # the provider of the day (Resend, since removed) verified each domain SEPARATELY, so
  # mail from an unverified subdomain was rejected at the provider, after the deploy
  # reported success.
  #
  # Hardcoding them here also meant the vault's own AUTH_EMAIL_FROM / EMAIL_FROM were dead
  # values that DISAGREED with what shipped (no-reply@ vs hello@) — two sources of truth,
  # one of them inert and neither obviously so.
  #
  # Vault-driven with an apex fallback (the same `${X:-default}` shape this job already
  # uses for PUBLIC_APP_URL and HCLOUD_SERVER_TYPE). The alethia-email SES identity is the
  # apex (infra/email-ses-account/identity.tf), so the apex fallback is a verified sender.
  echo "AUTH_EMAIL_FROM=$AUTH_FROM"
  echo "EMAIL_FROM=$GENERAL_FROM"
  echo "ALETHIA_IMAGE_TAG=$IMAGE_TAG"
  # No ALETHIA_ADMIN_IMAGE_TAG, ALETHIA_MARKETING_IMAGE_TAG or ALETHIA_BLOG_IMAGE_TAG here: this
  # repo builds none of those images (admin left in #7944, marketing and blog in #7969). Each tag
  # is whatever alethialabs-io/web last shipped, read from the box (see the REMOTE block below).
} > env.deploy

SSHOPTS="-i $HOME/.ssh/deploy_key -o StrictHostKeyChecking=accept-new"
# Free disk FIRST — the box can fill so completely that even scp'ing the few-KB
# .env fails ("write remote: Failure"). Prune all UNUSED images + build cache
# over ssh before anything writes to the box (running images are protected;
# rollback re-pulls from GHCR). Must run before the scp below.
ssh $SSHOPTS "root@${HOST}" 'df -h /; docker image prune -af || true; docker builder prune -af || true; df -h /'

# WHAT IS LIVE BEFORE THE SWAP (#8213). The three image tags this deploy can change, read from the
# box's current .env before anything replaces it, go out as step outputs. If the post-deploy smoke
# fails, the `rollback` job (scripts/ci/deploy-console-rollback.sh) puts them back. Only a sha is
# recorded; anything else (no .env yet on a first deploy, an unreadable box) records nothing, and
# the rollback then says there is nothing known-good to return to rather than guessing.
previous_tags="$(ssh $SSHOPTS "root@${HOST}" \
  'grep -E "^(ALETHIA_IMAGE_TAG|ALETHIA_MARKETING_IMAGE_TAG|ALETHIA_BLOG_IMAGE_TAG)=[0-9a-f]{7,40}\$" /opt/alethia/.env 2>/dev/null' || true)"
for key in ALETHIA_IMAGE_TAG ALETHIA_MARKETING_IMAGE_TAG ALETHIA_BLOG_IMAGE_TAG; do
  prev="$(printf '%s\n' "$previous_tags" | sed -n "s/^${key}=//p" | head -n1)"
  out="$(printf '%s' "$key" | sed 's/^ALETHIA_/previous_/' | tr 'A-Z' 'a-z')"
  if [[ "$prev" =~ ^[0-9a-f]{7,40}$ ]]; then
    echo "before the swap: ${key}=${prev}"
    [ -z "${GITHUB_OUTPUT:-}" ] || echo "${out}=${prev}" >> "$GITHUB_OUTPUT"
  else
    echo "::warning::before the swap: no ${key} could be read from the box; a failed smoke cannot roll it back"
  fi
done

scp $SSHOPTS env.deploy "root@${HOST}:/opt/alethia/.env.new"
rm -f env.deploy

# Registry login for the pull, with THIS job's short-lived token (GHCR_PULL_TOKEN, the job's
# github.token with packages:read). Needed once an image is private: the staff app's image is,
# since it moved to the private alethialabs-io/web repo. The token goes over ssh's STDIN, never
# into an argument or a log line, and the box is logged out again when this script exits for any
# reason, so no registry credential outlives the deploy on the box. Public images pull as before.
if [ -n "${GHCR_PULL_TOKEN:-}" ]; then
  printf '%s' "$GHCR_PULL_TOKEN" | ssh $SSHOPTS "root@${HOST}" 'docker login ghcr.io -u github-actions --password-stdin >/dev/null'
  trap 'ssh $SSHOPTS "root@${HOST}" "docker logout ghcr.io >/dev/null 2>&1" || true' EXIT
fi

# On the box: checkout the built SHA, swap in .env, render s3.json from the
# same storage creds (checkout -f resets that tracked file), compose up behind
# the tunnel. `bash -s` gets IMAGE_TAG + the apps build verdict from the ssh env.
ssh $SSHOPTS "root@${HOST}" "IMAGE_TAG='${IMAGE_TAG}' APPS_BUILT='${APPS_BUILT}' bash -s" <<'REMOTE'
set -euo pipefail
cd /opt/alethia
git fetch origin main
git checkout -f "$IMAGE_TAG"
mv -f .env.new .env
# admin.image.env is untracked and written only by alethialabs-io/web's deploy: one
# line, ALETHIA_ADMIN_IMAGE_TAG=<that repo's sha>. It is the ONLY source of admin's tag,
# because this repo no longer builds that image. The file is required: .env above starts
# the `admin` profile, and without a tag compose would pull `admin:unset` and fail half-way
# through `up`, so refuse here, before any container changes, with the fix named.
# Anything else in the file refuses too, so the file can set admin's tag and nothing else.
if [ ! -f admin.image.env ]; then
  echo "::error::/opt/alethia/admin.image.env is missing, so admin has no image tag. Run the \"Deploy admin\" workflow in alethialabs-io/web (it writes the file), then re-run this deploy." >&2
  exit 1
fi
admin_line="$(grep -E '^ALETHIA_ADMIN_IMAGE_TAG=[0-9a-f]{7,40}$' admin.image.env || true)"
if [ "$(grep -cv '^[[:space:]]*$' admin.image.env)" != 1 ] || [ -z "$admin_line" ]; then
  echo "admin.image.env must hold exactly one line ALETHIA_ADMIN_IMAGE_TAG=<sha>; refusing to deploy" >&2
  exit 1
fi
grep -v '^ALETHIA_ADMIN_IMAGE_TAG=' .env > .env.admin-tag && mv -f .env.admin-tag .env
echo "$admin_line" >> .env
echo "admin image tag from admin.image.env: ${admin_line#*=}"
# marketing.image.env and blog.image.env: the same contract as admin.image.env, for the two
# public-site services alethialabs-io/web builds and deploys (#7969). Each is untracked, written only
# by that repo's deploy, one line <KEY>=<that repo's sha>, and REQUIRED: this repo no longer builds
# either image, so there is no tag to fall back to, and compose would pull `<svc>:unset` and fail
# half-way through `up`. Absent or malformed, the deploy refuses here, before any container changes.
web_image_tag() {
  local svc="$1" key="$2" file="$1.image.env" line
  if [ ! -f "$file" ]; then
    echo "::error::/opt/alethia/$file is missing, so $svc has no image tag. Run the deploy in alethialabs-io/web (it writes the file), then re-run this deploy." >&2
    exit 1
  fi
  line="$(grep -E "^${key}=[0-9a-f]{7,40}\$" "$file" || true)"
  if [ "$(grep -cv '^[[:space:]]*$' "$file")" != 1 ] || [ -z "$line" ]; then
    echo "$file must hold exactly one line ${key}=<sha>; refusing to deploy" >&2
    exit 1
  fi
  grep -v "^${key}=" .env > ".env.${svc}-tag" && mv -f ".env.${svc}-tag" .env
  echo "$line" >> .env
  echo "$svc image tag from $file: ${line#*=}"
}
web_image_tag marketing ALETHIA_MARKETING_IMAGE_TAG
web_image_tag blog ALETHIA_BLOG_IMAGE_TAG
AK="$(grep -m1 '^ALETHIA_STORAGE_ACCESS_KEY_ID=' .env | cut -d= -f2-)"
SK="$(grep -m1 '^ALETHIA_STORAGE_SECRET_ACCESS_KEY=' .env | cut -d= -f2-)"
cat > deploy/seaweedfs/s3.json <<JSON
{ "identities": [ { "name": "alethia", "credentials": [ { "accessKey": "${AK}", "secretKey": "${SK}" } ], "actions": ["Admin", "Read", "Write", "List", "Tagging"] } ] }
JSON
cf="-f docker-compose.yml -f deploy/prod/docker-compose.prod.yml -f deploy/prod/docker-compose.tunnel.yml"
# Reclaim disk BEFORE pulling: the box accumulates one sha-tagged image set per
# deploy, and the old `docker image prune -f` (dangling-only, post-pull) never freed
# them → the disk fills and `compose pull` dies with "no space left on device".
# `-af` drops ALL unused images; images backing running containers are protected, so
# this is safe (rollback re-pulls from GHCR). Build cache too (the box never builds).
echo "disk before prune:"; df -h / 2>/dev/null || true
docker image prune -af || true
docker builder prune -af || true
echo "disk after prune:"; df -h / 2>/dev/null || true
docker compose $cf pull
# If `up` fails, the culprit is almost always the one-shot `migrate` service (the app is
# gated on it via depends_on: service_completed_successfully). compose only prints an opaque
# "didn't complete successfully", so dump the migrate container's logs + service status
# BEFORE exiting — makes the real Postgres error visible in the GitHub Actions log (no SSH).
if ! docker compose $cf up -d --remove-orphans; then
  echo "::group::migrate logs (deploy failed)"
  docker logs alethia-migrate-1 --tail 200 2>&1 || true
  echo "::endgroup::"
  echo "::group::compose ps"
  docker compose $cf ps || true
  echo "::endgroup::"
  exit 1
fi
# A SHA tag is only a registry label. Read provenance from the running app container so a
# stale image tagged as this commit cannot turn the production deploy green (#2746). An
# apps build must name this exact SHA. A runner-only release legitimately retags the older,
# code-equivalent console image; `retag-unchanged` already diff-gated that source commit.
app_id="$(docker compose $cf ps -q app)"
deployed_commit="$(docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$app_id" \
  | sed -n 's/^ALETHIA_SOURCE_COMMIT=//p' | head -n1)"
if [ -z "$deployed_commit" ]; then
  echo "::error::Running console carries no ALETHIA_SOURCE_COMMIT provenance."
  exit 1
fi
if [ "$APPS_BUILT" = true ] && [ "$deployed_commit" != "$IMAGE_TAG" ]; then
  echo "::error::Running console provenance '${deployed_commit:-missing}' does not match promoted SHA '$IMAGE_TAG'."
  exit 1
fi
echo "✓ running console carries ALETHIA_SOURCE_COMMIT=$deployed_commit (apps rebuilt: $APPS_BUILT)"
# `git checkout` replaces tracked files atomically. Caddy bind-mounts one
# tracked file, so its existing mount can stay attached to the old inode
# even though /opt/alethia now shows the new routes. Compose cannot detect
# bind-mounted content changes and otherwise reports the container as
# "Running". Recreate it on every release so routing changes take effect.
docker compose $cf up -d --force-recreate --no-deps caddy
docker compose $cf exec -T caddy caddy validate --config /etc/caddy/Caddyfile
# ...and then RESTART CLOUDFLARED, because the recreate above just invalidated it.
#
# `--no-deps` is what makes the line above safe to run on its own, and it is also why the
# tunnel breaks: cloudflared proxies to `http://caddy:80` BY SERVICE NAME over the compose
# network, and it is already running by this point (the `up -d` above started it). Force-
# recreating caddy destroys that container and creates a new one with a NEW IP, while
# cloudflared keeps its pooled connections pointed at the address that no longer exists.
# Cloudflare's edge then has no origin and every request to alethialabs.io is a 502.
#
# That is not hypothetical: the #2747 promotion deployed at 06:27:08Z on 2026-08-26 and
# took the marketing site down. `caddy validate` passed, every container reported Started,
# the job went green, and the site had been 502 for minutes before anyone looked.
#
# Restarting cloudflared re-resolves the service name. It costs ~1s and is a no-op for
# correctness when caddy did not actually change.
docker compose $cf restart cloudflared
docker image prune -f
REMOTE

# WHICH MARKETING BUILD IS LIVE NOW, for the smoke's `marketing-build-id` check. Marketing serves
# alethialabs-io/web's sha (marketing.image.env), never this deploy's, so the tag the box's .env
# actually holds goes out as the step output `marketing_image_tag`, and deploy-console.yml hands it
# to the smoke. Only the one key's sha is read, never the .env itself. An unreadable or malformed
# value writes NO output, and the smoke then reports the check as not asserted, with its reason.
marketing_tag="$(ssh $SSHOPTS "root@${HOST}" \
  'sed -n "s/^ALETHIA_MARKETING_IMAGE_TAG=\([0-9a-f]\{7,40\}\)\$/\1/p" /opt/alethia/.env | head -n1' || true)"
if [[ "$marketing_tag" =~ ^[0-9a-f]{7,40}$ ]]; then
  echo "marketing is serving image tag $marketing_tag"
  [ -z "${GITHUB_OUTPUT:-}" ] || echo "marketing_image_tag=$marketing_tag" >> "$GITHUB_OUTPUT"
else
  echo "::warning::could not read ALETHIA_MARKETING_IMAGE_TAG back from the box; the smoke will not assert the marketing build"
fi

# DID THE SITE COME BACK? Nothing above answers that.
#
# Everything this job asserted up to here is about the box: images pulled, containers
# Started, and a Caddyfile whose SYNTAX is valid. None of it touches the path a visitor
# actually takes — edge → cloudflared → caddy → app — which is exactly the path the
# cloudflared/caddy ordering above used to break. A deploy that cannot tell a serving site
# from a dead one is not reporting on the deploy.
#
# Polled rather than probed once: containers legitimately take a few seconds to accept
# connections, so a single immediate curl would be flaky in the other direction. Ten
# attempts over ~100s is far longer than a healthy start and far shorter than a human
# noticing.
echo "Verifying ${APP_URL} actually serves..."
# `served` is the verdict and `last` is the evidence, deliberately two variables. Folding
# them into one (reset the code to 000 before each retry, then test it at the end) reports
# 000 for every failure — and 000 (nothing answered) points somewhere completely different
# from 502 (the edge answered, the origin did not). Losing that distinction in the one
# message an operator reads at 3am would repeat this incident's actual problem: an output
# that is technically emitted and tells you nothing.
served=0
last=000
for attempt in $(seq 1 10); do
  last="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 15 "$APP_URL/" || echo 000)"
  case "$last" in
    2*|3*) served=1; echo "✓ ${APP_URL} returned $last after ${attempt} attempt(s)"; break ;;
  esac
  echo "  attempt ${attempt}/10: HTTP ${last} — retrying in 10s"
  sleep 10
done
if [ "$served" -ne 1 ]; then
  echo "::error::Deploy finished but ${APP_URL} never served a 2xx/3xx (last HTTP ${last}). The"
  echo "::error::containers are up — suspect the tunnel: cloudflared holding a stale caddy address."
  echo "::group::compose ps"
  # The -f list is spelled out rather than reusing `$cf`: that variable is assigned inside
  # the <<'REMOTE' heredoc, which is QUOTED, so it exists only on the box and would expand
  # to empty here — leaving a `docker compose ps` that reads the base file alone and
  # cheerfully reports on the wrong set of services.
  ssh $SSHOPTS "root@${HOST}" 'cd /opt/alethia && docker compose \
    -f docker-compose.yml \
    -f deploy/prod/docker-compose.prod.yml \
    -f deploy/prod/docker-compose.tunnel.yml ps' || true
  echo "::endgroup::"
  exit 1
fi
