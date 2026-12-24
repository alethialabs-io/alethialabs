// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Connector permission preflight — what the connect flow, the health sweep and the plan/deploy gate
// call. One entry per question:
//   - aws/gcp/azure/alibabaConnectorPermissions: the verdict, for a caller that already holds
//     the cloud credential (the health probes);
//   - connectorPermissionRefusalFor(identity): authenticate, check, and say why a plan or a deploy
//     must not start — or null. Called before anything is queued, so a stale connection costs nothing.
// Clouds without a versioned permission set answer null (no refusal).

import { eq } from "drizzle-orm";
import { getServiceDb } from "@/lib/db";
import { cloudIdentities, type CloudIdentity } from "@/lib/db/schema";
import { workloadAssertionSourceConfigured, workloadSubjectFor } from "@/lib/oidc/assertion-source";
import { log } from "@/lib/observability/log";
import { ALIBABA_CONNECTOR_PERMISSIONS_VERSION } from "../generated/alibaba-connector-permissions";
import { AWS_CONNECTOR_PERMISSIONS_VERSION } from "../generated/aws-connector-permissions";
import { AZURE_CONNECTOR_PERMISSIONS_VERSION } from "../generated/azure-connector-permissions";
import { GCP_CONNECTOR_PERMISSIONS_VERSION } from "../generated/gcp-connector-permissions";
import { type AlibabaCredentials, assumeAlibabaRole } from "../session/alibaba";
import { assumeAwsRole, type AwsSession } from "../session/aws";
import { assumeAzureIdentity } from "../session/azure";
import { externalAccountClientFromWif } from "../session/gcp";
import { alibabaAckRolesFinding, checkAlibabaConnectorPermissions, ramPort } from "./alibaba";
import { checkAwsConnectorPermissions, sdkIamPort } from "./aws";
import {
	type AzureConnectorScope,
	azureConfinementBreach,
	azureConfinementRefusal,
	azureIdentityCandidates,
	azureSelfTrustFinding,
	checkAzureConnectorPermissions,
	identityIdFromToken,
	principalIdFromToken,
	restAzurePort,
} from "./azure";
import {
	type ConnectorPermissionCheck,
	type RefusalSubject,
	connectorPermissionRefusal,
	decideConnectorPermissions,
} from "./evaluate";
import { checkGcpConnectorPermissions, restGcpPort, serviceAccountFromImpersonationUrl } from "./gcp";

/** The whole check's ceiling: past it the verdict is "unknown" and nothing is refused. */
const PREFLIGHT_BUDGET_MS = 20_000;

/** The clouds that carry a versioned connector permission set. */
const VERSIONED = new Set<CloudIdentity["provider"]>(["aws", "gcp", "azure", "alibaba"]);

/** The "could not tell" verdict at a required version. */
function unknownAt(requiredVersion: number): ConnectorPermissionCheck {
	return decideConnectorPermissions({
		requiredVersion,
		roleVersion: null,
		simulatedMissing: null,
		policyMissing: null,
	});
}

/** Runs a check bounded by {@link PREFLIGHT_BUDGET_MS}; past it the verdict is "unknown". */
async function bounded(
	requiredVersion: number,
	run: () => Promise<ConnectorPermissionCheck>,
): Promise<ConnectorPermissionCheck> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<ConnectorPermissionCheck>((resolve) => {
		timer = setTimeout(() => resolve(unknownAt(requiredVersion)), PREFLIGHT_BUDGET_MS);
	});
	try {
		return await Promise.race([run(), timeout]);
	} finally {
		clearTimeout(timer);
	}
}

/** Checks an AWS role with a session already assumed into it. */
export function awsConnectorPermissions(
	session: AwsSession,
	roleArn: string,
): Promise<ConnectorPermissionCheck> {
	return bounded(AWS_CONNECTOR_PERMISSIONS_VERSION, () =>
		checkAwsConnectorPermissions(roleArn, sdkIamPort(session)),
	);
}

/** Checks a GCP provisioner service account with an access token already minted for it. */
export function gcpConnectorPermissions(
	accessToken: string,
	projectId: string,
	serviceAccountEmail: string,
): Promise<ConnectorPermissionCheck> {
	return bounded(GCP_CONNECTOR_PERMISSIONS_VERSION, () =>
		checkGcpConnectorPermissions(projectId, serviceAccountEmail, restGcpPort(accessToken)),
	);
}

/**
 * Checks an Azure managed identity with an ARM token already acquired as it, at the scope its role is
 * assigned on (the subscription, or the connection's one resource group).
 */
export function azureConnectorPermissions(
	accessToken: string,
	connection: AzureConnectorScope,
): Promise<ConnectorPermissionCheck> {
	return bounded(AZURE_CONNECTOR_PERMISSIONS_VERSION, () =>
		checkAzureConnectorPermissions(connection, principalIdFromToken(accessToken), restAzurePort(accessToken)),
	);
}

