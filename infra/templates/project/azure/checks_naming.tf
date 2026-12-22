# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# NAMING-002 — derived Azure resource names that must fit a hard API cap.
# Split out of checks.tf so each feature owns its file (IaC rule: one file per component).
# Add new naming derivations for THIS feature here; never append to checks.tf.

locals {
  # ── Key Vault: the tightest name limit on the whole Azure surface, 3-24 characters ──
  #
  # The readable form is "<project_name>-<environment>-kv", and it has NO length budget. The e2e
  # nightly renders:
  #
  #   alethia-nl  -  30829641000-1  -  kv    =  27 characters
  #      10              13            3
  #
  # which Azure refuses at PLAN time, before a single resource is created:
  #
  #   Error: "name" may only contain alphanumeric characters and dashes and must be between 3-24
  #   chars  (modules/key-vault/main.tf line 7)
  #
  # No fixture tuning fixes this. A GitHub run id is 11 digits today and only grows, so the
  # environment alone is 13 characters and the suffix is 3 — leaving 8 for the project name, which
  # no realistic customer name fits. And Key Vault is not optional: it is where the Azure secrets
  # live, and checks.tf requires a vault_uri whenever AKS is up.
  #
  # A `check` block for exactly this already existed and did nothing, because `check` only ever
  # WARNS — the plan still failed on azurerm's own validation. That is the #1716 lesson repeated on
  # another cloud: a name with no headroom has to be solved by CONSTRUCTION, not by assertion.
  #
  # So derive it defensively, the same way gcp/checks_naming.tf derives gke_node_pool_name: keep the
  # readable form whenever it fits, and otherwise fall back to a deterministic truncate-plus-digest.
  # Digesting the FULL name rather than the truncated stem is what stops two environments sharing a
  # prefix from colliding on one vault — silent truncation without a digest would be worse than the
  # bug, because two environments would race for the same vault and quietly share secrets.
  #
  # ── …and a name must not be REUSED across a destroy and a redeploy (the second defect) ──
  #
  # Key Vault names are GLOBALLY unique, and deleting a vault only SOFT-deletes it: the name stays
  # reserved for the retention window (7 days here, the minimum; modules/key-vault/main.tf). The
  # name used to be a pure function of project_name + environment, so destroying an environment and
  # deploying it again inside that window asked Azure for the very name it was still holding, and
  # the deploy failed at `module.key_vault.azurerm_key_vault.this` — "Error: creating Key Vault".
  # Found live on prod 2026-12-21 (an RG-scoped Azure connection, job 2e36b4ce).
  #
  # Neither way out of the soft-deleted state is open in general:
  #   * PURGE needs Microsoft.KeyVault/locations/deletedVaults/purge/action, a SUBSCRIPTION-scope
  #     action. A resource-group-scoped connection does not hold it and must not (its role is
  #     infra/connector/azure/permissions.json, "the role reaches nothing outside the group"), and
  #     purge protection — on by default — forbids it even for an identity that does.
  #   * RECOVER (azurerm's recover_soft_deleted_key_vaults, used in the subscription mode) brings
  #     the OLD vault back with its old secrets, and the next step then fails creating secrets that
  #     already exist. A redeploy must start from a fresh vault, not resurrect the previous one.
  #
  # So the name carries a suffix that lives exactly as long as the deployment: `random_string.
  # key_vault_suffix` (key-vault.tf) is kept in state, so every apply of one deployment renders the
  # same name, and a destroy removes it from state with everything else, so the next deploy draws a
  # new one and never asks for a name Azure is still holding.
  #
  # The budget is 24 = stem (at most 18) + "-" + 5 random characters. The stem is the readable
  # "<project_name>-<environment>-kv" when that fits 18, else 10 + "-" + a 7-hex digest of the
  # full name. 36^5 ≈ 6e7 suffixes on top of a digest that already separates environments.
  #
  # EXISTING VAULTS KEEP THEIR NAMES. A vault's name is ForceNew, and replacing the store holding
  # an environment's secrets on upgrade is not acceptable, so modules/key-vault ignores changes to
  # `name`: a vault already in state keeps the name it was created with (the old suffix-less form),
  # and only a vault being CREATED takes this one. The upgrade plan adds the random_string and
  # changes nothing else.
  #
  # Trailing dashes are stripped with a regex rather than `trimsuffix` so a truncation landing on
  # "--" cannot leave one behind: Azure also rejects a name ending in a dash.
  azure_key_vault_name_max        = 24
  azure_key_vault_name_suffix_len = 5
  azure_key_vault_name_stem_max   = local.azure_key_vault_name_max - 1 - local.azure_key_vault_name_suffix_len
  azure_key_vault_name_full       = "${var.project_name}-${var.environment}-kv"
  azure_key_vault_name_stem = (
    length(local.azure_key_vault_name_full) <= local.azure_key_vault_name_stem_max
    ? local.azure_key_vault_name_full
    : format(
      "%s-%s",
      replace(substr(local.azure_key_vault_name_full, 0, 10), "/-+$/", ""),
      substr(sha256(local.azure_key_vault_name_full), 0, 7),
    )
  )
  azure_key_vault_name     = "${local.azure_key_vault_name_stem}-${random_string.key_vault_suffix.result}"
  azure_key_vault_name_len = length(local.azure_key_vault_name_stem) + 1 + local.azure_key_vault_name_suffix_len

  ##############################################################################
  # The rest of the Azure surface (#1886)
  #
  # The Key Vault above is the one that FIRED. Auditing it turned up six more names with the
  # identical defect — composed from project_name + environment with no budget against a documented
  # cap. None of them fires on today's inputs, which is the only reason they are still here: every
  # one of these modules is opt-in (`create_storage_account`, `provision_acr`, `create_cosmos_db`,
  # `create_service_bus`, `create_azure_cache`, `azure_waf_enabled`), so they are exercised on the
  # Sunday full bar rather than the nightly floor — the same blind spot that hid #1884 for months.
  #
  # Every one of them is composed INSIDE its module. The readable form reproduced below is the
  # module's, byte for byte, and that matters more than it looks: this file's neighbour, locals.tf,
  # used to carry a parallel set of naming locals asserting a DIFFERENT convention
  # ("cosmos-<location_short>-<environment>-<project_name>") which nothing read. Adopting that form
  # here would have renamed — and therefore REPLACED — every Cosmos account, namespace, cache and
  # registry in existence. Those dead locals are deleted in the same change; these are the live ones.
  #
  # Caps are quoted from Microsoft's own naming rules
  # (learn.microsoft.com/azure/azure-resource-manager/management/resource-name-rules) except where
  # noted.
  ##############################################################################

  # ── Resource group: 1-90 characters ──
  #
  # Found by the tests rather than by the audit: an input long enough to overflow the four roomy
  # names below made azurerm reject the RESOURCE GROUP first, with
  #
  #   Error: "name" may not exceed 90 characters in length
  #
  # `rg-<project_name>-<environment>` in main.tf had no budget either, and it is the most
  # consequential name on the surface — every other Azure resource here is created inside it, so an
  # overflow does not fail one offer, it fails the entire deploy before anything exists.
  #
  # Renders 27 today, so there is a great deal of headroom. It is derived anyway: headroom is what
  # every one of these had until it did not.
  azure_resource_group_name_max  = 90
  azure_resource_group_name_full = "rg-${var.project_name}-${var.environment}"
  azure_resource_group_name = (
    length(local.azure_resource_group_name_full) <= local.azure_resource_group_name_max
    ? local.azure_resource_group_name_full
    : format(
      "%s-%s",
      replace(substr(local.azure_resource_group_name_full, 0, 82), "/-+$/", ""),
      substr(sha256(local.azure_resource_group_name_full), 0, 7),
    )
  )

  # ── Storage account: 3-24 characters, LOWERCASE LETTERS AND NUMBERS ONLY ──
  #
  # The tightest name on the Azure surface after the Key Vault, and tighter than anything #1886
  # listed. The e2e nightly renders:
  #
  #   alethianl  +  308293490951  +  st   =  23 characters
  #      9              12            2
  #
  # ONE character below the cap. A GitHub run id is 11 digits today; the next digit breaks this.
  #
  # Two shape fixes ride along, and both are no-ops for every account that can exist today:
  #
  #   * the strip widens from `-` to every non-alphanumeric. Azure permits nothing else here, so an
  #     account whose name needed a wider strip could never have been created.
  #   * `lower()` is applied. Uppercase is likewise invalid, so this cannot rename a live account —
  #     but it does stop a project_name like "AlethiaNL" from producing a name Azure refuses.
  #
  # The fallback joins with NO separator, unlike every other derivation here: a hyphen is not a legal
  # character in a storage account name. 16 + 8 hex = exactly 24, and hex is [0-9a-f], so the result
  # satisfies the alphabet by construction.
  azure_storage_account_name_max  = 24
  azure_storage_account_name_full = lower(replace("${var.project_name}${var.environment}st", "/[^a-zA-Z0-9]/", ""))
  azure_storage_account_name = (
    length(local.azure_storage_account_name_full) <= local.azure_storage_account_name_max
    ? local.azure_storage_account_name_full
    : format(
      "%s%s",
      substr(local.azure_storage_account_name_full, 0, 16),
      substr(sha256(local.azure_storage_account_name_full), 0, 8),
    )
  )

  # ── Container registry: 5-50 characters, alphanumerics ──
  #
  # Renders 24 today ("acr" + 9 + 12), so there is real headroom — but it is the same composition
  # with the same absent budget, and ACR is not optional for a customer using the native registry.
  #
  # `lower()` is deliberately NOT applied here, unlike the storage account: Azure permits uppercase
  # in a registry name, so lowercasing could rename a registry that legitimately exists. Only the
  # strip is widened, which cannot.
  azure_acr_name_max  = 50
  azure_acr_name_full = replace("acr${var.project_name}${var.environment}", "/[^a-zA-Z0-9]/", "")
  azure_acr_name = (
    length(local.azure_acr_name_full) <= local.azure_acr_name_max
    ? local.azure_acr_name_full
    : format(
      "%s%s",
      substr(local.azure_acr_name_full, 0, 42),
      substr(sha256(local.azure_acr_name_full), 0, 8),
    )
  )

  # ── Cosmos DB account: 3-44 characters, lowercase letters, numbers and hyphens ──
  #
  # Renders 31 today. Microsoft also requires the name to start with a lowercase letter or number,
  # which the readable form inherits from project_name — asserted below rather than silently fixed,
  # because normalising the first character would rename a live account.
  azure_cosmos_account_name_max  = 44
  azure_cosmos_account_name_full = "${var.project_name}-${var.environment}-cosmos"
  azure_cosmos_account_name = (
    length(local.azure_cosmos_account_name_full) <= local.azure_cosmos_account_name_max
    ? local.azure_cosmos_account_name_full
    : format(
      "%s-%s",
      replace(substr(local.azure_cosmos_account_name_full, 0, 36), "/-+$/", ""),
      substr(sha256(local.azure_cosmos_account_name_full), 0, 7),
    )
  )

  # The Service Bus SUBSCRIPTION is deliberately ABSENT from this file, and that absence is recorded
  # rather than left silent (#2100). Every name budgeted here is a fixed offset off ONE stem —
  # "<environment>-<project_name>" — which is what makes a single stem guard cover them all. A
  # subscription's name is not: it is derived from the subscription's ENDPOINT, in
  # packages/core/cloud/azure_provider.go (serviceBusSubscriptionName), so no arithmetic over the
  # stem can bound it. Its constraint is enforced where it is derived, by a Go test asserting
  # azurerm's own regex. Adding a row here would suggest this file covers it, which it cannot.
  #
  # ── Service Bus namespace: 6-50 characters, alphanumerics and hyphens ──
  #
  # Renders 27 today. Must start with a letter and end with a letter or number; the "sb-" prefix
  # satisfies the first by construction, and the fallback's trailing digest satisfies the second.
  azure_service_bus_name_max  = 50
  azure_service_bus_name_full = "sb-${var.project_name}-${var.environment}"
  azure_service_bus_name = (
    length(local.azure_service_bus_name_full) <= local.azure_service_bus_name_max
    ? local.azure_service_bus_name_full
    : format(
      "%s-%s",
      replace(substr(local.azure_service_bus_name_full, 0, 42), "/-+$/", ""),
      substr(sha256(local.azure_service_bus_name_full), 0, 7),
    )
  )

  # ── Azure Managed Redis: 1-60 characters ──
  #
  # NOT the 63 that Microsoft's naming-rules table gives for Microsoft.Cache/Redis. That entry
  # describes Azure Cache for Redis, which is RETIRING and which Azure now refuses to create — this
  # template moved the cache kind to `azurerm_managed_redis` (Microsoft.Cache/redisEnterprise), and
  # the ARM schema for that type states the constraint as a pattern rather than a range:
  #
  #   ^(?=.{1,60}$)[A-Za-z0-9]+(-[A-Za-z0-9]+)*$
  #
  # which is 60, not 63, and additionally forbids a leading hyphen, a trailing hyphen and any run of
  # two consecutive hyphens. Budgeting against the retired resource's 63 would have been wrong by
  # three characters in the dangerous direction.
  #
  # Renders 30 today.
  azure_cache_name_max  = 60
  azure_cache_name_full = "${var.project_name}-${var.environment}-redis"
  azure_cache_name = (
    length(local.azure_cache_name_full) <= local.azure_cache_name_max
    ? local.azure_cache_name_full
    : format(
      "%s-%s",
      replace(substr(local.azure_cache_name_full, 0, 52), "/-+$/", ""),
      substr(sha256(local.azure_cache_name_full), 0, 7),
    )
  )

  # ── WAF policy: 80 characters, ADOPTED not quoted ──
  #
  # Microsoft's naming-rules table does not list
  # Microsoft.Network/ApplicationGatewayWebApplicationFirewallPolicies at all. It lists the sibling
  # `applicationGateways` — same provider, same resource-group scope, and the resource this policy
  # attaches to — at 1-80, and `frontdoorWebApplicationFirewallPolicies` at 1-128. 80 is taken from
  # the tighter of the two.
  #
  # Recorded as adopted rather than quoted because that is what it is. The cost of being wrong is
  # bounded and one-directional: the name renders 28 today, so the fallback is unreachable in
  # practice, and if the real cap turns out to be higher this only forgoes readability above 80.
  azure_waf_policy_name_max  = 80
  azure_waf_policy_name_full = "${var.project_name}-${var.environment}-waf"
  azure_waf_policy_name = (
    length(local.azure_waf_policy_name_full) <= local.azure_waf_policy_name_max
    ? local.azure_waf_policy_name_full
    : format(
      "%s-%s",
      replace(substr(local.azure_waf_policy_name_full, 0, 72), "/-+$/", ""),
      substr(sha256(local.azure_waf_policy_name_full), 0, 7),
    )
  )

  # ── Application Gateway: 1-80 characters ──
  #
  # Arrived HERE rather than in locals.tf, and the route is worth recording. The Application
  # Gateway lane wrote this beside `aks_name` in the root locals block; #1886 then established that
  # every other name in that block was DEAD and stating a convention the template does not use, and
  # deleted the lot. `app_gateway_name` is not dead — `application-gateway.tf` reads it twice — so
  # it belongs where the live derivations and their budgets are, which is here.
  #
  # The PUBLIC IP is the binding constraint, not the gateway. `application-gateway.tf` names it
  # "${local.app_gateway_name}-pip", so the budget is 80 minus that four-character suffix. Deriving
  # against 76 means the suffixed name cannot overflow either, which the caller would otherwise have
  # to remember — the exact class of off-by-a-suffix the NAMING checks exist to remove.
  azure_app_gateway_name_max  = 76
  azure_app_gateway_name_full = "agw-${local.location_short}-${var.environment}-${var.project_name}"
  azure_app_gateway_name = (
    length(local.azure_app_gateway_name_full) <= local.azure_app_gateway_name_max
    ? local.azure_app_gateway_name_full
    : format(
      "%s-%s",
      replace(substr(local.azure_app_gateway_name_full, 0, 68), "/-+$/", ""),
      substr(sha256(local.azure_app_gateway_name_full), 0, 7),
    )
  )

  # ── AKS node resource group: 80 characters — and AZURE derives it, not OpenTofu (#1921) ──
  #
  # This is the one name in the #1886/#1905 length-budget class that no guard in this repo could
  # ever have caught, and the reason is structural rather than an oversight: until this block
  # existed, the string was never present in the configuration at all.
  # `modules/aks/main.tf` set every AKS argument EXCEPT `node_resource_group`, so Azure auto-derived
  # the resource group that holds the agent pool, VMSS, NICs and load balancers as
  #
  #   MC_<resource_group>_<cluster_name>_<location>
  #
  # server-side. The sweep that budgeted the other eight names on this surface reads the template;
  # a name only Azure computes is invisible to it, and to any `check` block, and to `tofu test`.
  # It surfaced the only way it could — as a 400 from the ARM control plane, 489 seconds into
  # `tofu apply`, with the cluster half-created (e2e nightly run 30882660761):
  #
  #   creating Kubernetes Cluster ...: 400 InvalidParameter: "The length of the node resource group
  #   name is too long. The maximum length is 80 and the length of the value provided is 82."
  #
  #   MC_ rg-alethia-nl-30882660761-1 _ aks-gwc-30882660761-1-alethia-nl _ germanywestcentral
  #    3  +           27            +1+              32               +1+        18          = 82
  #
  # Note what the composition does: it concatenates TWO names that each already carry their own
  # budget — the resource group (90) and the cluster — and adds the region. Both can be at their
  # own limits and legal, and the pair still overflows a THIRD, tighter cap. A per-name budget
  # cannot see that; only deriving the composed name can.
  #
  # So the fix is the same one the class demands everywhere else: by CONSTRUCTION, at the root,
  # where both halves are in scope. A `check` block was never an option here — `check` only ever
  # warns, so it would have printed the overflow and then let the apply fail exactly as it did.
  #
  # 80, not the 90 the resource-group naming rules give, because AKS enforces its own cap on this
  # one — quoted above from ARM's own refusal, which is the most authoritative source there is.
  #
  # BACKWARD-COMPATIBLE BY CONSTRUCTION, and here that matters more than anywhere else in this
  # file: `node_resource_group` is ForceNew, so a value that differs from what a live cluster
  # already carries REPLACES THE CLUSTER. The readable form therefore reproduces Azure's own
  # auto-derivation byte for byte, which makes setting it explicitly a no-op for every cluster that
  # exists today. The fallback can only trigger above 80 — precisely where Azure refuses to create
  # the cluster at all, so no cluster that could be replaced can be sitting in that range.
  #
  # Uniqueness: a resource group name is unique within a subscription. The readable form already
  # contains both the parent resource group and the cluster name, so two clusters in one
  # subscription cannot collide; the fallback digests the FULL name rather than the truncated stem,
  # so two clusters sharing a 72-character prefix cannot either. Sharing a node resource group
  # would be worse than the overflow — the second apply would adopt the first cluster's VMSS.
  #
  # The strip before the digest covers `-`, `_` and `.`: the separator here is `_`, so a truncation
  # landing on one would otherwise produce a doubled `__`, and Azure rejects a resource group name
  # ending in a period.
  #
  # In the resource-group mode (scope.tf) the cluster sits in the customer's group, so the readable
  # form names THAT group — still Azure's own derivation, so it is what Azure would have picked. It is
  # read from the variable, not the data source, so it stays known at plan.
  azure_aks_node_resource_group_max  = 80
  azure_aks_parent_resource_group    = local.resource_group_scoped ? var.existing_resource_group_name : local.azure_resource_group_name
  azure_aks_node_resource_group_full = "MC_${local.azure_aks_parent_resource_group}_${local.aks_name}_${var.location}"
  azure_aks_node_resource_group = (
    length(local.azure_aks_node_resource_group_full) <= local.azure_aks_node_resource_group_max
    ? local.azure_aks_node_resource_group_full
    : format(
      "%s_%s",
      replace(substr(local.azure_aks_node_resource_group_full, 0, 72), "/[-_.]+$/", ""),
      substr(sha256(local.azure_aks_node_resource_group_full), 0, 7),
    )
  )
}

