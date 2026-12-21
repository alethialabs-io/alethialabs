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
# The permission set this script grants is VERSIONED: infra/connector/gcp/permissions.json is the one
# source, written into this script and main.tf alike. The version is stamped in the provisioner
# service account's description, so Alethia can tell a connection made by an older script and refuse
# a plan up front. Re-running this script upgrades an existing connection in place.
# >>> generated:gcp-version — from infra/connector/gcp/permissions.json by `pnpm gen:connector-permissions`. Edit that file, not this block.
CONNECTOR_PERMISSIONS_VERSION="1"
CONNECTOR_VERSION_MARKER="alethia:connector-version"
# <<< generated:gcp-version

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
# MUST stay in sync with infra/connector/gcp/main.tf `google_project_service.apis`. The provisioner
# is least-privileged (no serviceUsageAdmin), so it CANNOT turn an API on mid-apply — every API a
# project component needs must be enabled here, up front. This list previously stopped at
# cloudresourcemanager, so a project onboarded via THIS script (the cloud-shell/CLI path) 403'd at
# apply time on database / cache / queue / topic / nosql / secrets / registry / bucket:
#   "Error 403: <X> API has not been used in project ... before or it is disabled"
# Verified against a real max-config apply on GCP.
# >>> generated:gcp-apis — from infra/connector/gcp/permissions.json by `pnpm gen:connector-permissions`. Edit that file, not this block.
gcloud services enable \
  iam.googleapis.com \
  sts.googleapis.com \
  iamcredentials.googleapis.com \
  compute.googleapis.com \
  container.googleapis.com \
  dns.googleapis.com \
  cloudresourcemanager.googleapis.com \
  sqladmin.googleapis.com \
  redis.googleapis.com \
  secretmanager.googleapis.com \
  artifactregistry.googleapis.com \
  servicenetworking.googleapis.com \
  pubsub.googleapis.com \
  firestore.googleapis.com \
  storage.googleapis.com \
  cloudkms.googleapis.com
# <<< generated:gcp-apis

SA_EMAIL="${SA_NAME}@${PROJECT_ID}.iam.gserviceaccount.com"

echo ""
echo "==> Creating service account ${SA_NAME}..."
# The description carries the permission set version; the console reads it before every plan.
SA_DESCRIPTION="Used by Alethia to provision GKE clusters and Google Cloud resources (${CONNECTOR_VERSION_MARKER}=${CONNECTOR_PERMISSIONS_VERSION})"
if gcloud iam service-accounts describe "${SA_EMAIL}" &>/dev/null; then
  echo "    Service account already exists."
else
  gcloud iam service-accounts create "${SA_NAME}" \
    --display-name="Alethia Provisioner" \
    --description="${SA_DESCRIPTION}"
fi

echo ""
echo "==> Creating custom provisioning roles (management-only; no data-plane access)..."
# Custom roles replace the data-plane-broad predefined admin roles (storage.admin/datastore.owner/
# pubsub.admin/iam.serviceAccountAdmin/browser) — they strip GCS object data, Firestore document data,
# Pub/Sub publish/consume, three SA verbs, and org/folder hierarchy reads. Matches infra/connector/gcp/main.tf.
# Idempotent: create if absent, else update the permission set (gcloud undeletes a soft-deleted role).
upsert_role() {
  local id="$1" title="$2" perms="$3"
  if gcloud iam roles describe "${id}" --project="${PROJECT_ID}" >/dev/null 2>&1; then
    gcloud iam roles update "${id}" --project="${PROJECT_ID}" --title="${title}" \
      --permissions="${perms}" --stage=GA --quiet >/dev/null
  else
    gcloud iam roles create "${id}" --project="${PROJECT_ID}" --title="${title}" \
      --permissions="${perms}" --stage=GA --quiet >/dev/null
  fi
  echo "    custom role ${id} ready."
}
# alethiaDnsZoneIam: roles/dns.admin does NOT include the zone-scoped IAM verbs, despite its name.
# Without them google_dns_managed_zone_iam_member 403s on the first DNS-enabled environment.
# alethiaDnsZoneList: the one permission external-dns needs that CANNOT be granted at zone scope
# (managedZones.List(PROJECT) runs before any write). Granted to the standing external-dns account
# below, never to the provisioner. Deliberately not roles/dns.reader, which also exposes every record.
# >>> generated:gcp-custom-roles — from infra/connector/gcp/permissions.json by `pnpm gen:connector-permissions`. Edit that file, not this block.
upsert_role alethiaDnsZoneIam "Alethia DNS Zone IAM Binder" \
  "dns.managedZones.getIamPolicy,dns.managedZones.setIamPolicy"
