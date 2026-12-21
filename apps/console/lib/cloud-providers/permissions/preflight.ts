// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Connector permission preflight — what the connect flow, the health sweep and the plan/deploy gate
// call. One entry per question:
//   - awsConnectorPermissions(session, roleArn): the verdict, for a caller that already holds a session
//     (the health probe);
//   - connectorPermissionRefusalFor(identity): assume the role, check, and say why a plan or a deploy
//     must not start — or null. Called before anything is queued, so a stale connection costs nothing.
// Only AWS carries a versioned permission set today; every other cloud answers null (no refusal).

import { eq } from "drizzle-orm";
import { getServiceDb } from "@/lib/db";
import { cloudIdentities, type CloudIdentity } from "@/lib/db/schema";
import { log } from "@/lib/observability/log";
import { assumeAwsRole, awsConfigured, type AwsSession } from "../session/aws";
import { checkAwsConnectorPermissions, sdkIamPort } from "./aws";
import {
	type ConnectorPermissionCheck,
	connectorPermissionRefusal,
	decideConnectorPermissions,
} from "./evaluate";
import { AWS_CONNECTOR_PERMISSIONS_VERSION } from "../generated/aws-connector-permissions";

/** The whole check's ceiling: past it the verdict is "unknown" and nothing is refused. */
const PREFLIGHT_BUDGET_MS = 20_000;

/** The "could not tell" verdict for AWS. */
function unknownAws(): ConnectorPermissionCheck {
	return decideConnectorPermissions({
		requiredVersion: AWS_CONNECTOR_PERMISSIONS_VERSION,
		roleVersion: null,
		simulatedMissing: null,
		policyMissing: null,
	});
}

/** Checks an AWS role with a session already assumed into it, bounded by {@link PREFLIGHT_BUDGET_MS}. */
export async function awsConnectorPermissions(
	session: AwsSession,
	roleArn: string,
): Promise<ConnectorPermissionCheck> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<ConnectorPermissionCheck>((resolve) => {
		timer = setTimeout(() => resolve(unknownAws()), PREFLIGHT_BUDGET_MS);
	});
	try {
		return await Promise.race([
			checkAwsConnectorPermissions(roleArn, sdkIamPort(session)),
			timeout,
		]);
	} finally {
		clearTimeout(timer);
	}
}

/**
 * The names a probe stores in `missing_permissions` for a stale check: the actions when they are
 * known, else the version gap (a role tagged with an older set that could not be inspected).
 */
export function missingPermissionLabels(check: ConnectorPermissionCheck): string[] {
	if (check.status !== "stale") return [];
	if (check.missing.length > 0) return check.missing;
	const role = check.roleVersion === null ? "unversioned" : `v${check.roleVersion}`;
	return [`connector permission set v${check.requiredVersion} (this role: ${role})`];
}

/**
 * Why a plan or a deploy on this connection must not start, or null to go ahead. Refuses only a role
 * SHOWN to be stale; a role that cannot be assumed or inspected is not refused here (the health probe
 * owns "disconnected", and the apply names what it lacks). A refusal is also written to the identity —
 * status `degraded` with the missing actions — so the Connectors page says the same thing.
 */
export async function connectorPermissionRefusalFor(
	identity: Pick<CloudIdentity, "id" | "provider" | "credentials" | "org_id">,
): Promise<string | null> {
	if (identity.provider !== "aws") return null;
	const roleArn = identity.credentials.role_arn;
	if (!roleArn || !awsConfigured()) return null;
	let session: AwsSession;
	try {
		session = await assumeAwsRole(identity, { purpose: "preflight" });
	} catch {
		return null;
	}
	const check = await awsConnectorPermissions(session, roleArn);
	const refusal = connectorPermissionRefusal(check, { cloud: "AWS", principal: roleArn });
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
): Promise<string | null> {
	// Nothing to check for a cloud without a versioned set, or on an instance that cannot federate —
	// decided before the identity is read, so neither case costs a query.
	if (provider !== "aws" || !awsConfigured()) return null;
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
	return connectorPermissionRefusalFor(identity);
}