/**
 * The security finding for an Azure managed identity that can rewrite its own federated credentials, or
 * null. A finding, not a refusal: it marks the connection and names the fix, and plans still run —
 * every connection made before the setups locked the identity has it, and refusing them all would be
 * an outage, not a control. Bounded like the permission check; past the budget there is no finding.
 */
export async function azureSelfTrustFindingFor(
	accessToken: string,
	connection: AzureConnectorScope,
	clientId: string,
): Promise<string | null> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<null>((resolve) => {
		timer = setTimeout(() => resolve(null), PREFLIGHT_BUDGET_MS);
	});
	try {
		return await Promise.race([
			azureSelfTrustFinding(
				azureIdentityCandidates(connection, identityIdFromToken(accessToken)),
				clientId,
				restAzurePort(accessToken),
			),
			timeout,
		]);
	} finally {
		clearTimeout(timer);
	}
}

/**
 * The refusal for a resource-group-scoped Azure connection whose identity can write outside its group,
 * or null (confined, subscription-scoped, or not readable). Bounded like the permission check.
 */
export async function azureConfinementFinding(
	accessToken: string,
	connection: AzureConnectorScope,
	clientId: string,
): Promise<string | null> {
	if (!connection.resourceGroup) return null;
	const group = connection.resourceGroup;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<null>((resolve) => {
		timer = setTimeout(() => resolve(null), PREFLIGHT_BUDGET_MS);
	});
	try {
		const writes = await Promise.race([azureConfinementBreach(connection, restAzurePort(accessToken)), timeout]);
		return writes && writes.length > 0 ? azureConfinementRefusal(group, clientId, writes) : null;
	} finally {
		clearTimeout(timer);
	}
}

/**
 * The refusal for a deploy into an Alibaba account that lacks ACK's default service roles, or null (all
 * there, or not readable). Bounded like the permission check; past the budget there is no finding.
 */
export async function alibabaAckSetupFinding(credentials: AlibabaCredentials): Promise<string | null> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<null>((resolve) => {
		timer = setTimeout(() => resolve(null), PREFLIGHT_BUDGET_MS);
	});
	try {
		return await Promise.race([alibabaAckRolesFinding(ramPort(credentials)), timeout]);
	} catch {
		return null;
	} finally {
		clearTimeout(timer);
	}
}

/** Checks an Alibaba RAM role with STS credentials already assumed into it. */
export function alibabaConnectorPermissions(
	credentials: AlibabaCredentials,
	roleArn: string,
): Promise<ConnectorPermissionCheck> {
	return bounded(ALIBABA_CONNECTOR_PERMISSIONS_VERSION, () =>
		checkAlibabaConnectorPermissions(roleArn, ramPort(credentials)),
	);
}

/**
 * The names a probe stores in `missing_permissions` for a stale check: the permissions when they are
 * known, else the version gap (a connection stamped with an older set that could not be inspected).
 */
export function missingPermissionLabels(check: ConnectorPermissionCheck): string[] {
	if (check.status !== "stale") return [];
	if (check.missing.length > 0) return check.missing;
	const current = check.roleVersion === null ? "unversioned" : `v${check.roleVersion}`;
	return [`connector permission set v${check.requiredVersion} (this connection: ${current})`];
}

/** What the job about to start is: a deploy also checks what the cloud account needs set up for it. */
export interface PreflightOptions {
	kind?: "plan" | "deploy";
}

/**
 * Authenticates as the connection and checks it, or null when it cannot be checked at all. `blocking` is
 * a refusal that comes before the permission verdict: an Azure connection that is not confined to its
 * resource group, or — for a deploy — an Alibaba account without ACK's service roles.
 */
