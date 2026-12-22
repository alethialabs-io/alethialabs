#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only

# Keyless Azure connector setup — customer-side, no platform Entra app.
#
# Azure federation is implemented by Entra ID, but this creates NO App Registration and NO
# client secret. It creates, in YOUR subscription, a User-Assigned Managed Identity (a plain
# ARM resource — no directory-admin rights) with a federated-identity credential that trusts
# the Alethia OIDC issuer. Alethia authenticates AS that identity by presenting a short-lived
# assertion its issuer mints (subject: your organization's connector subject, audience
# `api://AzureADTokenExchange`).
# You grant it a least-privilege role on the subscription and paste three public ids back —
# parity with the GCP Workload Identity Federation model. You store no secret.
#
# RESOURCE-GROUP SCOPE (opt-in). Set ALETHIA_AZURE_RESOURCE_GROUP=<name> and the role is assigned on
# that ONE resource group instead of the subscription — for a team that holds Owner or User Access
# Administrator on a group and nothing above it, or a subscription shared with other teams. The group
# is used if it exists and created if it does not (creating one needs rights on the subscription).
# In that mode:
#   - the managed identity does NOT live in that group: it stays in its own group (alethia-connector,
#     created here, or ALETHIA_AZURE_IDENTITY_RESOURCE_GROUP), which the role is never assigned on;
#   - the custom role's only assignable scope is the group, and it is named
#     "Alethia Provisioner - <group> (<first 8 of the subscription id>)", because role names are
#     unique across a tenant;
#   - the role cannot change or delete the group itself, and holds nothing at subscription scope;
#   - the resource providers the templates use are checked up front and registered if they are not
#     (registration is a subscription action the provisioner cannot perform);
#   - a separate, read-only "Alethia Catalog Reader" role is assigned on the subscription for the
#     region, VM size, quota and version catalog only — no resource is readable through it. Skip it
#     with ALETHIA_AZURE_CATALOG_READER=0; the console then offers only what it can see.
#
# THE IDENTITY CANNOT CHANGE ITSELF (both scopes). The provisioner must be able to write federated
# credentials — the project templates create them for in-cluster workload identities — and Azure RBAC
# cannot narrow that by resource (ABAC conditions exist only for Storage data actions). So the trust
# on THIS identity is protected by a ReadOnly management lock on the identity, which inherits to its
# federated credentials and overrides every role. The provisioner holds no Microsoft.Authorization/locks
# action and cannot remove it; re-running this script, as an Owner, lifts and restores it. The identity
# is also given Reader on itself, so Alethia can see that lock and say so if it is missing. Skip the
# lock with ALETHIA_AZURE_LOCK_IDENTITY=0 (not recommended).

set -euo pipefail

if [ -z "${1:-}" ]; then
  echo "Usage: [ALETHIA_AZURE_RESOURCE_GROUP=<group>] $0 <SUBSCRIPTION_ID> [ISSUER_URL]"
  echo ""
  echo "Run this in Azure Cloud Shell or locally with the az CLI installed. It creates the"
  echo "keyless managed-identity federation Alethia needs to provision into your subscription."
  exit 1
fi

SUBSCRIPTION_ID="$1"
# The Alethia OIDC issuer the managed identity federates off. Defaults to the hosted issuer;
# a self-hosted console passes its own (ALETHIA_ISSUER_URL env or arg 2). MUST match issuerUrl()
# (lib/oidc/issuer.ts).
ISSUER_URL="${ALETHIA_ISSUER_URL:-${2:-https://alethialabs.io/api/oidc}}"
# The audience the Alethia issuer mints for Azure — MUST match AZURE_TOKEN_AUDIENCE
# (lib/cloud-providers/session/azure.ts).
AUDIENCE="api://AzureADTokenExchange"
# This organization's connector subject. The Alethia connect sheet puts it in the command it shows
# (ALETHIA_CONNECTOR_SUBJECT=alethia:connector:org:<organization id>). The trust written below
# accepts that subject and no other, so only that Alethia organization can use it. MUST match
# connectorWorkloadSubject (packages/workload-identity/src/subject.ts).
SUBJECT="${ALETHIA_CONNECTOR_SUBJECT:-}"
SUBJECT_RE='^alethia:connector:org:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
if [[ ! "${SUBJECT}" =~ ${SUBJECT_RE} ]]; then
  echo "ERROR: ALETHIA_CONNECTOR_SUBJECT must be your organization's connector subject" >&2
  echo "       (alethia:connector:org:<organization id>). Copy the setup command from the" >&2
  echo "       Alethia connect sheet, which sets it for you." >&2
  exit 1