# Asserts the OUTPUT, and both forms: the gateway itself and the "-pip" the public IP appends. A
# check on the gateway alone would pass at 78 characters and leave the public IP failing at 82.
check "app_gateway_name_within_limit" {
  assert {
    condition     = length(local.azure_app_gateway_name) >= 1 && length(local.azure_app_gateway_name) <= local.azure_app_gateway_name_max
    error_message = "NAMING-002: the derived Application Gateway name '${local.azure_app_gateway_name}' is ${length(local.azure_app_gateway_name)} chars, outside the 1-${local.azure_app_gateway_name_max} budget. The truncate-plus-digest fallback in checks_naming.tf is wrong."
  }

  assert {
    condition     = length("${local.azure_app_gateway_name}-pip") <= 80
    error_message = "NAMING-002: the Application Gateway's public IP name '${local.azure_app_gateway_name}-pip' is ${length("${local.azure_app_gateway_name}-pip")} chars, over Azure's 80-character cap. The gateway budget must leave room for the suffix."
  }
}

# The derivation is only worth anything if it actually lands inside the cap. This asserts the OUTPUT,
# not the input — the old check asserted the input and let the plan fail anyway.
#
# Unlike NAMING-001 on gcp there is no terraform_data precondition here, and that is deliberate: this
# name can no longer overflow by construction, so a precondition could only fire on a bug in the
# arithmetic above. checks_naming.tftest.hcl is the right place to catch that, and it does — it runs
# on every PR under mocked providers, where a precondition would need a plan against real Azure.
check "key_vault_name_within_limit" {
  assert {
    condition     = local.azure_key_vault_name_len >= 3 && local.azure_key_vault_name_len <= local.azure_key_vault_name_max
    error_message = "NAMING-002: the derived Key Vault name '${local.azure_key_vault_name_stem}-<suffix>' is ${local.azure_key_vault_name_len} chars, outside Azure's 3-${local.azure_key_vault_name_max} range. The stem budget or the truncate-plus-digest fallback in checks_naming.tf is wrong."
  }
}

