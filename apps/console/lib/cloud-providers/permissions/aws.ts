// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// AWS connector permission preflight — the I/O half (the verdict is evaluate.ts). Runs AS the connected
// role, with the short-lived session the health probe already assumes:
//   1. iam:ListRoleTags on itself → the `alethia:connector-version` tag. At or above the required
//      version → current, done (the common case costs one call).
//   2. Otherwise iam:SimulatePrincipalPolicy for every required action (the permission set grants it
//      from v1 on) → the exact list of actions the role lacks.
//   3. A role too old to simulate can still read its own policies (every least-privilege set ever
//      shipped grants ListAttachedRolePolicies/GetPolicy/GetPolicyVersion/ListRolePolicies/
//      GetRolePolicy) → the documents are evaluated locally.
// Every failure degrades to weaker evidence, never to a throw: the preflight must not become a new way
// for a plan to fail.

import {
	GetPolicyCommand,
	GetPolicyVersionCommand,
	GetRolePolicyCommand,
	IAMClient,
	ListAttachedRolePoliciesCommand,
	type ListAttachedRolePoliciesCommandOutput,
	ListRolePoliciesCommand,
	type ListRolePoliciesCommandOutput,
	ListRoleTagsCommand,
	type ListRoleTagsCommandOutput,
	SimulatePrincipalPolicyCommand,
	type SimulatePrincipalPolicyCommandOutput,
} from "@aws-sdk/client-iam";
import {
	AWS_CONNECTOR_PERMISSIONS_VERSION,
	AWS_CONNECTOR_REQUIRED_ACTIONS,
	AWS_CONNECTOR_VERSION_TAG_KEY,
} from "../generated/aws-connector-permissions";
import type { AwsSession } from "../session/aws";
import {
	type ConnectorPermissionCheck,
	actionsNotGranted,
	decideConnectorPermissions,
	parseVersionTag,
} from "./evaluate";

/** The IAM reads the preflight needs, as a seam so tests can answer them without AWS. */
export interface AwsIamPort {
	/** The role's tags (all pages). */
	roleTags(roleName: string): Promise<Map<string, string>>;
	/** The actions of `actions` the role is NOT allowed (simulated against resource `*`). */
	simulateDenied(roleArn: string, actions: readonly string[]): Promise<string[]>;
	/** The role's policy documents — attached managed (default version) and inline — parsed JSON. */
	policyDocuments(roleName: string): Promise<unknown[]>;
}

/** Actions per SimulatePrincipalPolicy call: keeps each request and response comfortably small. */
const SIMULATE_CHUNK = 100;
/** Per-call network timeout, as the health probe uses. */
const TIMEOUT_MS = 12_000;

/** The role name (last path segment) of an IAM role ARN, or null when it is not one. */
export function roleNameFromArn(roleArn: string): string | null {
	const m = roleArn.match(/^arn:aws[a-z-]*:iam::\d{12}:role\/(?:[^/]+\/)*([^/]+)$/);
	return m?.[1] ?? null;
}

/** Parses an IAM policy document as IAM returns it (URL-encoded JSON), or null. */
function decodePolicyDocument(raw: string | undefined): unknown {
	if (!raw) return null;
	try {
		return JSON.parse(decodeURIComponent(raw));
	} catch {
		return null;
	}
}