upsert_role alethiaDnsZoneList "Alethia DNS Zone Lister" \
  "dns.managedZones.list"
upsert_role alethiaStorageProvisioner "Alethia Storage Bucket Provisioner" \
  "storage.buckets.create,storage.buckets.delete,storage.buckets.get,storage.buckets.list,storage.buckets.update,storage.buckets.getIamPolicy,storage.buckets.setIamPolicy"
upsert_role alethiaFirestoreProvisioner "Alethia Firestore Provisioner" \
  "datastore.databases.create,datastore.databases.delete,datastore.databases.get,datastore.databases.getMetadata,datastore.databases.list,datastore.databases.update,datastore.indexes.create,datastore.indexes.delete,datastore.indexes.get,datastore.indexes.list,datastore.indexes.update,datastore.operations.get,datastore.operations.list"
upsert_role alethiaPubSubProvisioner "Alethia Pub/Sub Provisioner" \
  "pubsub.topics.create,pubsub.topics.delete,pubsub.topics.get,pubsub.topics.list,pubsub.topics.update,pubsub.topics.attachSubscription,pubsub.subscriptions.create,pubsub.subscriptions.delete,pubsub.subscriptions.get,pubsub.subscriptions.list,pubsub.subscriptions.update"
upsert_role alethiaServiceAccountProvisioner "Alethia Add-on SA Provisioner" \
  "iam.serviceAccounts.create,iam.serviceAccounts.delete,iam.serviceAccounts.get,iam.serviceAccounts.list,iam.serviceAccounts.update,iam.serviceAccounts.getIamPolicy,iam.serviceAccounts.setIamPolicy"
upsert_role alethiaProjectReader "Alethia Project Reader" \
  "resourcemanager.projects.get,serviceusage.services.get"
# <<< generated:gcp-custom-roles

echo ""
echo "==> Granting least-privilege provisioning roles to the service account..."
# Predefined roles for services whose Google-maintained admin set is tightly scoped + churns (GKE, etc.),
# plus the six custom roles above. In place of account-wide roles/editor. Matches infra/connector/gcp/main.tf.
# >>> generated:gcp-provisioner-roles — from infra/connector/gcp/permissions.json by `pnpm gen:connector-permissions`. Edit that file, not this block.
PROVISIONER_ROLES=(
  roles/container.admin
  roles/compute.networkAdmin
  roles/compute.securityAdmin
  roles/servicenetworking.networksAdmin
  roles/cloudsql.admin
  roles/redis.admin
  roles/dns.admin
  roles/artifactregistry.admin
  roles/secretmanager.admin
  roles/cloudkms.admin
  roles/iam.serviceAccountUser
  "projects/${PROJECT_ID}/roles/alethiaDnsZoneIam"
  "projects/${PROJECT_ID}/roles/alethiaStorageProvisioner"
  "projects/${PROJECT_ID}/roles/alethiaFirestoreProvisioner"
  "projects/${PROJECT_ID}/roles/alethiaPubSubProvisioner"
  "projects/${PROJECT_ID}/roles/alethiaServiceAccountProvisioner"
  "projects/${PROJECT_ID}/roles/alethiaProjectReader"
)
# <<< generated:gcp-provisioner-roles
for ROLE in "${PROVISIONER_ROLES[@]}"; do
  gcloud projects add-iam-policy-binding "${PROJECT_ID}" \
    --member="serviceAccount:${SA_EMAIL}" \
    --role="${ROLE}" \
    --condition=None \
    --quiet >/dev/null
done
echo "    Granted ${PROJECT_ID} provisioning roles."
# Stamp the permission set this run granted. Updating an existing account is what makes a re-run an
# upgrade the console can see; the roles above are already updated in place.
gcloud iam service-accounts update "${SA_EMAIL}" --description="${SA_DESCRIPTION}" --quiet >/dev/null
echo "    Stamped ${CONNECTOR_VERSION_MARKER}=${CONNECTOR_PERMISSIONS_VERSION}."

