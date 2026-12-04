// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The refusals the access-change approval engine raises (EDN-P1, #8737). A leaf module: the engine,
// the MCP store and the decision action all import it without an import cycle.

/** Why an access change could not be requested, read or decided. */
const ACCESS_CHANGE_ERROR_CODES = [
	/** No write path is registered for the feature yet (lib/approvals/access-change/families). */
	"approval_unavailable",
	/** The change is not what the feature's console write takes. */
	"invalid_change",
	/** A field of the change is named for a secret. A secret is set in the console, never by an agent. */
	"secret_in_change",
	/** The org's agent policy, or the requester's own permissions, refuse the request. */
	"not_permitted",
	/** Too many requests in the org are already waiting for a decision. */
	"too_many_pending",
	/** The request does not exist in the caller's org, or the caller may not see it. */
	"not_found",
	/** Only a person signed in to the console decides. */
	"not_a_person",
	/** The console session is too old to decide; sign in again. */
	"reauthentication_required",
	/** The org requires a different person than the requester to approve. */
	"self_approval",
	/** The org's agent policy, read again at decision time, no longer lets the request be approved. */
	"policy_refused",
	/** The request is no longer pending (decided, expired, applied or failed). */
	"not_pending",
] as const;

/** One of {@link ACCESS_CHANGE_ERROR_CODES}. */
export type AccessChangeErrorCode = (typeof ACCESS_CHANGE_ERROR_CODES)[number];

/** A refusal from requesting, reading or deciding an access change. Its message is shown to a person. */
export class AccessChangeError extends Error {
	/** The machine-readable reason. */
	readonly code: AccessChangeErrorCode;

	/** Builds the refusal from its reason and the sentence to show. */
	constructor(code: AccessChangeErrorCode, message: string) {
		super(message);
		this.name = "AccessChangeError";
		this.code = code;
	}
}