# The remaining six, same reasoning: assert the OUTPUT of each derivation. Each one can no longer
# overflow by construction, so these fire only on an arithmetic regression in the lines above —
# which is exactly what checks_naming.tftest.hcl exists to catch on every PR, and what these state
# in the plan output of a real deploy.

check "resource_group_name_within_limit" {
  assert {
    condition     = length(local.azure_resource_group_name) >= 1 && length(local.azure_resource_group_name) <= local.azure_resource_group_name_max
    error_message = "NAMING-002: the derived resource group name '${local.azure_resource_group_name}' is ${length(local.azure_resource_group_name)} chars, over Azure's ${local.azure_resource_group_name_max}-character cap. Nothing in this template can be created without the resource group."
  }

  # Azure permits a wide alphabet here but rejects a name ending in a period.
  assert {
    condition     = !endswith(local.azure_resource_group_name, ".")
    error_message = "NAMING-002: the derived resource group name '${local.azure_resource_group_name}' must not end with a period."
  }
}

check "storage_account_name_within_limit" {
  assert {
    condition     = length(local.azure_storage_account_name) >= 3 && length(local.azure_storage_account_name) <= local.azure_storage_account_name_max
    error_message = "NAMING-002: the derived storage account name '${local.azure_storage_account_name}' is ${length(local.azure_storage_account_name)} chars, outside Azure's 3-${local.azure_storage_account_name_max} range."
  }

  # Storage accounts permit lowercase letters and numbers and nothing else — no hyphens, no
  # uppercase. The derivation lowercases and strips, so this fires only if that stopped working.
  assert {
    condition     = can(regex("^[a-z0-9]+$", local.azure_storage_account_name))
    error_message = "NAMING-002: the derived storage account name '${local.azure_storage_account_name}' must contain only lowercase letters and numbers."
  }
}

