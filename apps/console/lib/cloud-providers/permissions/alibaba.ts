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

import OpenApiClient, * as $OpenApi from "@alicloud/openapi-client";
import * as $Util from "@alicloud/tea-util";
import {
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
}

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
