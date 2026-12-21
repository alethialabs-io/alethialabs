// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Azure connector permission preflight — the I/O half (the verdict is evaluate.ts). Runs AS the
// connected managed identity, with the ARM token the health probe already acquires:
//   1. The "Alethia Provisioner" role definition's description carries `alethia:connector-version=N`
//      (both setups write it; reading it needs roleDefinitions/read, which every version granted). At
//      or above the required version → current, done.
//   2. Otherwise the caller's EFFECTIVE permissions on the subscription (Microsoft.Authorization/
//      permissions — a principal may always list its own), evaluated against every required action
//      and data action; and the ABAC condition on its role assignments, which must let it assign each
//      built-in role the templates assign. That condition is what drifted before (#2262: the two Key
//      Vault crypto roles were in main.tf and missing from the script, so every KMS deploy 403'd).
// Every failure degrades to "unknown", never to a throw and never to a refusal.

import {
	AZURE_CONNECTOR_ASSIGNABLE_ROLES,
	AZURE_CONNECTOR_PERMISSIONS_VERSION,
	AZURE_CONNECTOR_REQUIRED_ACTIONS,
	AZURE_CONNECTOR_REQUIRED_DATA_ACTIONS,
	AZURE_CONNECTOR_ROLE_NAME,
	AZURE_CONNECTOR_VERSION_MARKER,
} from "../generated/azure-connector-permissions";
import {
	type ConnectorPermissionCheck,
	actionMatches,
	decideConnectorPermissions,
} from "./evaluate";
import { versionFromDescription } from "./gcp";

/** One entry of ARM's effective-permissions answer. */
export interface AzurePermissionEntry {
	actions: string[];
	notActions: string[];
	dataActions: string[];
	notDataActions: string[];
}

/** The ARM reads the preflight needs, as a seam so tests can answer them without Azure. */
export interface AzureArmPort {
	/** The description of the custom role with this name at the subscription, or null. */
	roleDescription(subscriptionId: string, roleName: string): Promise<string | null>;
	/** The caller's effective permissions on the subscription. */
	permissions(subscriptionId: string): Promise<AzurePermissionEntry[]>;
	/** The ABAC conditions on the principal's role assignments (null = an unconditioned assignment). */
	assignmentConditions(subscriptionId: string, principalId: string): Promise<(string | null)[]>;
}

const ARM = "https://management.azure.com";
/** Per-call network timeout, as the health probe uses. */
const TIMEOUT_MS = 12_000;

/** Narrows an unknown JSON value to an object so its fields can be read without casts. */
function isRecord(v: unknown): v is { [key: string]: unknown } {
	return typeof v === "object" && v !== null;
}

/** A string array field of an unknown object, or []. */
function strings(v: unknown): string[] {
	return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
}

/** The `value` array of an ARM list answer. */
function values(body: unknown): unknown[] {
	return isRecord(body) && Array.isArray(body.value) ? body.value : [];
}

/** The object id (`oid`) of the principal an ARM access token was issued to, or null. */
export function principalIdFromToken(token: string): string | null {
	const payload = token.split(".")[1];
	if (!payload) return null;
	try {
		const claims: unknown = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
		return isRecord(claims) && typeof claims.oid === "string" ? claims.oid : null;
	} catch {
		return null;
	}
}