check "acr_name_within_limit" {
  assert {
    condition     = length(local.azure_acr_name) >= 5 && length(local.azure_acr_name) <= local.azure_acr_name_max
    error_message = "NAMING-002: the derived container registry name '${local.azure_acr_name}' is ${length(local.azure_acr_name)} chars, outside Azure's 5-${local.azure_acr_name_max} range."
  }

  assert {
    condition     = can(regex("^[a-zA-Z0-9]+$", local.azure_acr_name))
    error_message = "NAMING-002: the derived container registry name '${local.azure_acr_name}' must contain only alphanumerics."
  }
}

check "cosmos_account_name_within_limit" {
  assert {
    condition     = length(local.azure_cosmos_account_name) >= 3 && length(local.azure_cosmos_account_name) <= local.azure_cosmos_account_name_max
    error_message = "NAMING-002: the derived Cosmos DB account name '${local.azure_cosmos_account_name}' is ${length(local.azure_cosmos_account_name)} chars, outside Azure's 3-${local.azure_cosmos_account_name_max} range."
  }

  # Must start with a lowercase letter or number and carry only lowercase letters, numbers and
  # hyphens. The first character comes from project_name and is NOT normalised — normalising it
  # would rename a live account — so this is where a bad project_name is reported.
  assert {
    condition     = can(regex("^[a-z0-9][a-z0-9-]*[a-z0-9]$", local.azure_cosmos_account_name))
    error_message = "NAMING-002: the derived Cosmos DB account name '${local.azure_cosmos_account_name}' must start with a lowercase letter or number, contain only lowercase letters/numbers/hyphens, and not end with a hyphen. Check project_name."
  }
}

