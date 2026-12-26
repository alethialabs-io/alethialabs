// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// "Cloud account failing" (alert catalogue #12, `system.cloud_connection.failing`). One alert per
// cloud account. A verify of an account that WAS connected and is now `degraded` (permissions
// missing: a warning) or `disconnected` (Alethia cannot sign in: critical) raises it; the next verify
// that answers `connected` resolves it.
//
// A first connect that fails is not raised: the person connecting sees the error where they are,
// and an account that was never connected has nothing running on it to warn about.

import { emitAlertEventSafe } from "./emit";
import { resolveAlertSafe } from "./lifecycle";

/** The signal's emit key. */
export const CLOUD_CONNECTION_FAILING_KEY = "system.cloud_connection.failing";

/** The condition key of one cloud account. */
export function connectionSubject(identityId: string): string {
	return `connection:${identityId}`;
}

/** One verify's outcome for a cloud account. */
export interface ConnectionVerify {
	orgId: string;
	identityId: string;
	provider: string;
	/** Whether the account counted as connected before this verify. */
	wasConnected: boolean;
	status: "connected" | "degraded" | "disconnected";
	error?: string | null;
	missingPermissions?: string[];
}

/** Raises or resolves "Cloud account failing" from one verify. Fire-and-forget; never throws. */
export function applyConnectionVerify(v: ConnectionVerify): void {
	const subject = connectionSubject(v.identityId);
	if (v.status === "connected") {
		resolveAlertSafe(v.orgId, CLOUD_CONNECTION_FAILING_KEY, subject);
		return;
	}
	if (!v.wasConnected) return;
	const missing = v.missingPermissions ?? [];
	emitAlertEventSafe(v.orgId, CLOUD_CONNECTION_FAILING_KEY, {
		title:
			v.status === "disconnected"
				? `Alethia can no longer sign in to a ${v.provider.toUpperCase()} account`
				: `A ${v.provider.toUpperCase()} account is missing permissions`,
		summary:
			v.status === "disconnected"
				? (v.error ?? "The account's verify failed.")
				: `Missing: ${missing.slice(0, 5).join(", ")}${missing.length > 5 ? ` and ${missing.length - 5} more` : ""}.`,
		severity: v.status === "disconnected" ? "critical" : "warning",
		resource_type: "cloud_identity",
		resource_id: v.identityId,
		connection_id: v.identityId,
		subject_key: subject,
	});
}
