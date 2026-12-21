// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// GCP connector permission preflight — the I/O half (the verdict is evaluate.ts). Runs AS the connected
// provisioner service account, with the access token the health probe already mints:
//   1. iam.serviceAccounts.get on itself → the `alethia:connector-version=N` its description carries
//      (the setup script and the OpenTofu module both write it). At or above the required version →
//      current, done.
//   2. Otherwise projects.testIamPermissions for every required permission. A caller may always test
//      its OWN permissions, so this works on a service account made by any script, however old —
//      there is no weaker fallback to need.
// Every failure degrades to "unknown", never to a throw and never to a refusal.

import {
	GCP_CONNECTOR_PERMISSIONS_VERSION,
	GCP_CONNECTOR_REQUIRED_PERMISSIONS,
	GCP_CONNECTOR_VERSION_MARKER,
} from "../generated/gcp-connector-permissions";
import { type ConnectorPermissionCheck, decideConnectorPermissions, parseVersionTag } from "./evaluate";

/** The two GCP reads the preflight needs, as a seam so tests can answer them without Google. */
export interface GcpIamPort {
	/** The service account's description, or null when it has none. */
	serviceAccountDescription(email: string): Promise<string | null>;
	/** The subset of `permissions` the caller holds on the project. */
	grantedPermissions(projectId: string, permissions: readonly string[]): Promise<string[]>;
}

/** `projects.testIamPermissions` takes at most this many permissions per call. */
const TEST_IAM_BATCH = 100;
/** Per-call network timeout, as the health probe uses. */
const TIMEOUT_MS = 12_000;

/** The provisioner's email from a WIF config's impersonation URL (`…/serviceAccounts/<email>:generateAccessToken`). */
export function serviceAccountFromImpersonationUrl(url: string | null | undefined): string | null {
	const m = url?.match(/\/serviceAccounts\/([^/:]+@[^/:]+):generateAccessToken$/);
	return m?.[1] ?? null;
}

/** Reads the version `<marker>=<N>` out of a service account description. */
export function versionFromDescription(description: string | null, marker: string): number | null {
	if (!description) return null;
	const at = description.indexOf(`${marker}=`);
	if (at < 0) return null;
	const digits = description.slice(at + marker.length + 1).match(/^\d+/);
	return parseVersionTag(digits?.[0]);
}

/** Narrows an unknown JSON body to an object so its fields can be read without casts. */
function isRecord(v: unknown): v is { [key: string]: unknown } {
	return typeof v === "object" && v !== null;
}

/** The fetch-backed {@link GcpIamPort}, authenticated with the service account's access token. */
export function restGcpPort(accessToken: string): GcpIamPort {
	/** One authenticated JSON request; throws on any non-2xx answer. */
	async function call(url: string, init?: { method: string; body: string }): Promise<unknown> {
		const res = await fetch(url, {
			method: init?.method ?? "GET",
			body: init?.body,
			headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
			signal: AbortSignal.timeout(TIMEOUT_MS),
		});
		if (!res.ok) throw new Error(`GCP returned HTTP ${res.status} for ${new URL(url).pathname}`);
		return res.json();
	}
	return {
		async serviceAccountDescription(email) {
			const body = await call(
				`https://iam.googleapis.com/v1/projects/-/serviceAccounts/${encodeURIComponent(email)}`,
			);
			return isRecord(body) && typeof body.description === "string" ? body.description : null;
		},
		async grantedPermissions(projectId, permissions) {
			const batches: string[][] = [];
			for (let i = 0; i < permissions.length; i += TEST_IAM_BATCH) {
				batches.push(permissions.slice(i, i + TEST_IAM_BATCH));
			}
			const granted = await Promise.all(
				batches.map(async (batch) => {
					const body = await call(
						`https://cloudresourcemanager.googleapis.com/v1/projects/${encodeURIComponent(projectId)}:testIamPermissions`,
						{ method: "POST", body: JSON.stringify({ permissions: batch }) },
					);
					const list = isRecord(body) ? body.permissions : undefined;
					return Array.isArray(list) ? list.filter((p): p is string => typeof p === "string") : [];
				}),
			);
			return granted.flat();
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
 * Checks a connected GCP service account against the current connector permission set. Never throws:
 * with no evidence the verdict is "unknown", which does not refuse.
 */
export async function checkGcpConnectorPermissions(
	projectId: string,
	serviceAccountEmail: string,
	port: GcpIamPort,
	required: { version: number; permissions: readonly string[]; marker: string } = {
		version: GCP_CONNECTOR_PERMISSIONS_VERSION,
		permissions: GCP_CONNECTOR_REQUIRED_PERMISSIONS,
		marker: GCP_CONNECTOR_VERSION_MARKER,
	},
): Promise<ConnectorPermissionCheck> {
	const description = await orNull(() => port.serviceAccountDescription(serviceAccountEmail));
	const roleVersion = versionFromDescription(description, required.marker);
	if (roleVersion !== null && roleVersion >= required.version) {
		return decideConnectorPermissions({
			requiredVersion: required.version,
			roleVersion,
			simulatedMissing: null,
			policyMissing: null,
		});
	}
	const granted = await orNull(() => port.grantedPermissions(projectId, required.permissions));
	const held = granted === null ? null : new Set(granted);
	return decideConnectorPermissions({
		requiredVersion: required.version,
		roleVersion,
		simulatedMissing: held === null ? null : required.permissions.filter((p) => !held.has(p)),
		policyMissing: null,
	});
}