/** The SDK-backed {@link AwsIamPort}, authenticated as the connected role. */
export function sdkIamPort(session: AwsSession): AwsIamPort {
	const iam = new IAMClient({
		region: session.region,
		credentials: session.credentials,
		requestHandler: { requestTimeout: TIMEOUT_MS },
		maxAttempts: 2,
	});
	return {
		async roleTags(roleName) {
			const tags = new Map<string, string>();
			let marker: string | undefined;
			do {
				const res: ListRoleTagsCommandOutput = await iam.send(new ListRoleTagsCommand({ RoleName: roleName, Marker: marker }));
				for (const t of res.Tags ?? []) if (t.Key) tags.set(t.Key, t.Value ?? "");
				marker = res.IsTruncated ? res.Marker : undefined;
			} while (marker);
			return tags;
		},
		async simulateDenied(roleArn, actions) {
			const chunks: string[][] = [];
			for (let i = 0; i < actions.length; i += SIMULATE_CHUNK) {
				chunks.push(actions.slice(i, i + SIMULATE_CHUNK));
			}
			const denied = await Promise.all(
				chunks.map(async (chunk) => {
					const out: string[] = [];
					let marker: string | undefined;
					do {
						const res: SimulatePrincipalPolicyCommandOutput = await iam.send(
							new SimulatePrincipalPolicyCommand({
								PolicySourceArn: roleArn,
								ActionNames: chunk,
								Marker: marker,
							}),
						);
						for (const r of res.EvaluationResults ?? []) {
							if (r.EvalActionName && r.EvalDecision !== "allowed") out.push(r.EvalActionName);
						}
						marker = res.IsTruncated ? res.Marker : undefined;
					} while (marker);
					return out;
				}),
			);
			return denied.flat();
		},
		async policyDocuments(roleName) {
			const docs: unknown[] = [];
			let marker: string | undefined;
			do {
				const res: ListAttachedRolePoliciesCommandOutput = await iam.send(
					new ListAttachedRolePoliciesCommand({ RoleName: roleName, Marker: marker }),
				);
				for (const p of res.AttachedPolicies ?? []) {
					if (!p.PolicyArn) continue;
					const meta = await iam.send(new GetPolicyCommand({ PolicyArn: p.PolicyArn }));
					const versionId = meta.Policy?.DefaultVersionId;
					if (!versionId) continue;
					const v = await iam.send(
						new GetPolicyVersionCommand({ PolicyArn: p.PolicyArn, VersionId: versionId }),
					);
					docs.push(decodePolicyDocument(v.PolicyVersion?.Document));
				}
				marker = res.IsTruncated ? res.Marker : undefined;
			} while (marker);
			let inlineMarker: string | undefined;
			do {
				const res: ListRolePoliciesCommandOutput = await iam.send(
					new ListRolePoliciesCommand({ RoleName: roleName, Marker: inlineMarker }),
				);
				for (const name of res.PolicyNames ?? []) {
					const p = await iam.send(new GetRolePolicyCommand({ RoleName: roleName, PolicyName: name }));
					docs.push(decodePolicyDocument(p.PolicyDocument));
				}
				inlineMarker = res.IsTruncated ? res.Marker : undefined;
			} while (inlineMarker);
			return docs;
		},
	};
}

/** Runs a read and answers null on any failure (denied, throttled, unreachable). */
async function orNull<T>(run: () => Promise<T>): Promise<T | null> {
	try {
		return await run();
	} catch {
		return null;
	}
}

/**
 * Checks a connected AWS role against the current connector permission set. Never throws: anything it
 * cannot read lowers the evidence, and with no evidence the verdict is "unknown", which does not refuse.
 */
export async function checkAwsConnectorPermissions(
	roleArn: string,
	port: AwsIamPort,
	required: {
		version: number;
		actions: readonly string[];
		tagKey: string;
	} = {
		version: AWS_CONNECTOR_PERMISSIONS_VERSION,
		actions: AWS_CONNECTOR_REQUIRED_ACTIONS,
		tagKey: AWS_CONNECTOR_VERSION_TAG_KEY,
	},
): Promise<ConnectorPermissionCheck> {
	const roleName = roleNameFromArn(roleArn);
	if (!roleName) {
		return decideConnectorPermissions({
			requiredVersion: required.version,
			roleVersion: null,
			simulatedMissing: null,
			policyMissing: null,
		});
	}
	const tags = await orNull(() => port.roleTags(roleName));
	const roleVersion = parseVersionTag(tags?.get(required.tagKey));
	if (roleVersion !== null && roleVersion >= required.version) {
		return decideConnectorPermissions({
			requiredVersion: required.version,
			roleVersion,
			simulatedMissing: null,
			policyMissing: null,
		});
	}
	const simulatedMissing = await orNull(() => port.simulateDenied(roleArn, required.actions));
	const documents =
		simulatedMissing === null ? await orNull(() => port.policyDocuments(roleName)) : null;
	return decideConnectorPermissions({
		requiredVersion: required.version,
		roleVersion,
		simulatedMissing,
		policyMissing: documents === null ? null : actionsNotGranted(required.actions, documents),
	});
}