fi
# Region + names for the connector resource group + identity (metadata only; clusters land elsewhere).
# The region is functionally irrelevant — a UAMI is just an identity, federation doesn't care where it
# lives — but the subscription's Allowed-Locations Azure Policy still gates WHERE it can be created, and
# many subscriptions disallow `eastus`. So we don't hardcode: an explicit ALETHIA_AZURE_LOCATION wins,
# otherwise we auto-pick the first region the policy permits (see create_rg_in_allowed_location below).
CANDIDATE_LOCATIONS=("${ALETHIA_AZURE_LOCATION:-}" westeurope northeurope eastus westus2 uksouth germanywestcentral centralus)
LOCATION=""
RG_NAME="alethia-connector"
UAMI_NAME="alethia-provisioner"
FIC_NAME="alethia-connector"
ROLE_BASE_NAME="Alethia Provisioner"
ROLE_NAME="${ROLE_BASE_NAME}"
# The resource-group scope (see the header). Empty — the default — is the subscription scope.
SCOPE_RG="${ALETHIA_AZURE_RESOURCE_GROUP:-}"
IDENTITY_RG="${ALETHIA_AZURE_IDENTITY_RESOURCE_GROUP:-}"
CATALOG_READER="${ALETHIA_AZURE_CATALOG_READER:-1}"
LOCK_IDENTITY="${ALETHIA_AZURE_LOCK_IDENTITY:-1}"
# Re-create the identity in its own group when an earlier setup put it in the scoped group.
MIGRATE_IDENTITY="${ALETHIA_AZURE_MIGRATE_IDENTITY:-0}"
LOCK_NAME="alethia-identity-readonly"
# Built-in Reader: the identity reads itself (and so the lock on itself), nothing else.
READER_ROLE_ID="acdd72a7-3385-48ef-bd42-f606fba81ae7"
# Azure's resource group rule: 1-90 letters, digits, underscores, parentheses, hyphens and periods,
# not ending in a period. Checked here so a typo fails before anything is created.
RG_RE='^[-A-Za-z0-9_.()]{1,90}$'
for group in "${SCOPE_RG}" "${IDENTITY_RG}"; do
  if [ -n "${group}" ] && { [[ ! "${group}" =~ ${RG_RE} ]] || [[ "${group}" == *. ]]; }; then
    echo "ERROR: '${group}' is not a valid Azure resource group name (1-90 letters, digits, _ . ( ) -, not ending in a period)." >&2
    exit 1
  fi
done
if [ -n "${IDENTITY_RG}" ] && [ -z "${SCOPE_RG}" ]; then
  echo "ERROR: ALETHIA_AZURE_IDENTITY_RESOURCE_GROUP only applies with ALETHIA_AZURE_RESOURCE_GROUP." >&2
  exit 1
fi
# The identity's group must be one the provisioner role is NOT assigned on.
if [ -n "${SCOPE_RG}" ] && [ "${IDENTITY_RG:-${RG_NAME}}" = "${SCOPE_RG}" ]; then
  echo "ERROR: the managed identity cannot live in the group it provisions into (${SCOPE_RG}): the role there" >&2
  echo "       could rewrite its own trust. Use a separate group (ALETHIA_AZURE_IDENTITY_RESOURCE_GROUP)." >&2
  exit 1
fi

echo "==> Setting subscription to ${SUBSCRIPTION_ID}"
az account set --subscription "${SUBSCRIPTION_ID}"

