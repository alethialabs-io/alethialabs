# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# BYOC A1.1 — loud invariant assertions on the e2e-nightly role: a mis-scoped trust, a detached
# boundary, a lost region lock, or a runaway budget is reported on every plan.
#
# A `check` block WARNS; it does not fail the plan or the apply — `tofu plan` still exits 0 with the
# assertion's message printed above it. So these are a LOUD REPORT, not a gate: they are how a
# regression announces itself to somebody reading the plan, and they cannot stop one being applied.
# The two chart-template checks say the same thing; this header used to
# claim the opposite, which mattered because a reader concluded a wildcarded subject was UNAPPLIABLE
# (#4394). If a property here must be un-appliable rather than merely noisy, it needs a real
# mechanism — a `precondition` on the resource, or a plan-JSON assertion in CI.

# ── Trust is ref-bound, never wildcarded ─────────────────────────────────────
check "e2e_trust_is_ref_bound" {
  assert {
    condition = alltrue([
      for s in local.e2e_subs :
      can(regex("^repo:[^:*]+/[^:*]+:(ref:refs/heads/[^:*]+|environment:[^:*]+)$", s))
    ])
    error_message = "e2e OIDC subject must be an EXACT repo:<owner>/<repo>:ref:refs/heads/<branch> (or :environment:<env>) with no '*' wildcard — got ${jsonencode(local.e2e_subs)}."
  }
}

check "e2e_trust_uses_string_equals_and_aud" {
  assert {
    # The rendered trust must pin the AWS STS audience and match the sub with StringEquals
    # (an exact match), never StringLike.
    condition = alltrue([
      strcontains(data.aws_iam_policy_document.e2e_nightly_trust.json, "sts.amazonaws.com"),
      strcontains(data.aws_iam_policy_document.e2e_nightly_trust.json, "token.actions.githubusercontent.com:sub"),
      !strcontains(data.aws_iam_policy_document.e2e_nightly_trust.json, "StringLike"),
    ])
    error_message = "e2e trust must pin aud=sts.amazonaws.com and match the sub with StringEquals (no StringLike)."
  }
}

# ── The permissions boundary is attached ─────────────────────────────────────
check "e2e_boundary_attached" {
  assert {
    condition     = aws_iam_role.e2e_nightly.permissions_boundary == aws_iam_policy.e2e_boundary.arn
    error_message = "e2e-nightly role must have the alethia-e2e-nightly-boundary permissions boundary attached."
  }
}

# ── IAM entities are path-scoped under /alethia-e2e/ ─────────────────────────
check "e2e_entities_path_scoped" {
  assert {
    condition = alltrue([
      aws_iam_role.e2e_nightly.path == "/alethia-e2e/",
      aws_iam_policy.e2e_boundary.path == "/alethia-e2e/",
    ])
    error_message = "e2e IAM role + boundary policy must be path-scoped under /alethia-e2e/."
  }
}

# ── The region lock + prod-resource isolation are present in the boundary ─────
check "e2e_boundary_region_locked" {
  assert {
    condition = alltrue([
      strcontains(data.aws_iam_policy_document.e2e_boundary.json, "aws:RequestedRegion"),
      strcontains(data.aws_iam_policy_document.e2e_boundary.json, "StringNotEquals"),
    ])
    error_message = "e2e boundary must deny actions outside e2e_region via an aws:RequestedRegion StringNotEquals condition."
  }
}

check "e2e_boundary_isolates_prod" {
  assert {
    condition = alltrue([
      # Guard against vacuity: strcontains(x, "") is always true, so an empty protected name
      # would pass AND degrade the deny ARN to a no-op — assert both names are non-empty first.
      var.state_bucket_name != "",
      var.prod_env_secret_name != "",
      strcontains(data.aws_iam_policy_document.e2e_boundary.json, var.state_bucket_name),
      strcontains(data.aws_iam_policy_document.e2e_boundary.json, var.prod_env_secret_name),
      strcontains(data.aws_iam_policy_document.e2e_boundary.json, "DenyTamperWithGuardrails"),
    ])
    error_message = "e2e boundary must deny access to the (non-empty) prod state bucket + prod secret and deny self-tamper on /alethia-e2e/."
  }
}

