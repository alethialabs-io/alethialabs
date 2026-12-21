#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# Keyless GCP connector setup — DIRECT OIDC federation from the Alethia issuer.
# Creates a Workload Identity Pool with an OIDC provider that trusts Alethia's control-plane
# issuer directly (no AWS hop), pinned to YOUR organization's connector subject + the audience the
# console mints, binds a provisioner service account, and prints an external_account credential config.
# Alethia authenticates by presenting a short-lived minted JWT it writes to a token file that
# google-auth re-reads — no service-account key, no static credential.
set -euo pipefail

ISSUER_URL="${ALETHIA_ISSUER_URL:-${2:-https://alethialabs.io/api/oidc}}"
AUDIENCE="${ALETHIA_GCP_AUDIENCE:-alethia-gcp-wif}" # must equal GCP_TOKEN_AUDIENCE (session/gcp.ts)
POOL_ID="alethia-pool"
PROVIDER_ID="alethia-oidc-provider"
SA_NAME="alethia-provisioner"
# Placeholder token path — Alethia's runner overrides credential_source.file with its own temp
# file at provision time; the console supplies the token programmatically (ignores this path).
TOKEN_FILE="/var/run/alethia/gcp-oidc-token"

if [ -z "${1:-}" ]; then
  echo "Usage: $0 <GCP_PROJECT_ID> [ISSUER_URL]"
  echo ""
  echo "Run this in Google Cloud Shell or locally with gcloud installed. It creates the"
  echo "keyless OIDC federation Alethia needs to provision into your project."
  exit 1
fi

PROJECT_ID="$1"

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

echo "==> Setting project to ${PROJECT_ID}"
gcloud config set project "${PROJECT_ID}"

PROJECT_NUMBER=$(gcloud projects describe "${PROJECT_ID}" --format="value(projectNumber)")
echo "    Project number: ${PROJECT_NUMBER}"

echo ""
echo "==> Enabling required APIs..."
gcloud services enable \
  iam.googleapis.com \
  sts.googleapis.com \
  iamcredentials.googleapis.com \
  compute.googleapis.com \
  container.googleapis.com \
  dns.googleapis.com \
  cloudresourcemanager.googleapis.com

SA_EMAIL="${SA_NAME}@${PROJECT_ID}.iam.gserviceaccount.com"

echo ""
echo "==> Creating service account ${SA_NAME}..."
if gcloud iam service-accounts describe "${SA_EMAIL}" &>/dev/null; then
  echo "    Service account already exists, skipping."
else
  gcloud iam service-accounts create "${SA_NAME}" \
    --display-name="Alethia Provisioner" \
    --description="Used by Alethia to provision GKE clusters and Google Cloud resources"
fi

echo ""
echo "==> Granting roles/editor to the service account..."
gcloud projects add-iam-policy-binding "${PROJECT_ID}" \
  --member="serviceAccount:${SA_EMAIL}" \
  --role="roles/editor" \
  --condition=None \
  --quiet

echo ""
echo "==> Creating Workload Identity Pool..."
if gcloud iam workload-identity-pools describe "${POOL_ID}" \
  --location="global" &>/dev/null; then
  echo "    Pool already exists, skipping."
else
  gcloud iam workload-identity-pools create "${POOL_ID}" \
    --location="global" \
    --display-name="Alethia Identity Pool" \
    --description="Trusts the Alethia OIDC issuer for keyless federation"
fi

# Only Alethia connector subjects may federate through this pool's provider at all.
ATTRIBUTE_CONDITION="assertion.sub.startsWith('alethia:connector:org:')"

echo ""
echo "==> Creating OIDC provider (trusting the Alethia issuer)..."
if gcloud iam workload-identity-pools providers describe "${PROVIDER_ID}" \
  --location="global" \
  --workload-identity-pool="${POOL_ID}" &>/dev/null; then
  echo "    Provider already exists, updating its attribute condition."
  gcloud iam workload-identity-pools providers update-oidc "${PROVIDER_ID}" \
    --location="global" \
    --workload-identity-pool="${POOL_ID}" \
    --attribute-condition="${ATTRIBUTE_CONDITION}" >/dev/null
else
  gcloud iam workload-identity-pools providers create-oidc "${PROVIDER_ID}" \
    --location="global" \
    --workload-identity-pool="${POOL_ID}" \
    --issuer-uri="${ISSUER_URL}" \
    --allowed-audiences="${AUDIENCE}" \
    --attribute-mapping="google.subject=assertion.sub" \
    --attribute-condition="${ATTRIBUTE_CONDITION}" \
    --display-name="Alethia OIDC Provider"
fi

# Bind ONLY this organization's connector subject (never the whole pool) to the provisioner SA. The
# binding is the per-organization control; the provider's attribute condition above admits only
# Alethia connector subjects into the pool at all.
PRINCIPAL_BASE="principal://iam.googleapis.com/projects/${PROJECT_NUMBER}/locations/global/workloadIdentityPools/${POOL_ID}/subject"
PRINCIPAL="${PRINCIPAL_BASE}/${SUBJECT}"

echo ""
echo "==> Waiting for IAM propagation..."
sleep 10

echo ""
echo "==> Granting workload identity user binding (subject ${SUBJECT})..."
gcloud iam service-accounts add-iam-policy-binding "${SA_EMAIL}" \
  --role="roles/iam.workloadIdentityUser" \
  --member="${PRINCIPAL}" \
  --quiet

# A binding written by an earlier version of this script named a subject that was not scoped to an
# organization. Remove it if present; nothing is minted for it any more.
gcloud iam service-accounts remove-iam-policy-binding "${SA_EMAIL}" \
  --role="roles/iam.workloadIdentityUser" \
  --member="${PRINCIPAL_BASE}/alethia-connector" \
  --quiet >/dev/null 2>&1 || true

OUTPUT_FILE="alethia-wif-config.json"

echo ""
echo "==> Generating credential configuration (OIDC token file source)..."
gcloud iam workload-identity-pools create-cred-config \
  "projects/${PROJECT_NUMBER}/locations/global/workloadIdentityPools/${POOL_ID}/providers/${PROVIDER_ID}" \
  --service-account="${SA_EMAIL}" \
  --credential-source-file="${TOKEN_FILE}" \
  --credential-source-type="text" \
  --output-file="${OUTPUT_FILE}"

echo ""
echo "============================================================"
echo "  Setup complete! (keyless, direct-OIDC)"
echo "============================================================"
echo ""
echo "--- START CONFIG (copy everything below until END CONFIG) ---"
cat "${OUTPUT_FILE}"
echo ""
echo "--- END CONFIG ---"