# >>> generated:azure-scope — from infra/connector/azure/permissions.json by `pnpm gen:connector-permissions`. Edit that file, not this block.
SUBSCRIPTION_NOT_ACTIONS=''
RESOURCE_GROUP_NOT_ACTIONS='"Microsoft.Resources/subscriptions/resourceGroups/write","Microsoft.Resources/subscriptions/resourceGroups/delete","*/register/action","Microsoft.KeyVault/locations/deletedVaults/read","Microsoft.KeyVault/locations/deletedVaults/purge/action","Microsoft.KeyVault/locations/operationResults/read"'
REQUIRED_RESOURCE_PROVIDERS=(Microsoft.ContainerService Microsoft.Compute Microsoft.Network Microsoft.Storage Microsoft.KeyVault Microsoft.ManagedIdentity Microsoft.DBforPostgreSQL Microsoft.DBforMySQL Microsoft.Cache Microsoft.ContainerRegistry Microsoft.ServiceBus Microsoft.DocumentDB Microsoft.OperationalInsights Microsoft.Insights)
CATALOG_READER_BASE_NAME="Alethia Catalog Reader"
CATALOG_READER_DESCRIPTION="Read-only Azure catalog for an Alethia connection scoped to one resource group: regions, VM sizes, quotas and service versions. No resource in the subscription is readable through it."
# Microsoft.Resources/subscriptions/locations/read: The regions this subscription can deploy to (region picker, capability sync).
# Microsoft.Resources/subscriptions/providers/read: Which resource providers are registered, so a design is refused before an apply that would fail with MissingSubscriptionRegistration.
# Microsoft.Compute/skus/read: The VM sizes offered per region (node size picker).
# Microsoft.Compute/locations/usages/read: Per-family vCPU quota, so a cluster larger than the quota is refused at design time.
# Microsoft.Network/locations/usages/read: Network quotas (public IPs, load balancers) for the same reason.
# Microsoft.ContainerService/locations/kubernetesversions/read: The AKS versions a region supports.
# Microsoft.DBforPostgreSQL/locations/capabilities/read: The PostgreSQL flexible-server versions and SKUs a region supports.
# Microsoft.DBforMySQL/locations/capabilities/read: The MySQL flexible-server versions and SKUs a region supports.
CATALOG_READER_ACTIONS='"Microsoft.Resources/subscriptions/locations/read","Microsoft.Resources/subscriptions/providers/read","Microsoft.Compute/skus/read","Microsoft.Compute/locations/usages/read","Microsoft.Network/locations/usages/read","Microsoft.ContainerService/locations/kubernetesversions/read","Microsoft.DBforPostgreSQL/locations/capabilities/read","Microsoft.DBforMySQL/locations/capabilities/read"'
# <<< generated:azure-scope
if [ -n "${SCOPE_RG}" ]; then
  RG_NAME="${IDENTITY_RG:-${RG_NAME}}"
  ROLE_NAME="${ROLE_BASE_NAME} - ${SCOPE_RG} (${SUBSCRIPTION_ID:0:8})"
  ROLE_SCOPE="/subscriptions/${SUBSCRIPTION_ID}/resourceGroups/${SCOPE_RG}"
  ROLE_NOT_ACTIONS="${RESOURCE_GROUP_NOT_ACTIONS}"
  echo "    Scope: resource group ${SCOPE_RG} (the role reaches nothing outside it)"
else
  ROLE_SCOPE="/subscriptions/${SUBSCRIPTION_ID}"
  ROLE_NOT_ACTIONS="${SUBSCRIPTION_NOT_ACTIONS}"
  echo "    Scope: subscription"
fi

TENANT_ID=$(az account show --query tenantId -o tsv)
echo "    Tenant ID: ${TENANT_ID}"

# Resolve the resource-group region against the subscription's Allowed-Locations policy: reuse an
# existing RG's region on a re-run (region is fixed at creation), else try each candidate until one is
# allowed — skipping RequestDisallowedByAzure and surfacing any other error (auth/quota) verbatim.
create_rg_in_allowed_location() {
	local name="${1:-${RG_NAME}}"
	local existing
	existing=$(az group show --name "${name}" --query location -o tsv 2>/dev/null || true)
	if [ -n "${existing}" ]; then
		LOCATION="${existing}"
		echo "    Reusing existing resource group region: ${LOCATION}"
		return 0
	fi
	local loc err
	for loc in "${CANDIDATE_LOCATIONS[@]}"; do
		[ -z "${loc}" ] && continue
		if err=$(az group create --name "${name}" --location "${loc}" -o none 2>&1); then
			LOCATION="${loc}"
			echo "    Resource group ${name} created in ${LOCATION}"
			return 0
		fi
		if printf '%s' "${err}" | grep -qiE 'RequestDisallowedByAzure|disallowed'; then
			echo "    ${loc} is disallowed by your subscription's region policy — trying the next region..." >&2
			continue
		fi
		# A different failure (auth, quota, …) — surface it and stop.
		printf '%s\n' "${err}" >&2
		return 1
	done
	echo "✗ None of the candidate regions were allowed by your subscription's Allowed-Locations policy." >&2
	echo "  Re-run with an allowed region: ALETHIA_AZURE_LOCATION=<region> bash alethia-azure-setup.sh ${SUBSCRIPTION_ID}" >&2
	return 1
}