# ── The escalation guardrails are all present (regression tripwire) ───────────
check "e2e_boundary_escalation_guards_present" {
  assert {
    condition = alltrue([
      strcontains(data.aws_iam_policy_document.e2e_boundary.json, "DenyRoleHop"),
      strcontains(data.aws_iam_policy_document.e2e_boundary.json, "DenyAdminPolicyAttach"),
      strcontains(data.aws_iam_policy_document.e2e_boundary.json, "DenyOrgAndAccount"),
      strcontains(data.aws_iam_policy_document.e2e_boundary.json, "DenyProdTofuState"),
    ])
    error_message = "e2e boundary must keep the escalation guardrails (DenyRoleHop / DenyAdminPolicyAttach / DenyOrgAndAccount / DenyProdTofuState) — a regression that drops one must fail loudly."
  }
}

# ── The identity policy also carries the region lock (defence in depth) ───────
check "e2e_policy_region_locked" {
  assert {
    condition     = strcontains(data.aws_iam_policy_document.e2e_nightly.json, "aws:RequestedRegion")
    error_message = "e2e identity policy must also carry the region-deny (defence in depth)."
  }
}

# ── e2e_region is never a prod region ────────────────────────────────────────
check "e2e_region_not_prod" {
  assert {
    condition     = !contains(["eu-central-1", "eu-west-1"], var.e2e_region)
    error_message = "e2e_region must not be a prod region (eu-central-1 / eu-west-1)."
  }
}

# ── The cost guard exists and is sanely bounded ──────────────────────────────
check "e2e_budget_is_cost_capped" {
  assert {
    condition = alltrue([
      aws_budgets_budget.e2e_nightly.budget_type == "COST",
      aws_budgets_budget.e2e_nightly.time_unit == "MONTHLY",
      tonumber(aws_budgets_budget.e2e_nightly.limit_amount) > 0,
      tonumber(aws_budgets_budget.e2e_nightly.limit_amount) <= 500,
    ])
    error_message = "e2e budget must be a MONTHLY COST budget with a 0 < limit <= 500 USD cap."
  }
}

check "e2e_budget_publishes_to_sns" {
  assert {
    condition     = strcontains(data.aws_iam_policy_document.e2e_budget_topic.json, "budgets.amazonaws.com")
    error_message = "the e2e budget SNS topic policy must allow budgets.amazonaws.com to publish."
  }
}

# ── The deploy reader's trust: exact subjects, and the CLI one is actually there ──
# `alethia-deploy-reader` is the only role whose trust diverges from the shared `deployer_trust`,
# and the reason it diverges (the `cli-release` environment) is a subject reachable from a TAG
# push. Two ways that can rot silently: the exact sub could be relaxed into a `refs/tags/cli-v*`
# wildcard, or the grant could be dropped and every CLI release would go back to publishing no
# metadata with nothing red. Assert both directions.
check "deploy_reader_trust_is_exact_and_unwildcarded" {
  assert {
    condition = alltrue([
      for s in local.deploy_reader_subs :
      can(regex("^repo:[^:*]+/[^:*]+:(ref:refs/heads/[^:*]+|environment:[^:*]+)$", s))
    ])
    error_message = "alethia-deploy-reader OIDC subjects must be EXACT repo:<owner>/<repo>:ref:refs/heads/<branch> or :environment:<env> with no '*' wildcard - a tag ref is trusted through the cli-release ENVIRONMENT, never through a ref pattern - got ${jsonencode(local.deploy_reader_subs)}."
  }
}

check "deploy_reader_trust_uses_string_equals_and_aud" {
  assert {
    condition = alltrue([
      strcontains(data.aws_iam_policy_document.deploy_reader_trust.json, "sts.amazonaws.com"),
      strcontains(data.aws_iam_policy_document.deploy_reader_trust.json, "token.actions.githubusercontent.com:sub"),
      !strcontains(data.aws_iam_policy_document.deploy_reader_trust.json, "StringLike"),
    ])
    error_message = "alethia-deploy-reader trust must pin aud=sts.amazonaws.com and match the sub with StringEquals (no StringLike)."
  }
}

