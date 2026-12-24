// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Alibaba connector permission preflight — the I/O half (the verdict is evaluate.ts). Runs AS the
// connected RAM role, with the STS credentials the health probe already assumes:
//   1. ram:GetRole on itself → the `alethia:connector-version=N` its description carries (both setups
//      write it). At or above the required version → current, done.
//   2. Otherwise ram:ListPoliciesForRole + ram:GetPolicy → the role's own policy documents, evaluated
//      locally (Alibaba has no policy simulator). Permission set v1 grants these reads; a role made
//      before it cannot read itself, so it reads as "unknown" — never refused — and every later
//      version bump is caught, because v1 onward can.
// Every failure degrades to "unknown", never to a throw and never to a refusal.
//
// Separately, before a DEPLOY: the account's ACK default service roles (alibabaAckRolesFinding). They are
// account set-up, not a permission of the role — ACK makes them at its first-use authorization, the setup
// script makes them — and a fresh account without them failed its first deploy at CreateCluster, after the
// network was built (ErrManagedSecurityRoleNotAttach, EntityNotExist.Role). The role may read any role
// (ram:GetRole, permission set v1), so this is one read per role; only a role RAM says does not exist
// counts, and any other answer is "could not tell", which refuses nothing.

import OpenApiClient, * as $OpenApi from "@alicloud/openapi-client";
import * as $Util from "@alicloud/tea-util";
import {
	ALIBABA_ACK_REQUIRED_SERVICE_ROLES,
	ALIBABA_CONNECTOR_PERMISSIONS_VERSION,
	ALIBABA_CONNECTOR_REQUIRED_ACTIONS,
	ALIBABA_CONNECTOR_VERSION_MARKER,
} from "../generated/alibaba-connector-permissions";
import type { AlibabaCredentials } from "../session/alibaba";
import { type ConnectorPermissionCheck, actionsNotGranted, decideConnectorPermissions } from "./evaluate";
import { versionFromDescription } from "./gcp";

/** The RAM reads the preflight needs, as a seam so tests can answer them without Alibaba. */
export interface AlibabaRamPort {
	/** The role's description, or null. */
	roleDescription(roleName: string): Promise<string | null>;
	/** The role's attached policy documents (default versions), parsed JSON. */
	policyDocuments(roleName: string): Promise<unknown[]>;
	/** Whether a RAM role exists in the account: false only when RAM says it does not, null when unknown. */
	roleExists(roleName: string): Promise<boolean | null>;
}

/** RAM's error code for a role that does not exist. */
const ROLE_NOT_FOUND = "EntityNotExist.Role";

/** The role name of a RAM role ARN (`acs:ram::<account>:role/<name>`), or null. */
export function ramRoleNameFromArn(roleArn: string): string | null {
	return roleArn.match(/^acs:ram::\d+:role\/([^/]+)$/)?.[1] ?? null;
}

/** Narrows an unknown value to an object so its fields can be read without casts. */
function isRecord(v: unknown): v is { [key: string]: unknown } {
	return typeof v === "object" && v !== null;
}

/** The body of an OpenAPI response. */
function bodyOf(response: unknown): { [key: string]: unknown } {
	return isRecord(response) && isRecord(response.body) ? response.body : {};
}