echo ""
if [ -n "${SCOPE_RG}" ]; then
  echo "==> Using resource group ${SCOPE_RG} (created if it does not exist)..."
  create_rg_in_allowed_location "${SCOPE_RG}"
  SCOPE_LOCATION="${LOCATION}"
  # An earlier setup (before the identity had its own group) put it in the scoped group. Keep using it,
  # so the connection keeps its client id and keeps working; it is locked below like any other. Moving it
  # means a new identity (a new client id), so it is done only when asked.
  if [ "${MIGRATE_IDENTITY}" != "1" ] && az identity show --name "${UAMI_NAME}" --resource-group "${SCOPE_RG}" -o none 2>/dev/null; then
    echo "WARNING: the managed identity ${UAMI_NAME} is in ${SCOPE_RG}, the group it provisions into. It keeps working," >&2
    echo "  and it is locked below, but the safe place for it is its own group. To move it, re-run with" >&2
    echo "  ALETHIA_AZURE_MIGRATE_IDENTITY=1 (that creates a new identity in ${RG_NAME}: paste its Client ID into" >&2
    echo "  Alethia with Re-run setup), then delete the old one:" >&2
    echo "    az identity delete --name ${UAMI_NAME} --resource-group ${SCOPE_RG}" >&2
    RG_NAME="${SCOPE_RG}"
  elif [ -n "${IDENTITY_RG}" ]; then
    # A group you named must already exist: it is your choice where the identity lives.
    if ! az group show --name "${RG_NAME}" -o none 2>/dev/null; then
      echo "ERROR: ALETHIA_AZURE_IDENTITY_RESOURCE_GROUP=${RG_NAME} does not exist (or you cannot read it)." >&2
      exit 1
    fi
  else
    echo "==> Creating the identity's own resource group ${RG_NAME}..."
    if ! create_rg_in_allowed_location "${RG_NAME}"; then
      echo "ERROR: could not create ${RG_NAME} for the managed identity. Ask for an existing group the role will" >&2
      echo "       NOT be assigned on, and pass it as ALETHIA_AZURE_IDENTITY_RESOURCE_GROUP." >&2
      exit 1
    fi
  fi
  LOCATION="${SCOPE_LOCATION}"

  echo ""
  echo "==> Checking the resource providers the templates use are registered..."
  # Registration is a subscription action (<namespace>/register/action). The provisioner is scoped to
  # one group and cannot do it, so it is done here, as you — or named for an admin who can.
  UNREGISTERED=()
  for ns in "${REQUIRED_RESOURCE_PROVIDERS[@]}"; do
    state=$(az provider show --namespace "${ns}" --query registrationState -o tsv 2>/dev/null || echo "Unknown")
    if [ "${state}" = "Registered" ]; then continue; fi
    if az provider register --namespace "${ns}" -o none 2>/dev/null; then
      echo "    ${ns}: registration requested"
    else
      UNREGISTERED+=("${ns}")
    fi
  done
  if [ "${#UNREGISTERED[@]}" -gt 0 ]; then
    echo "WARNING: these resource providers are not registered and you cannot register them:" >&2
    for ns in "${UNREGISTERED[@]}"; do
      echo "    az provider register --subscription ${SUBSCRIPTION_ID} --namespace ${ns}" >&2
    done
    echo "  Ask a subscription Owner or Contributor to run those. A deploy that needs one fails until then." >&2
  else
    echo "    All registered (or registering)."
  fi
else
  echo "==> Creating resource group ${RG_NAME}..."
  create_rg_in_allowed_location
fi

echo ""
echo "==> Creating the User-Assigned Managed Identity ${UAMI_NAME} (${LOCATION})..."
# A re-run first lifts the lock this script put on the identity, so the identity and its trust can be
# updated; it is restored at the end.
az lock delete --name "${LOCK_NAME}" --resource-group "${RG_NAME}" --resource-name "${UAMI_NAME}" \
  --resource-type Microsoft.ManagedIdentity/userAssignedIdentities -o none 2>/dev/null || true