check "deploy_reader_trusts_the_cli_release_environment" {
  assert {
    condition = alltrue([
      # Non-vacuity: strcontains(x, "") is always true, so an empty environment name would pass
      # this AND produce a sub no release job can ever present.
      var.cli_release_environment != "",
      strcontains(data.aws_iam_policy_document.deploy_reader_trust.json, local.cli_release_sub),
    ])
    error_message = "alethia-deploy-reader must trust ${local.cli_release_sub} - without it the cli-v* release job cannot read RELEASE_API_SECRET and the console silently stops learning about new CLI versions."
  }
}

# ── The tag-reachable subject reaches the READER only ─────────────────────────
# The state/ECR/ECS roles share `deployer_trust`. If the cli-release sub ever lands in the SHARED
# document, "can push a cli-v* tag" becomes "can write prod tofu state, push the runner image and
# roll the fleet service" - the exact widening this design was chosen to avoid.
check "cli_release_sub_does_not_reach_the_write_roles" {
  assert {
    condition     = !strcontains(data.aws_iam_policy_document.deployer_trust.json, local.cli_release_sub)
    error_message = "the ${local.cli_release_sub} subject must NOT be in the shared deployer_trust - it would widen alethia-cp-deployer (state + secret write) and alethia-runner-release-deployer (ECR + ECS) to anyone who can push a cli-v* tag."
  }
}

# ── The spend reporter's trust: one exact environment subject per repo, and nothing shared ──────────────
# Its grant includes reading the prod secret, so its trust is the thing to keep honest. Two ways it
# can rot: the subject relaxed (a wildcard, a StringLike, a dropped aud), or the role moved onto the
# shared `deployer_trust`, which every workflow on main can present.
check "spend_reporter_trust_is_one_exact_environment_sub" {
  assert {
    condition = alltrue(concat(
      [for sub in local.spend_reporter_subs : can(regex("^repo:[^:*]+/[^:*]+:environment:[^:*]+$", sub))],
      [for sub in local.spend_reporter_subs : strcontains(data.aws_iam_policy_document.spend_reporter_trust.json, sub)],
      [
        length(local.spend_reporter_subs) > 0,
        strcontains(data.aws_iam_policy_document.spend_reporter_trust.json, "sts.amazonaws.com"),
        !strcontains(data.aws_iam_policy_document.spend_reporter_trust.json, "StringLike"),
        !strcontains(data.aws_iam_policy_document.spend_reporter_trust.json, ":ref:refs/"),
      ],
    ))
    error_message = "alethia-spend-reporter must trust exactly ${jsonencode(local.spend_reporter_subs)} (StringEquals, aud=sts.amazonaws.com) and no ref subject."
  }
}

check "spend_reporter_sub_does_not_reach_other_roles" {
  assert {
    condition = alltrue(flatten([for sub in local.spend_reporter_subs : [
      !strcontains(data.aws_iam_policy_document.deployer_trust.json, sub),
      !strcontains(data.aws_iam_policy_document.deploy_reader_trust.json, sub),
      !strcontains(data.aws_iam_policy_document.e2e_nightly_trust.json, sub),
    ]]))
    error_message = "the ${jsonencode(local.spend_reporter_subs)} subjects must reach alethia-spend-reporter ONLY - it is a read-only report identity."
  }
}

check "spend_reporter_policy_is_read_only" {
  assert {
    condition = alltrue([
      for a in flatten([for st in jsondecode(data.aws_iam_policy_document.spend_reporter.json).Statement : flatten([st.Action])]) :
      contains(["ce:GetCostAndUsage", "ce:GetCostForecast", "tag:GetResources", "secretsmanager:GetSecretValue"], a)
    ])
    error_message = "alethia-spend-reporter may hold only ce:GetCostAndUsage, ce:GetCostForecast, tag:GetResources and secretsmanager:GetSecretValue."
  }
}

