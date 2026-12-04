// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: LicenseRef-Alethia-Commercial

// The SCIM module's instance settings and the SCIM-shaped refusal every part of it answers with.

import { APIError } from "better-auth/api";

/**
 * The instance secret that keys the plugin's credential digests (editions identity spec §8). SCIM
 * is off on an instance where it is unset: no plugin is mounted, so every SCIM path answers 404
 * and just-in-time provisioning is unaffected.
 */
export const SCIM_SECRET_ENV = "SCIM_CREDENTIAL_HASH_SECRET";

/** The plugin refuses a digest secret shorter than this. */
const MIN_SECRET_LENGTH = 32;

/** At most two live credentials per connection: the current one and its rotation (Q15). */
export const MAX_LIVE_CREDENTIALS = 2;

/** The SCIM error schema (RFC 7644 §3.12), which the plugin passes through unchanged. */
const SCIM_ERROR_SCHEMA = "urn:ietf:params:scim:api:messages:2.0:Error";

/**
 * The credential digest secret, or null when SCIM is off on this instance. A value shorter than
 * the plugin accepts is treated as unset and said once, rather than crashing the auth server.
 */
export function scimCredentialSecret(env: NodeJS.ProcessEnv = process.env): string | null {
	const value = env[SCIM_SECRET_ENV]?.trim();
	if (!value) return null;
	if (value.length < MIN_SECRET_LENGTH) {
		if (!warnedShortSecret) {
			warnedShortSecret = true;
			console.warn(
				`[scim] ${SCIM_SECRET_ENV} is shorter than ${MIN_SECRET_LENGTH} characters — SCIM provisioning is off.`,
			);
		}
		return null;
	}
	return value;
}

/** Whether the short-secret warning has been said in this process. */
let warnedShortSecret = false;

/** The HTTP statuses this module refuses a SCIM request with. */
type ScimRefusalStatus = "BAD_REQUEST" | "FORBIDDEN" | "NOT_FOUND" | "CONFLICT";

const STATUS_CODES: Record<ScimRefusalStatus, number> = {
	BAD_REQUEST: 400,
	FORBIDDEN: 403,
	NOT_FOUND: 404,
	CONFLICT: 409,
};

/**
 * A refusal in the SCIM error shape: `{ schemas, status, detail }`. The plugin's after-hook passes a
 * body that already carries the SCIM error schema through as it is, so the identity provider reads
 * `detail` verbatim.
 */
export function scimRefusal(status: ScimRefusalStatus, detail: string, scimType?: string): APIError {
	const error = new APIError(status, {
		schemas: [SCIM_ERROR_SCHEMA],
		status: String(STATUS_CODES[status]),
		detail,
		...(scimType ? { scimType } : {}),
	});
	error.message = detail;
	return error;
}