/** The fetch-backed {@link AzureArmPort}, authenticated with the managed identity's ARM token. */
export function restAzurePort(accessToken: string): AzureArmPort {
	/** One authenticated ARM GET; throws on any non-2xx answer. */
	async function get(path: string): Promise<unknown> {
		const res = await fetch(`${ARM}${path}`, {
			headers: { Authorization: `Bearer ${accessToken}` },
			signal: AbortSignal.timeout(TIMEOUT_MS),
		});
		if (!res.ok) throw new Error(`Azure ARM returned HTTP ${res.status}`);
		return res.json();
	}
	return {
		async roleDescription(subscriptionId, roleName) {
			const filter = encodeURIComponent(`roleName eq '${roleName}'`);
			const body = await get(
				`/subscriptions/${subscriptionId}/providers/Microsoft.Authorization/roleDefinitions?$filter=${filter}&api-version=2022-04-01`,
			);
			for (const def of values(body)) {
				if (isRecord(def) && isRecord(def.properties) && typeof def.properties.description === "string") {
					return def.properties.description;
				}
			}
			return null;
		},
		async permissions(subscriptionId) {
			const body = await get(
				`/subscriptions/${subscriptionId}/providers/Microsoft.Authorization/permissions?api-version=2022-04-01`,
			);
			return values(body).filter(isRecord).map((p) => ({
				actions: strings(p.actions),
				notActions: strings(p.notActions),
				dataActions: strings(p.dataActions),
				notDataActions: strings(p.notDataActions),
			}));
		},
		async assignmentConditions(subscriptionId, principalId) {
			const filter = encodeURIComponent(`principalId eq '${principalId}'`);
			const body = await get(
				`/subscriptions/${subscriptionId}/providers/Microsoft.Authorization/roleAssignments?$filter=${filter}&api-version=2022-04-01`,
			);
			return values(body)
				.filter(isRecord)
				.map((a) => (isRecord(a.properties) && typeof a.properties.condition === "string" ? a.properties.condition : null));
		},
	};
}

/**
 * The required actions the effective permissions do not grant. An entry grants an action when one of
 * its actions matches it and none of its notActions does (entries are separate assignments, so one
 * entry's subtraction never removes another's grant). A required PATTERN is matched literally, so
 * `Microsoft.Network/virtualNetworks/*` is covered by itself, by `Microsoft.Network/*` or by `*`.
 */
export function azureActionsNotGranted(
	required: readonly string[],
	entries: readonly AzurePermissionEntry[],
	plane: "control" | "data",
): string[] {
	return required.filter(
		(a) =>
			!entries.some((e) => {
				const allow = plane === "control" ? e.actions : e.dataActions;
				const deny = plane === "control" ? e.notActions : e.notDataActions;
				return allow.some((p) => actionMatches(p, a)) && !deny.some((p) => actionMatches(p, a));
			}),
	);
}

/**
 * The built-in roles the assignments' ABAC conditions do not let the provisioner assign, as labels.
 * An assignment with no condition is unconstrained, so it constrains nothing.
 */
export function assignableRolesMissing(
	conditions: readonly (string | null)[],
	roles: readonly { id: string; name: string }[],
): string[] {
	if (conditions.length === 0 || conditions.some((c) => c === null)) return [];
	const text = conditions.join("\n").toLowerCase();
	return roles
		.filter((r) => !text.includes(r.id.toLowerCase()))
		.map((r) => `Microsoft.Authorization/roleAssignments/write for ${r.name} (${r.id})`);
}

/** Runs a read and answers null on any failure. */
async function orNull<T>(run: () => Promise<T>): Promise<T | null> {
	try {
		return await run();
	} catch {
		return null;
	}
}

/**
 * Checks a connected Azure managed identity against the current connector permission set. Never
 * throws: with no evidence the verdict is "unknown", which does not refuse.
 */
export async function checkAzureConnectorPermissions(
	subscriptionId: string,
	principalId: string | null,
	port: AzureArmPort,
): Promise<ConnectorPermissionCheck> {
	const description = await orNull(() => port.roleDescription(subscriptionId, AZURE_CONNECTOR_ROLE_NAME));
	const roleVersion = versionFromDescription(description, AZURE_CONNECTOR_VERSION_MARKER);
	const decide = (simulatedMissing: string[] | null) =>
		decideConnectorPermissions({
			requiredVersion: AZURE_CONNECTOR_PERMISSIONS_VERSION,
			roleVersion,
			simulatedMissing,
			policyMissing: null,
		});
	if (roleVersion !== null && roleVersion >= AZURE_CONNECTOR_PERMISSIONS_VERSION) return decide(null);

	const entries = await orNull(() => port.permissions(subscriptionId));
	if (entries === null) return decide(null);
	const conditions = principalId
		? await orNull(() => port.assignmentConditions(subscriptionId, principalId))
		: null;
	return decide([
		...azureActionsNotGranted(AZURE_CONNECTOR_REQUIRED_ACTIONS, entries, "control"),
		...azureActionsNotGranted(AZURE_CONNECTOR_REQUIRED_DATA_ACTIONS, entries, "data"),
		...(conditions === null ? [] : assignableRolesMissing(conditions, AZURE_CONNECTOR_ASSIGNABLE_ROLES)),
	]);
}