# ── The E2E assertion broker trust (#4226): exact, additive, and absent unless asked for ──────────
# Three ways it can rot silently, one assertion each. (1) The broker statement could be relaxed —
# a StringLike, a dropped aud, or a sub that is not the contract's. (2) Enabling it could REPLACE
# the GitHub statement instead of adding to it; a gcp-e2e apply has already dropped a dispatch trust
# that way. (3) With the issuer unset, a statement could still render and trust nothing in particular.
check "e2e_broker_trust_is_exact" {
  assert {
    condition = !local.broker_enabled || alltrue([
      strcontains(data.aws_iam_policy_document.e2e_nightly_trust.json, "E2EBrokerAssertion"),
      strcontains(data.aws_iam_policy_document.e2e_nightly_trust.json, "${local.broker_issuer_host}:aud"),
      strcontains(data.aws_iam_policy_document.e2e_nightly_trust.json, "${local.broker_issuer_host}:sub"),
      local.broker_audience == "sts.amazonaws.com",
      local.broker_subject != "" && !strcontains(local.broker_subject, "*"),
      !strcontains(data.aws_iam_policy_document.e2e_nightly_trust.json, "StringLike"),
    ])
    error_message = "the e2e broker trust must pin ${local.broker_issuer_host}:aud = sts.amazonaws.com and ${local.broker_issuer_host}:sub = '${local.broker_subject}' (exact, from packages/workload-identity/src/broker.ts) with StringEquals, never StringLike."
  }
}

check "e2e_broker_trust_is_additive" {
  assert {
    # The GitHub statement and its exact subjects survive whether or not the broker is trusted.
    condition = alltrue(concat(
      [strcontains(data.aws_iam_policy_document.e2e_nightly_trust.json, "GithubOIDCNightly")],
      [for s in local.e2e_subs : strcontains(data.aws_iam_policy_document.e2e_nightly_trust.json, s)],
    ))
    error_message = "enabling the e2e broker trust must ADD a statement, never replace GithubOIDCNightly — every subject in ${jsonencode(local.e2e_subs)} must still be trusted."
  }
}

# The trust names the provider by a BUILT ARN so the enabling plan can be read (e2e-broker.tf). This
# is what keeps that string honest: it is compared with the resource's real `arn`. On the enabling
# plan the right side is unknown, so this one reports at APPLY; on every plan after it, at plan.
check "e2e_broker_provider_arn_matches" {
  assert {
    condition     = !local.broker_enabled || aws_iam_openid_connect_provider.e2e_broker[0].arn == local.broker_provider_arn
    error_message = "the e2e broker trust names ${local.broker_provider_arn}, but the broker OIDC provider's ARN is different — the trust would federate a provider that does not exist."
  }
}

check "e2e_broker_trust_absent_when_unset" {
  assert {
    condition = local.broker_enabled || alltrue([
      !strcontains(data.aws_iam_policy_document.e2e_nightly_trust.json, "E2EBrokerAssertion"),
      length(aws_iam_openid_connect_provider.e2e_broker) == 0,
    ])
    error_message = "with e2e_broker_issuer_url unset there must be no E2EBrokerAssertion statement and no broker OIDC provider."
  }
}

# ── The web repo's staff-app deploy: trusted by the reader, and by nothing that can write ──
check "deploy_reader_trusts_the_web_deploy_environment" {
  assert {
    condition     = strcontains(data.aws_iam_policy_document.deploy_reader_trust.json, local.web_deploy_sub)
    error_message = "alethia-deploy-reader must trust ${local.web_deploy_sub} - without it the staff app cannot deploy from alethialabs-io/web."
  }
}

check "web_deploy_sub_does_not_reach_the_write_roles" {
  assert {
    condition     = !strcontains(data.aws_iam_policy_document.deployer_trust.json, local.web_deploy_sub)
    error_message = "the ${local.web_deploy_sub} subject must NOT be in the shared deployer_trust - a second repo must never reach alethia-cp-deployer (state + secret write) or alethia-runner-release-deployer (ECR + ECS)."
  }
}