# Idempotent — az identity create reconciles an existing identity.
az identity create --name "${UAMI_NAME}" --resource-group "${RG_NAME}" --location "${LOCATION}" -o none
CLIENT_ID=$(az identity show --name "${UAMI_NAME}" --resource-group "${RG_NAME}" --query clientId -o tsv)
PRINCIPAL_ID=$(az identity show --name "${UAMI_NAME}" --resource-group "${RG_NAME}" --query principalId -o tsv)
IDENTITY_ID="/subscriptions/${SUBSCRIPTION_ID}/resourceGroups/${RG_NAME}/providers/Microsoft.ManagedIdentity/userAssignedIdentities/${UAMI_NAME}"
echo "    Client ID:    ${CLIENT_ID}"

echo ""
echo "==> Adding the federated credential (trusts the Alethia issuer)..."
# The credential that lets Alethia's minted assertion be exchanged for a token AS this identity.
if az identity federated-credential show \
  --name "${FIC_NAME}" --identity-name "${UAMI_NAME}" --resource-group "${RG_NAME}" &>/dev/null; then
  echo "    Federated credential already exists, updating."
  az identity federated-credential update \
    --name "${FIC_NAME}" --identity-name "${UAMI_NAME}" --resource-group "${RG_NAME}" \
    --issuer "${ISSUER_URL}" --subject "${SUBJECT}" --audiences "${AUDIENCE}" -o none
else
  az identity federated-credential create \
    --name "${FIC_NAME}" --identity-name "${UAMI_NAME}" --resource-group "${RG_NAME}" \
    --issuer "${ISSUER_URL}" --subject "${SUBJECT}" --audiences "${AUDIENCE}" -o none
  echo "    Federated credential created."
fi

echo ""
echo "==> Creating the least-privilege 'Alethia Provisioner' custom role..."
# Enumerates only the actions Alethia's project templates need — in place of Contributor
# (which is both over-broad AND lacks roleAssignments/write the templates require). The set is
# VERSIONED: infra/connector/azure/permissions.json is the one source, written into this script and
# main.tf alike, and the version is stamped in the role's description so Alethia can tell a
# connection made by an older script and refuse a plan up front. Re-running this script updates the
# role and re-creates the assignment, so it upgrades an existing connection in place.
ROLE_JSON="$(mktemp)"
# >>> generated:azure-role — from infra/connector/azure/permissions.json by `pnpm gen:connector-permissions`. Edit that file, not this block.
cat > "${ROLE_JSON}" <<JSON
{
  "Name": "${ROLE_NAME}",
  "Description": "Least-privilege provisioning role for Alethia — scoped to the services Alethia creates. (alethia:connector-version=1)",
  "Actions": [
    "Microsoft.Resources/subscriptions/resourceGroups/read","Microsoft.Resources/subscriptions/resourceGroups/write","Microsoft.Resources/subscriptions/resourceGroups/delete","Microsoft.Resources/subscriptions/read","Microsoft.Resources/subscriptions/resourceGroups/resources/read","Microsoft.Resources/deployments/*","*/register/action",
    "Microsoft.ContainerService/managedClusters/*","Microsoft.ContainerService/locations/*/read",
    "Microsoft.Network/virtualNetworks/*","Microsoft.Network/networkSecurityGroups/*","Microsoft.Network/publicIPAddresses/*","Microsoft.Network/natGateways/*","Microsoft.Network/routeTables/*","Microsoft.Network/dnsZones/*","Microsoft.Network/privateDnsZones/*","Microsoft.Network/ApplicationGatewayWebApplicationFirewallPolicies/*",
    "Microsoft.DBforPostgreSQL/flexibleServers/*","Microsoft.Cache/redis/*","Microsoft.ContainerRegistry/registries/*","Microsoft.Storage/storageAccounts/*","Microsoft.ServiceBus/namespaces/*","Microsoft.DocumentDB/databaseAccounts/*",
    "Microsoft.ManagedIdentity/userAssignedIdentities/*",
    "Microsoft.KeyVault/vaults/*",
    "Microsoft.KeyVault/locations/deletedVaults/read","Microsoft.KeyVault/locations/deletedVaults/purge/action","Microsoft.KeyVault/locations/operationResults/read",
    "Microsoft.Authorization/roleAssignments/read","Microsoft.Authorization/roleAssignments/write","Microsoft.Authorization/roleAssignments/delete","Microsoft.Authorization/roleDefinitions/read"
  ],
  "DataActions": ["Microsoft.KeyVault/vaults/secrets/*","Microsoft.KeyVault/vaults/keys/*"],
  "NotActions": [${ROLE_NOT_ACTIONS}],
  "NotDataActions": ["Microsoft.KeyVault/vaults/keys/decrypt/action","Microsoft.KeyVault/vaults/keys/unwrap/action","Microsoft.KeyVault/vaults/keys/sign/action","Microsoft.KeyVault/vaults/keys/release/action"],
  "AssignableScopes": ["${ROLE_SCOPE}"]
}
JSON
# <<< generated:azure-role
if az role definition list --name "${ROLE_NAME}" --scope "${ROLE_SCOPE}" --query "[0].roleName" -o tsv 2>/dev/null | grep -q .; then
  az role definition update --role-definition "${ROLE_JSON}" -o none
