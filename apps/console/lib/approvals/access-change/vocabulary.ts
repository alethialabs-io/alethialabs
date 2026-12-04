// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The words the approvals surface uses for access changes (EDN-P1, #8737). Import-free apart from
// types, so the client sheet and the server read share them.

import type { AccessFeature } from "@/lib/ai/mcp/identity/contract";

/** Each identity setting's name, as the approver reads it. */
export const ACCESS_FEATURE_LABEL: Record<AccessFeature, string> = {
	sso_policy: "Enforced single sign-on",
	group_mapping: "Identity provider group mapping",
	scim: "SCIM provisioning",
	audit_stream: "Audit-log streaming",
	sign_in_policy: "Sign-in and session policy",
};

/** The lifecycle of an access change request, as stored. */
export const ACCESS_CHANGE_REQUEST_STATUSES = ["pending", "approved", "rejected", "expired", "applied", "failed"] as const;

/** One of {@link ACCESS_CHANGE_REQUEST_STATUSES}. */
export type AccessChangeRequestStatus = (typeof ACCESS_CHANGE_REQUEST_STATUSES)[number];

/** The URL parameter that opens an access change's decision sheet over the approvals list. */
export const ACCESS_CHANGE_PARAM = "change";

/**
 * The console path a person opens to decide access change `id` in org `orgSlug`: the approvals list
 * with that request's sheet open.
 */
export function accessChangePath(orgSlug: string, id: string): string {
	return `/${encodeURIComponent(orgSlug)}/~/approvals?${ACCESS_CHANGE_PARAM}=${encodeURIComponent(id)}`;
}