check "service_bus_name_within_limit" {
  assert {
    condition     = length(local.azure_service_bus_name) >= 6 && length(local.azure_service_bus_name) <= local.azure_service_bus_name_max
    error_message = "NAMING-002: the derived Service Bus namespace '${local.azure_service_bus_name}' is ${length(local.azure_service_bus_name)} chars, outside Azure's 6-${local.azure_service_bus_name_max} range."
  }

  assert {
    condition     = can(regex("^[a-zA-Z][a-zA-Z0-9-]*[a-zA-Z0-9]$", local.azure_service_bus_name))
    error_message = "NAMING-002: the derived Service Bus namespace '${local.azure_service_bus_name}' must start with a letter, contain only alphanumerics and hyphens, and end with a letter or number."
  }
}

check "azure_cache_name_within_limit" {
  assert {
    condition     = length(local.azure_cache_name) >= 1 && length(local.azure_cache_name) <= local.azure_cache_name_max
    error_message = "NAMING-002: the derived Managed Redis name '${local.azure_cache_name}' is ${length(local.azure_cache_name)} chars, over Microsoft.Cache/redisEnterprise's ${local.azure_cache_name_max}-character cap."
  }

  # The ARM schema states this as one pattern: hyphen-separated alphanumeric groups. That forbids a
  # leading hyphen, a trailing hyphen and any doubled hyphen in a single expression.
  assert {
    condition     = can(regex("^[A-Za-z0-9]+(-[A-Za-z0-9]+)*$", local.azure_cache_name))
    error_message = "NAMING-002: the derived Managed Redis name '${local.azure_cache_name}' must match Microsoft.Cache/redisEnterprise's pattern — alphanumeric groups joined by single hyphens, no leading, trailing or doubled hyphen. Check project_name and environment."
  }
}