else
  az role definition create --role-definition "${ROLE_JSON}" -o none
fi
rm -f "${ROLE_JSON}"
echo "    Custom role ready."

echo ""
echo "==> Waiting for the managed identity to propagate in Entra ID..."
sleep "${ALETHIA_AZURE_PROPAGATION_WAIT:-15}"

echo ""
echo "==> Assigning it (constrained: may only grant the templates' least-priv roles, no self-escalation)..."
# ABAC condition: the identity may create/delete role assignments ONLY for the built-in, least-privilege
# roles the Alethia project templates actually assign — and nothing else. Owner / Contributor / User
# Access Administrator are deliberately NOT in this set, so there is no self-escalation path.
#   - DNS Zone Contributor (external-dns)                       — workload-identity.tf
#   - Key Vault Secrets User (external-secrets workload id)     — workload-identity.tf
#   - Key Vault Secrets Officer (provisioner seeds secrets)     — modules/key-vault
#   - Azure Kubernetes Service RBAC Cluster Admin               — modules/aks
#   - Key Vault Crypto Officer (provisioner creates the KMS key) — secrets-encryption.tf
#   - Key Vault Crypto User (AKS identity wraps/unwraps)        — secrets-encryption.tf
# (A real apply proved the DNS-only condition too narrow: KV/AKS assignments 403'd — see #776.)
# The two crypto roles were added to main.tf by #2262 but never here, so every deploy through a
# connection made with THIS script 403'd on KMS etcd encryption, which is on by default. The set is
# now generated from infra/connector/azure/permissions.json into this script and main.tf alike.
# >>> generated:azure-assignable-roles — from infra/connector/azure/permissions.json by `pnpm gen:connector-permissions`. Edit that file, not this block.
# DNS Zone Contributor (external-dns)
DNS_ZONE_CONTRIB="befefa01-2a29-4197-83a8-272ff33ce314"
# Key Vault Secrets User (external-secrets workload id)
KV_SECRETS_USER="4633458b-17de-408a-b874-0445c86b69e6"
# Key Vault Secrets Officer (provisioner seeds secrets)
KV_SECRETS_OFFICER="b86a8fe4-44ce-4948-aee5-eccb2c155cd7"
# Azure Kubernetes Service RBAC Cluster Admin
AKS_RBAC_ADMIN="b1ff04bb-8a4e-4dc4-8eb5-8693973ce19b"
# Key Vault Crypto Officer (provisioner creates the KMS key)
KV_CRYPTO_OFFICER="14b46e9e-c2b7-41b4-b07b-48a6ebf60603"
# Key Vault Crypto User (AKS identity wraps/unwraps)
KV_CRYPTO_USER="12338af0-0e69-4776-bea7-57ae8d297424"
ASSIGNABLE_ROLES="${DNS_ZONE_CONTRIB}, ${KV_SECRETS_USER}, ${KV_SECRETS_OFFICER}, ${AKS_RBAC_ADMIN}, ${KV_CRYPTO_OFFICER}, ${KV_CRYPTO_USER}"
# <<< generated:azure-assignable-roles
CONDITION="((!(ActionMatches{'Microsoft.Authorization/roleAssignments/write'})) OR (@Request[Microsoft.Authorization/roleAssignments:RoleDefinitionId] ForAnyOfAnyValues:GuidEquals {${ASSIGNABLE_ROLES}})) AND ((!(ActionMatches{'Microsoft.Authorization/roleAssignments/delete'})) OR (@Resource[Microsoft.Authorization/roleAssignments:RoleDefinitionId] ForAnyOfAnyValues:GuidEquals {${ASSIGNABLE_ROLES}}))"
EXISTING_ROLE=$(az role assignment list \
  --assignee "${PRINCIPAL_ID}" \
  --role "${ROLE_NAME}" \
  --scope "${ROLE_SCOPE}" \
  --query "[0].id" -o tsv 2>/dev/null || true)
