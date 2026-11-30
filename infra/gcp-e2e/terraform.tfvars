# COMMITTED ON PURPOSE — the same treatment as infra/aws-oidc/terraform.tfvars (#3105), applied
# here because this stack is where the defect was first MEASURED (#3108).
#
# `e2e_github_environment` defaults to "", and that default is not neutral: it drops the
# `assertion.sub` disjunct from the WIF attribute condition, narrowing the trust to ref-only. The
# scheduled nightly (which federates by ref on `main`) keeps working, so nothing looks broken —
# while every `workflow_dispatch` from `dev` dies at *Configure GCP credentials*. That has already
# happened once, from an apply that passed project_id and billing_account_id and nothing else.
#
# The value is public: `e2e-dev` is a GitHub environment name, and it is safe ONLY because that
# environment has a single deployment-branch policy (`dev`). It ADDS a subject; it never replaces
# the ref.
#
# e2e_monthly_budget_usd is absent: its default of 100 is the ceiling the stack is planned with.

e2e_github_environment = "e2e-dev"

# ---- The project and its billing account (moved 2026-11-30) ----
# Alethia's DEDICATED e2e GCP project (organization borislav-org), linked to the "Alethia Billing"
# account. It holds this stack and the e2e runs and nothing else. The founder ruled on 2026-11-30
# that every cloud runs in an Alethia-owned account, in a project of its own for e2e. The former e2e
# project's billing account is closed, so nothing can be provisioned there any more.
#
# These two used to be kept out of this file and passed with -var. They are committed now for the
# same reason as the two values around them: a bare apply reads ONLY this file, so a value that
# lives elsewhere is a value the next operator can get wrong, and the wrong project here means broad
# IAM minted into it. Neither value is a credential. The project number (used by
# E2E_GCP_WIF_PROVIDER and the budget filter) is 966267209884.
project_id         = "alethia-labs-e2e"
billing_account_id = "0165DA-17F144-CD91F1"

# ---- E2E assertion broker trust (#4226) ----
# The broker's origin, chosen by the maintainer on 2026-09-23: the Cloudflare custom domain that
# infra/e2e-issuer binds to the Worker. It must equal that stack's `hostname` byte for byte, and
# `node scripts/ci/check-e2e-issuer-health.mjs --static` (ci.yml, the always-run `Authz / open-core
# guards` job — no path filter) fails the PR that lets the copies
# drift. Committed here, never passed with -var at apply time: the next bare apply would read the old
# value and rewrite or REMOVE the trust.
#
# Any apply of this stack creates the broker trust, so it must come after the issuer serves at this
# origin (infra/e2e-issuer/README.md). It does: `node scripts/ci/check-e2e-issuer-health.mjs
# --expected-url https://e2e-issuer.alethialabs.io` passed every check on 2026-11-30, before the
# move to the new project was planned. Re-run it before applying; if it fails, set this back to null
# in a reviewed PR rather than with -var. See docs/testing/e2e-federation-apply-runbook.md.
e2e_broker_issuer_url = "https://e2e-issuer.alethialabs.io"