check "waf_policy_name_within_limit" {
  assert {
    condition     = length(local.azure_waf_policy_name) >= 1 && length(local.azure_waf_policy_name) <= local.azure_waf_policy_name_max
    error_message = "NAMING-002: the derived WAF policy name '${local.azure_waf_policy_name}' is ${length(local.azure_waf_policy_name)} chars, over the adopted ${local.azure_waf_policy_name_max}-character budget."
  }
}

# The AKS node resource group (#1921). This check is DOCUMENTATION OF THE ARITHMETIC, not the gate —
# and unusually for this file, that distinction is the whole point of the bug it follows. `check`
# only warns, so had one existed before the derivation above it would have printed "82 chars" and
# then watched `tofu apply` fail on Azure's 400 anyway. What actually prevents the failure is the
# construction; this states the result in the plan output of a real deploy, and fires only on an
# arithmetic regression in the lines that build it. checks_naming.tftest.hcl is what catches that on
# every PR.
check "aks_node_resource_group_within_limit" {
  assert {
    condition     = length(local.azure_aks_node_resource_group) >= 1 && length(local.azure_aks_node_resource_group) <= local.azure_aks_node_resource_group_max
    error_message = "NAMING-002: the derived AKS node resource group '${local.azure_aks_node_resource_group}' is ${length(local.azure_aks_node_resource_group)} chars, over AKS's ${local.azure_aks_node_resource_group_max}-character cap. Azure rejects this at APPLY, after the cluster has started creating."
  }

  # A resource group name may not end in a period, and the derivation's separator is an underscore —
  # so the trailing-separator strip has to cover both. This is where a strip that stopped working
  # would be reported.
  assert {
    condition     = can(regex("^[A-Za-z0-9_()][A-Za-z0-9._()-]*[A-Za-z0-9_()-]$", local.azure_aks_node_resource_group))
    error_message = "NAMING-002: the derived AKS node resource group '${local.azure_aks_node_resource_group}' must contain only alphanumerics, underscores, parentheses, hyphens and periods, and must not end with a period. Check project_name and environment."
  }
}