if [ -n "${EXISTING_ROLE}" ]; then
  # Re-apply idempotently: DELETE + recreate so an updated ABAC condition (e.g. the expanded
  # least-privilege role set) actually takes effect — Azure can't update an assignment's condition
  # in place, and a plain "skip if exists" would strand the old (too-narrow) condition on re-run.
  echo "    Existing assignment found — re-applying (the least-priv condition may have changed)..."
  az role assignment delete --ids "${EXISTING_ROLE}" -o none || true
fi
az role assignment create \
  --assignee-object-id "${PRINCIPAL_ID}" \
  --assignee-principal-type ServicePrincipal \
  --role "${ROLE_NAME}" \
  --scope "${ROLE_SCOPE}" \
  --condition "${CONDITION}" \
  --condition-version "2.0" \
  -o none
echo "    Least-privilege role assigned (condition applied)."

if [ -n "${SCOPE_RG}" ]; then
  echo ""
  echo "==> Confining the identity to ${SCOPE_RG}: checking for role assignments outside it..."
  # Re-using an identity from a subscription-scoped setup leaves its subscription-wide Provisioner
  # assignment in place, and the connection is then not confined at all. Alethia's own Provisioner
  # roles outside the group are removed here; anything else is named, and Alethia refuses plans on
  # this connection until it is gone. Kept: the read-only catalog role, and Reader on the identity.
  OUTSIDE=$(az role assignment list --assignee "${PRINCIPAL_ID}" --all \
    --query "[].[id, scope, roleDefinitionName]" -o tsv 2>/dev/null || true)
  FOREIGN=()
  # ARM compares scopes case-insensitively; lowercased with tr, which bash 3.2 (macOS) also runs.
  lower() { printf '%s' "$1" | tr '[:upper:]' '[:lower:]'; }
  SCOPE_LC=$(lower "${ROLE_SCOPE}")
  IDENTITY_LC=$(lower "${IDENTITY_ID}")
  while IFS=$'\t' read -r a_id a_scope a_role; do
    [ -z "${a_id}" ] && continue
    a_scope_lc=$(lower "${a_scope}")
    case "${a_scope_lc}" in
      "${SCOPE_LC}"|"${SCOPE_LC}"/*) continue ;;   # inside the scoped group
      "${IDENTITY_LC}") continue ;;                # Reader on the identity itself
    esac
    case "${a_role}" in
      "${CATALOG_READER_BASE_NAME} ("*) continue ;;         # read-only catalog, by design
      "${ROLE_BASE_NAME}"|"${ROLE_BASE_NAME} - "*)
        az role assignment delete --ids "${a_id}" -o none
        echo "    Removed ${a_role} on ${a_scope}"
        ;;
      *) FOREIGN+=("${a_role} on ${a_scope}|${a_id}") ;;
    esac
  done <<< "${OUTSIDE}"
  if [ "${#FOREIGN[@]}" -gt 0 ]; then
    echo "WARNING: the identity also holds these assignments outside ${SCOPE_RG}. Alethia refuses plans and deploys" >&2
    echo "  on this connection until they are removed (or until you connect with the subscription scope):" >&2
    for f in "${FOREIGN[@]}"; do
      echo "    ${f%%|*}" >&2
      echo "      az role assignment delete --ids ${f##*|}" >&2
    done
  else
    echo "    Confined: no role assignment outside ${SCOPE_RG} but the read-only catalog role."
  fi
fi

if [ -n "${SCOPE_RG}" ] && [ "${CATALOG_READER}" != "0" ]; then
  echo ""
  echo "==> Assigning the read-only catalog role on the subscription (regions, sizes, quotas, versions)..."
  # Reads of Azure's CATALOG only — no action here lists, reads or changes a resource, so nothing
  # another team created is visible through it. Optional: without it the console offers only what it
  # can see. Needs rights on the subscription; a failure here is reported and the setup goes on.
  CATALOG_NAME="${CATALOG_READER_BASE_NAME} (${SUBSCRIPTION_ID:0:8})"
  CATALOG_JSON="$(mktemp)"
  cat > "${CATALOG_JSON}" <<JSON
{
  "Name": "${CATALOG_NAME}",
  "Description": "${CATALOG_READER_DESCRIPTION}",
  "Actions": [${CATALOG_READER_ACTIONS}],
  "DataActions": [],
  "NotActions": [],
  "NotDataActions": [],
  "AssignableScopes": ["/subscriptions/${SUBSCRIPTION_ID}"]
}
JSON
  if { if az role definition list --name "${CATALOG_NAME}" --query "[0].roleName" -o tsv 2>/dev/null | grep -q .; then
         az role definition update --role-definition "${CATALOG_JSON}" -o none
       else
         az role definition create --role-definition "${CATALOG_JSON}" -o none
       fi; } 2>/dev/null \
    && { az role assignment list --assignee "${PRINCIPAL_ID}" --role "${CATALOG_NAME}" --scope "/subscriptions/${SUBSCRIPTION_ID}" --query "[0].id" -o tsv 2>/dev/null | grep -q . \
         || az role assignment create --assignee-object-id "${PRINCIPAL_ID}" --assignee-principal-type ServicePrincipal \
              --role "${CATALOG_NAME}" --scope "/subscriptions/${SUBSCRIPTION_ID}" -o none 2>/dev/null; }; then
    echo "    Catalog reader assigned."
  else
    echo "WARNING: could not create or assign '${CATALOG_NAME}' on the subscription (it needs Owner or User Access" >&2
    echo "  Administrator there). The connection still works; the console offers only the regions and sizes it can see." >&2
  fi
  rm -f "${CATALOG_JSON}"
fi

echo ""
echo "==> Locking the managed identity so nothing can change its trust..."
# Reader on itself first (a lock would refuse the assignment), so Alethia can see the lock.
az role assignment list --assignee "${PRINCIPAL_ID}" --role "${READER_ROLE_ID}" --scope "${IDENTITY_ID}" \
  --query "[0].id" -o tsv 2>/dev/null | grep -q . \
  || az role assignment create --assignee-object-id "${PRINCIPAL_ID}" --assignee-principal-type ServicePrincipal \
       --role "${READER_ROLE_ID}" --scope "${IDENTITY_ID}" -o none
if [ "${LOCK_IDENTITY}" != "0" ]; then
  az lock create --name "${LOCK_NAME}" --lock-type ReadOnly --resource-group "${RG_NAME}" \
    --resource-name "${UAMI_NAME}" --resource-type Microsoft.ManagedIdentity/userAssignedIdentities \
    --notes "Alethia: the provisioner may not change its own trust. Re-run alethia-azure-setup.sh to update it." -o none
  echo "    ReadOnly lock ${LOCK_NAME} on ${UAMI_NAME} (re-running this script lifts and restores it)."
else
  echo "WARNING: ALETHIA_AZURE_LOCK_IDENTITY=0 — the identity is not locked. Alethia reports it as able to" >&2
  echo "  rewrite its own federated credentials." >&2
fi

echo ""
echo "============================================================"
echo "  Setup complete! (keyless, customer-side managed identity)"
echo "============================================================"
echo ""
echo "Copy these values into the Alethia dashboard:"
echo ""
echo "  Tenant ID:       ${TENANT_ID}"
echo "  Subscription ID: ${SUBSCRIPTION_ID}"
echo "  Client ID:       ${CLIENT_ID}"
if [ -n "${SCOPE_RG}" ]; then
  echo "  Resource group:  ${SCOPE_RG}"
fi
echo ""
echo "--- START CONFIG (machine-readable, parsed by the Alethia CLI) ---"
echo "tenant_id=${TENANT_ID}"
echo "client_id=${CLIENT_ID}"
echo "subscription_id=${SUBSCRIPTION_ID}"
if [ -n "${SCOPE_RG}" ]; then
  echo "resource_group=${SCOPE_RG}"
fi
echo "--- END CONFIG ---"
