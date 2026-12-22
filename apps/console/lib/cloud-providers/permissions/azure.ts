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
//
// A resource-group-scoped connection (the setup's ALETHIA_AZURE_RESOURCE_GROUP) is checked at THAT
// scope: its role is named for the group (role names are unique per tenant), it is assignable only
// there, and it subtracts AZURE_CONNECTOR_RESOURCE_GROUP_NOT_ACTIONS — so those are not required of it.
// Every read below is made at the scope the role was assigned on, which a group-scoped identity can
// make; the same reads at the subscription would 403 and leave the verdict "unknown".

import {
	AZURE_CONNECTOR_ASSIGNABLE_ROLES,
	AZURE_CONNECTOR_PERMISSIONS_VERSION,
	AZURE_CONNECTOR_REQUIRED_ACTIONS,
	AZURE_CONNECTOR_REQUIRED_DATA_ACTIONS,
	AZURE_CONNECTOR_RESOURCE_GROUP_NOT_ACTIONS,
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

/**
 * The ARM reads the preflight needs, as a seam so tests can answer them without Azure. `scope` is the
 * ARM scope the role is assigned on: `/subscriptions/<id>` or `/subscriptions/<id>/resourceGroups/<rg>`.
 */
export interface AzureArmPort {
	/** The description of the custom role with this name visible at the scope, or null. */
	roleDescription(scope: string, roleName: string): Promise<string | null>;
	/** The caller's effective permissions at the scope. */
	permissions(scope: string): Promise<AzurePermissionEntry[]>;
	/** The ABAC conditions on the principal's role assignments at the scope (null = an unconditioned assignment). */
	assignmentConditions(scope: string, principalId: string): Promise<(string | null)[]>;
	/** The client id of the managed identity with this ARM id; throws when it cannot be read. */
	identityClientId(identityId: string): Promise<string | null>;
	/** The levels of the management locks on this resource (`ReadOnly`, `CanNotDelete`). */
	lockLevels(resourceId: string): Promise<string[]>;
}

/** Where a connection's role is assigned: the subscription, or one resource group in it. */
export interface AzureConnectorScope {
	subscriptionId: string;
	/** The resource group of a resource-group-scoped connection; null or "" for the subscription scope. */
	resourceGroup?: string | null;
}

/** The ARM scope path of a connection's role assignment. */
export function azureScopePath({ subscriptionId, resourceGroup }: AzureConnectorScope): string {
	return resourceGroup
		? `/subscriptions/${subscriptionId}/resourceGroups/${encodeURIComponent(resourceGroup)}`
		: `/subscriptions/${subscriptionId}`;
}

/**
 * The custom role's name as the setups create it. Role names are unique across a tenant, so the
 * resource-group scope's carries its group and the first 8 characters of its subscription — the same
 * string alethia-azure-setup.sh (`ROLE_NAME=`) and main.tf (`provisioner_role_name`) build.
 */
export function azureConnectorRoleName({ subscriptionId, resourceGroup }: AzureConnectorScope): string {
	return resourceGroup
		? `${AZURE_CONNECTOR_ROLE_NAME} - ${resourceGroup} (${subscriptionId.slice(0, 8)})`
		: AZURE_CONNECTOR_ROLE_NAME;
}

/** The control-plane actions a connection at this scope must hold. */
export function azureRequiredActions({ resourceGroup }: AzureConnectorScope): readonly string[] {
	if (!resourceGroup) return AZURE_CONNECTOR_REQUIRED_ACTIONS;
	const subtracted = new Set(AZURE_CONNECTOR_RESOURCE_GROUP_NOT_ACTIONS);
	return AZURE_CONNECTOR_REQUIRED_ACTIONS.filter((a) => !subtracted.has(a));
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

/** One string claim of an ARM access token, or null. */
function tokenClaim(token: string, name: string): string | null {
	const payload = token.split(".")[1];
	if (!payload) return null;
	try {
		const claims: unknown = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
		const value = isRecord(claims) ? claims[name] : undefined;
		return typeof value === "string" ? value : null;
	} catch {
		return null;
	}
}

/** The object id (`oid`) of the principal an ARM access token was issued to, or null. */
export function principalIdFromToken(token: string): string | null {
	return tokenClaim(token, "oid");
}

/**
 * The ARM resource id of the managed identity a token was issued to (`xms_mirid`), or null. Entra
 * stamps it on managed-identity tokens; nothing here depends on it being present.
 */
export function identityIdFromToken(token: string): string | null {
	const id = tokenClaim(token, "xms_mirid");
	return id && /\/providers\/Microsoft\.ManagedIdentity\/userAssignedIdentities\/[^/]+$/i.test(id) ? id : null;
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
		async roleDescription(scope, roleName) {
			// OData string literal: a quote is escaped by doubling it (a group name may not contain one,
			// but the filter must not be the thing that decides that).
			const filter = encodeURIComponent(`roleName eq '${roleName.replaceAll("'", "''")}'`);
			const body = await get(
				`${scope}/providers/Microsoft.Authorization/roleDefinitions?$filter=${filter}&api-version=2022-04-01`,
			);
			for (const def of values(body)) {
				if (isRecord(def) && isRecord(def.properties) && typeof def.properties.description === "string") {
					return def.properties.description;
				}
			}
			return null;
		},
		async permissions(scope) {
			const body = await get(`${scope}/providers/Microsoft.Authorization/permissions?api-version=2022-04-01`);
			return values(body).filter(isRecord).map((p) => ({
				actions: strings(p.actions),
				notActions: strings(p.notActions),
				dataActions: strings(p.dataActions),
				notDataActions: strings(p.notDataActions),
			}));
		},
		async identityClientId(identityId) {
			const body = await get(`${identityId}?api-version=2023-01-31`);
			return isRecord(body) && isRecord(body.properties) && typeof body.properties.clientId === "string"
				? body.properties.clientId
				: null;
		},
		async lockLevels(resourceId) {
			const body = await get(`${resourceId}/providers/Microsoft.Authorization/locks?api-version=2016-09-01`);
			return values(body)
				.filter(isRecord)
				.map((l) => (isRecord(l.properties) && typeof l.properties.level === "string" ? l.properties.level : ""))
				.filter((level) => level !== "");
		},
		async assignmentConditions(scope, principalId) {
			const filter = encodeURIComponent(`principalId eq '${principalId}'`);
			const body = await get(
				`${scope}/providers/Microsoft.Authorization/roleAssignments?$filter=${filter}&api-version=2022-04-01`,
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
 * Checks a connected Azure managed identity against the current connector permission set, at the
 * scope its role is assigned on (the subscription, or one resource group). Never
 * throws: with no evidence the verdict is "unknown", which does not refuse.
 */
export async function checkAzureConnectorPermissions(
	connection: AzureConnectorScope,
	principalId: string | null,
	port: AzureArmPort,
): Promise<ConnectorPermissionCheck> {
	const scope = azureScopePath(connection);
	const description = await orNull(() => port.roleDescription(scope, azureConnectorRoleName(connection)));
	const roleVersion = versionFromDescription(description, AZURE_CONNECTOR_VERSION_MARKER);
	const decide = (simulatedMissing: string[] | null) =>
		decideConnectorPermissions({
			requiredVersion: AZURE_CONNECTOR_PERMISSIONS_VERSION,
			roleVersion,
			simulatedMissing,
			policyMissing: null,
		});
	if (roleVersion !== null && roleVersion >= AZURE_CONNECTOR_PERMISSIONS_VERSION) return decide(null);

	const entries = await orNull(() => port.permissions(scope));
	if (entries === null) return decide(null);
	const conditions = principalId
		? await orNull(() => port.assignmentConditions(scope, principalId))
		: null;
	return decide([
		...azureActionsNotGranted(azureRequiredActions(connection), entries, "control"),
		...azureActionsNotGranted(AZURE_CONNECTOR_REQUIRED_DATA_ACTIONS, entries, "data"),
		...(conditions === null ? [] : assignableRolesMissing(conditions, AZURE_CONNECTOR_ASSIGNABLE_ROLES)),
	]);
}

/** The action that would let an identity add a trust to itself. */
export const AZURE_FEDERATED_CREDENTIAL_WRITE =
	"Microsoft.ManagedIdentity/userAssignedIdentities/federatedIdentityCredentials/write";

/** The name both setups give the connector's managed identity, and the group they put it in. */
const CONNECTOR_IDENTITY_NAME = "alethia-provisioner";
const CONNECTOR_IDENTITY_GROUP = "alethia-connector";

/**
 * Where the connection's managed identity may be, most certain first: the id the token names, then the
 * setups' own default (its own group), then the scoped group an earlier setup used. Each candidate is
 * confirmed by its client id before anything is concluded about it.
 */
export function azureIdentityCandidates(connection: AzureConnectorScope, tokenIdentityId: string | null): string[] {
	const at = (group: string) =>
		`/subscriptions/${connection.subscriptionId}/resourceGroups/${encodeURIComponent(group)}/providers/Microsoft.ManagedIdentity/userAssignedIdentities/${CONNECTOR_IDENTITY_NAME}`;
	const candidates = [tokenIdentityId, at(CONNECTOR_IDENTITY_GROUP), connection.resourceGroup ? at(connection.resourceGroup) : null];
	return [...new Set(candidates.filter((c): c is string => c !== null))];
}

/** The finding text, shown on the connection and stored with its missing permissions. */
export const AZURE_SELF_TRUST_FINDING =
	"Security: this managed identity can write its own federated credentials (nothing locks it), so the provisioner could add a trust to itself. Re-run the setup: it locks the identity.";

/**
 * Whether the connection's managed identity can rewrite its own trust: its effective permissions on
 * ITSELF include federated-credential write, and no ReadOnly lock on it overrides that. RBAC cannot say
 * the provisioner may write the trusts of the identities the templates create but not its own, so the
 * setups lock the identity instead; this is the check that the lock is there.
 *
 * Returns the finding, or null — for a safe identity AND when the identity cannot be found or read
 * (no evidence is not a finding). Never throws.
 */
export async function azureSelfTrustFinding(
	candidates: readonly string[],
	clientId: string,
	port: AzureArmPort,
): Promise<string | null> {
	for (const identityId of candidates) {
		const found = await orNull(() => port.identityClientId(identityId));
		if (!found || found.toLowerCase() !== clientId.toLowerCase()) continue;
		const entries = await orNull(() => port.permissions(identityId));
		if (entries === null) return null;
		if (azureActionsNotGranted([AZURE_FEDERATED_CREDENTIAL_WRITE], entries, "control").length > 0) return null;
		const locks = await orNull(() => port.lockLevels(identityId));
		if (locks?.some((level) => level.toLowerCase() === "readonly")) return null;
		return AZURE_SELF_TRUST_FINDING;
	}
	return null;
}

/**
 * The write actions a resource-group-scoped connection's identity holds ABOVE its group, or null when
 * that cannot be read (or the connection is subscription-scoped). Read from the identity's effective
 * permissions at the subscription, which carry exactly the assignments at the subscription and above
 * (management groups) — so the group's own role, the identity's Reader on itself and the read-only
 * catalog role never appear as writes here. An entry's subtractions apply to that entry only.
 *
 * Any write here means the connection is not confined to its group: a deploy could create or change
 * resources outside it (beta run 2026-12-22: a subscription-wide assignment left from an earlier
 * subscription-scoped setup). The caller refuses plans and deploys on it.
 */
export async function azureConfinementBreach(
	connection: AzureConnectorScope,
	port: AzureArmPort,
): Promise<string[] | null> {
	if (!connection.resourceGroup) return null;
	const entries = await orNull(() => port.permissions(`/subscriptions/${connection.subscriptionId}`));
	if (entries === null) return null;
	const isRead = (a: string) => /\/read$/i.test(a);
	const writes = new Set<string>();
	for (const e of entries) {
		for (const a of e.actions) {
			if (!isRead(a) && !e.notActions.some((n) => actionMatches(n, a))) writes.add(a);
		}
		for (const a of e.dataActions) {
			if (!isRead(a) && !e.notDataActions.some((n) => actionMatches(n, a))) writes.add(a);
		}
	}
	return [...writes].sort();
}

/** The refusal for a resource-group-scoped connection that is not confined to its group. */
export function azureConfinementRefusal(resourceGroup: string, clientId: string, writes: readonly string[]): string {
	const shown = writes.slice(0, 3).join(", ");
	const more = writes.length > 3 ? ` and ${writes.length - 3} more` : "";
	return `This Azure connection is scoped to resource group ${resourceGroup}, but its managed identity (${clientId}) can also write outside it (${shown}${more}), through a role assignment on the subscription or above. Plans and deploys on it are refused until that assignment is removed: list them with \`az role assignment list --assignee ${clientId} --all\`, or re-run the setup with ALETHIA_AZURE_RESOURCE_GROUP=${resourceGroup}, which removes Alethia's own and names the rest.`;
}