async function checkIdentity(
	identity: Pick<CloudIdentity, "provider" | "credentials" | "org_id">,
	options: PreflightOptions,
): Promise<{ check: ConnectorPermissionCheck; subject: RefusalSubject; blocking?: string | null } | null> {
	try {
		if (identity.provider === "aws") {
			const roleArn = identity.credentials.role_arn;
			if (!roleArn) return null;
			const session = await assumeAwsRole(identity, { purpose: "preflight" });
			return {
				check: await awsConnectorPermissions(session, roleArn),
				subject: { cloud: "AWS", principal: roleArn },
			};
		}
		if (identity.provider === "gcp") {
			const wif = identity.credentials.wif_config;
			const projectId = identity.credentials.project_id;
			const email = serviceAccountFromImpersonationUrl(wif?.service_account_impersonation_url);
			if (!wif || !projectId || !email) return null;
			const client = externalAccountClientFromWif(wif, workloadSubjectFor(identity.org_id));
			if (!client) return null;
			const token = (await client.getAccessToken()).token;
			if (!token) return null;
			return {
				check: await gcpConnectorPermissions(token, projectId, email),
				subject: { cloud: "GCP", principal: email, noun: "service account" },
			};
		}
		if (identity.provider === "azure") {
			const {
				subscription_id: subscriptionId,
				tenant_id: tenantId,
				client_id: clientId,
				resource_group: resourceGroup,
			} = identity.credentials;
			if (!subscriptionId || !tenantId || !clientId) return null;
			const token = (await assumeAzureIdentity(tenantId, clientId, workloadSubjectFor(identity.org_id)).getToken("https://management.azure.com/.default"))
				?.token;
			if (!token) return null;
			return {
				check: await azureConnectorPermissions(token, { subscriptionId, resourceGroup }),
				subject: { cloud: "Azure", principal: clientId, noun: "managed identity" },
				blocking: resourceGroup ? await azureConfinementFinding(token, { subscriptionId, resourceGroup }, clientId) : null,
			};
		}
		if (identity.provider === "alibaba") {
			const roleArn = identity.credentials.role_arn;
			if (!roleArn) return null;
			const session = await assumeAlibabaRole(identity, { purpose: "preflight" });
			if (!session.credentials) return null;
			return {
				check: await alibabaConnectorPermissions(session.credentials, roleArn),
				subject: { cloud: "Alibaba", principal: roleArn, noun: "RAM role" },
				blocking: options.kind === "deploy" ? await alibabaAckSetupFinding(session.credentials) : null,
			};
		}
	} catch {
		// Cannot authenticate: the health probe owns "disconnected"; the preflight does not refuse.
		return null;
	}
	return null;
}

/**
 * Why a plan or a deploy on this connection must not start, or null to go ahead. Refuses only a
 * connection SHOWN to be stale; one that cannot be authenticated or inspected is not refused here (the
 * health probe owns "disconnected", and the apply names what it lacks). A refusal is also written to the
 * identity — status `degraded` with the missing permissions — so the Connectors page says the same.
 */
export async function connectorPermissionRefusalFor(
	identity: Pick<CloudIdentity, "id" | "provider" | "credentials" | "org_id">,
	options: PreflightOptions = {},
): Promise<string | null> {
	if (!VERSIONED.has(identity.provider) || !workloadAssertionSourceConfigured()) return null;
	const result = await checkIdentity(identity, options);
	if (!result) return null;
	const { check, subject, blocking } = result;
	// A resource-group-scoped connection that can write outside its group is not confined: that is a
	// guarantee the connection makes, so it refuses ahead of everything else. An Alibaba account that
	// ACK cannot create a cluster in refuses a deploy the same way, before anything is spent.
	if (blocking) {
		log.warn("connector account preflight refused", { identity_id: identity.id, provider: identity.provider });
		await getServiceDb()
			.update(cloudIdentities)
			.set({ status: "degraded", missing_permissions: [blocking], last_tested_at: new Date(), updated_at: new Date() })
			.where(eq(cloudIdentities.id, identity.id))
			.catch(() => undefined);
		return blocking;
	}
	const refusal = connectorPermissionRefusal(check, subject);
	if (!refusal) return null;
	log.warn("connector permission preflight refused", {
		identity_id: identity.id,
		provider: identity.provider,
		role_version: check.roleVersion ?? undefined,
		required_version: check.requiredVersion,
		evidence: check.evidence,
		missing_permissions: check.missing.join(",") || undefined,
	});
	await getServiceDb()
		.update(cloudIdentities)
		.set({
			status: "degraded",
			missing_permissions: missingPermissionLabels(check),
			last_tested_at: new Date(),
			updated_at: new Date(),
		})
		.where(eq(cloudIdentities.id, identity.id))
		.catch(() => undefined);
	return refusal;
}

/**
 * The plan/deploy gate's entry: loads the identity a job is about to carry and asks
 * {@link connectorPermissionRefusalFor}. The caller has already authorised the identity for this actor
 * and passes its provider.
 */
export async function connectorPermissionRefusalForIdentityId(
	identityId: string,
	provider: CloudIdentity["provider"],
	options: PreflightOptions = {},
): Promise<string | null> {
	// Nothing to check for a cloud without a versioned set, or on an instance that cannot federate —
	// decided before the identity is read, so neither case costs a query.
	if (!VERSIONED.has(provider) || !workloadAssertionSourceConfigured()) return null;
	const [identity] = await getServiceDb()
		.select({
			id: cloudIdentities.id,
			provider: cloudIdentities.provider,
			credentials: cloudIdentities.credentials,
			org_id: cloudIdentities.org_id,
		})
		.from(cloudIdentities)
		.where(eq(cloudIdentities.id, identityId))
		.limit(1);
	if (!identity) return null;
	return connectorPermissionRefusalFor(identity, options);
}