/** The OpenAPI-backed {@link AlibabaRamPort}, authenticated with the role's STS credentials. */
export function ramPort(credentials: AlibabaCredentials): AlibabaRamPort {
	const client = new OpenApiClient(
		new $OpenApi.Config({
			accessKeyId: credentials.accessKeyId,
			accessKeySecret: credentials.accessKeySecret,
			securityToken: credentials.securityToken,
			endpoint: "ram.aliyuncs.com",
			readTimeout: 12_000,
			connectTimeout: 5_000,
		}),
	);
	/** One RAM RPC call. */
	async function rpc(action: string, query: { [key: string]: string }) {
		const params = new $OpenApi.Params({
			action,
			version: "2015-05-01",
			protocol: "HTTPS",
			pathname: "/",
			method: "POST",
			authType: "AK",
			style: "RPC",
			reqBodyType: "formData",
			bodyType: "json",
		});
		const response: unknown = await client.callApi(
			params,
			new $OpenApi.OpenApiRequest({ query }),
			new $Util.RuntimeOptions({}),
		);
		return bodyOf(response);
	}
	return {
		async roleDescription(roleName) {
			const body = await rpc("GetRole", { RoleName: roleName });
			return isRecord(body.Role) && typeof body.Role.Description === "string" ? body.Role.Description : null;
		},
		async policyDocuments(roleName) {
			const body = await rpc("ListPoliciesForRole", { RoleName: roleName });
			const list = isRecord(body.Policies) && Array.isArray(body.Policies.Policy) ? body.Policies.Policy : [];
			const docs: unknown[] = [];
			for (const p of list) {
				if (!isRecord(p) || typeof p.PolicyName !== "string" || typeof p.PolicyType !== "string") continue;
				const policy = await rpc("GetPolicy", { PolicyName: p.PolicyName, PolicyType: p.PolicyType });
				const doc = isRecord(policy.DefaultPolicyVersion) ? policy.DefaultPolicyVersion.PolicyDocument : undefined;
				if (typeof doc !== "string") continue;
				try {
					docs.push(JSON.parse(doc));
				} catch {
					// An unparseable document is skipped; the evaluator treats "nothing parsed" as unknown.
				}
			}
			return docs;
		},
		async roleExists(roleName) {
			try {
				await rpc("GetRole", { RoleName: roleName });
				return true;
			} catch (error) {
				return isRecord(error) && error.code === ROLE_NOT_FOUND ? false : null;
			}
		},
	};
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
 * Checks a connected Alibaba RAM role against the current connector permission set. Never throws:
 * with no evidence the verdict is "unknown", which does not refuse.
 */
export async function checkAlibabaConnectorPermissions(
	roleArn: string,
	port: AlibabaRamPort,
): Promise<ConnectorPermissionCheck> {
	const roleName = ramRoleNameFromArn(roleArn);
	const description = roleName ? await orNull(() => port.roleDescription(roleName)) : null;
	const roleVersion = versionFromDescription(description, ALIBABA_CONNECTOR_VERSION_MARKER);
	const decide = (policyMissing: string[] | null) =>
		decideConnectorPermissions({
			requiredVersion: ALIBABA_CONNECTOR_PERMISSIONS_VERSION,
			roleVersion,
			simulatedMissing: null,
			policyMissing,
		});
	if (!roleName || (roleVersion !== null && roleVersion >= ALIBABA_CONNECTOR_PERMISSIONS_VERSION)) {
		return decide(null);
	}
	const docs = await orNull(() => port.policyDocuments(roleName));
	return decide(docs === null ? null : actionsNotGranted(ALIBABA_CONNECTOR_REQUIRED_ACTIONS, docs));
}

/**
 * The required ACK default service roles the account is SHOWN to lack — RAM answered "does not exist" —
 * in the order the setup lists them. A role whose read failed any other way is not counted.
 */
export async function missingAckServiceRoles(port: Pick<AlibabaRamPort, "roleExists">): Promise<string[]> {
	const found = await Promise.all(
		ALIBABA_ACK_REQUIRED_SERVICE_ROLES.map(async (name) => ({ name, exists: await orNull(() => port.roleExists(name)) })),
	);
	return found.filter((r) => r.exists === false).map((r) => r.name);
}

/** The refusal for an account missing ACK service roles, naming them and the two ways to fix it. */
export function alibabaAckRolesRefusal(missing: readonly string[]): string {
	const roles = missing.length === 1 ? `the ACK service role ${missing[0]}` : `${missing.length} ACK service roles (${missing.join(", ")})`;
	return (
		`This Alibaba Cloud account is not set up for ACK yet: it is missing ${roles}, so ACK would refuse to ` +
		"create the cluster after the network was built. Nothing was deployed. Run the Alibaba connection setup " +
		"again (it activates ACK and creates the roles), or open https://cs.console.alibabacloud.com once as the account " +
		"owner and accept its authorization prompt, then deploy again."
	);
}

/** The ACK set-up refusal for a deploy on this account, or null when nothing is shown missing. */
export async function alibabaAckRolesFinding(port: Pick<AlibabaRamPort, "roleExists">): Promise<string | null> {
	const missing = await missingAckServiceRoles(port);
	return missing.length > 0 ? alibabaAckRolesRefusal(missing) : null;
}