echo ""
echo "==> Creating the keyless Cloud SQL app identity..."
# The account your APPLICATION workloads impersonate to reach Cloud SQL without a password. Created
# and granted HERE, by you, rather than by the provisioner: roles/cloudsql.client and
# roles/cloudsql.instanceUser can only be granted at PROJECT scope (a Cloud SQL instance is not
# IAM-policy-bearing), and writing a project binding needs resourcemanager.projects.setIamPolicy —
# owner-equivalent, which the provisioner deliberately does not hold. Matches infra/connector/gcp/main.tf.
#
# One account per project: every Alethia environment here shares this database identity. What each
# may DO inside a database is still scoped by the SQL GRANTs Alethia issues per database.
APP_DB_SA_NAME="alethia-appdb"
APP_DB_SA_EMAIL="${APP_DB_SA_NAME}@${PROJECT_ID}.iam.gserviceaccount.com"
if gcloud iam service-accounts describe "${APP_DB_SA_EMAIL}" --project="${PROJECT_ID}" >/dev/null 2>&1; then
  echo "    ${APP_DB_SA_EMAIL} already exists."
else
  gcloud iam service-accounts create "${APP_DB_SA_NAME}" \
    --project="${PROJECT_ID}" \
    --display-name="Alethia app → Cloud SQL (keyless)" \
    --description="Impersonated by Alethia app workloads via GKE Workload Identity to log in to Cloud SQL with an IAM token instead of a password" \
    --quiet >/dev/null
  echo "    Created ${APP_DB_SA_EMAIL}."
fi

# Least-privilege: connect + IAM login only. Deliberately NOT cloudsql.admin / instanceAdmin, and
# neither role carries setIamPolicy, so this account cannot escalate.
for ROLE in roles/cloudsql.client roles/cloudsql.instanceUser; do
  gcloud projects add-iam-policy-binding "${PROJECT_ID}" \
    --member="serviceAccount:${APP_DB_SA_EMAIL}" \
    --role="${ROLE}" \
    --condition=None \
    --quiet >/dev/null
done
echo "    Granted Cloud SQL connect + IAM login."

echo ""
echo "==> Creating the standing external-dns identity..."
# external-dns must LIST Cloud DNS zones before it writes a record, and that permission is
# project-level — no zone-scoped binding can confer it. Writing the project binding needs
# resourcemanager.projects.setIamPolicy, which is self-escalating and which the provisioner
# deliberately does not hold, so it is granted ONCE here with your admin credential rather than
# handed to Alethia. Same reasoning as service enablement. Matches infra/connector/gcp/main.tf.
#
# One account per project: every Alethia environment shares it. All it can do project-wide is list
# zone NAMES — every record WRITE is granted per environment, scoped to that environment's own zone.
EXTDNS_SA_NAME="alethia-external-dns"
EXTDNS_SA_EMAIL="${EXTDNS_SA_NAME}@${PROJECT_ID}.iam.gserviceaccount.com"
if gcloud iam service-accounts describe "${EXTDNS_SA_EMAIL}" --project="${PROJECT_ID}" >/dev/null 2>&1; then
  echo "    ${EXTDNS_SA_EMAIL} already exists."
else
  gcloud iam service-accounts create "${EXTDNS_SA_NAME}" \
    --project="${PROJECT_ID}" \
    --display-name="Alethia external-dns" \
    --description="Impersonated by external-dns via GKE Workload Identity. Holds only dns.managedZones.list project-wide; every record write is granted per-environment at zone scope" \
    --quiet >/dev/null
  echo "    Created ${EXTDNS_SA_EMAIL}."
fi
gcloud projects add-iam-policy-binding "${PROJECT_ID}" \
  --member="serviceAccount:${EXTDNS_SA_EMAIL}" \
  --role="projects/${PROJECT_ID}/roles/alethiaDnsZoneList" \
  --condition=None \
  --quiet >/dev/null
echo "    Granted zone-list (names only, no records)."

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
echo "  Enter these two values in the Alethia connect sheet:"
echo ""
echo "    Project ID:      ${PROJECT_ID}"
echo "    Project Number:  ${PROJECT_NUMBER}"
echo ""
echo "  Optional — for password-free (keyless) Cloud SQL auth, also set in Alethia:"
echo ""
echo "    cloud_sql_app_service_account_email: ${APP_DB_SA_EMAIL}"
echo ""
echo "  Leave it unset and your apps keep using password authentication."
echo ""
echo "  REQUIRED if you enable DNS — external-dns cannot list Cloud DNS zones without it,"
echo "  and it will crash-loop on 403 while its Application still reports Synced:"
echo ""
echo "    external_dns_service_account_email: ${EXTDNS_SA_EMAIL}"
echo ""
echo "  (Advanced / Terraform: the full credential config is below and in ${OUTPUT_FILE}.)"
echo ""
echo "--- START CONFIG (copy everything below until END CONFIG) ---"
cat "${OUTPUT_FILE}"
echo ""
echo "--- END CONFIG ---"
