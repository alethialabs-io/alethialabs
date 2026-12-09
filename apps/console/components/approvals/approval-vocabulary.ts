// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The words the approvals list and the decision sheet use (AGT-L2 design spec §0), in one place so
// the list, the sheet and the filter bar cannot disagree. Pure: no React, no server imports.
//
// The engine says `reject`; the UI says Deny / Denied. Credentials are never shown as their enum:
// `cli_session` is "Alethia CLI", `agent_oauth` the app's own name, and so on.

import type { StatusTier } from "@repo/ui/status-badge";
import type { ApprovalOperation, ApprovalStatus } from "@/lib/approvals/types";
import type { CredentialKind } from "@/lib/authz/types";

/** Each effective status's label and its explicit `StatusBadge` tier (spec §0; gap G12). */
export const APPROVAL_STATUS: Record<ApprovalStatus, { label: string; tier: StatusTier }> = {
	pending: { label: "Waiting", tier: "pending" },
	approved: { label: "Approved", tier: "active" },
	consumed: { label: "Used", tier: "active" },
	rejected: { label: "Denied", tier: "failed" },
	expired: { label: "Expired", tier: "disabled" },
	superseded: { label: "Replaced", tier: "disabled" },
};

/** The operation as a person reads it. */
export const OPERATION_LABEL: Record<ApprovalOperation, string> = {
	deploy: "Deploy",
	destroy: "Destroy",
	release: "Release",
	delete_project: "Delete project",
};

/** The operation as the verb in a sentence ("…can't delete it"). */
export const OPERATION_VERB: Record<ApprovalOperation, string> = {
	deploy: "deploy",
	destroy: "destroy",
	release: "release",
	delete_project: "delete",
};

/** The credential kind as the "Requested through" facet names it. */
export const CREDENTIAL_LABEL: Record<CredentialKind, string> = {
	session: "Alethia console",
	cli_session: "Alethia CLI",
	agent_oauth: "Connected agent",
	agent_in_app: "Alethia assistant",
	service_token: "Service token",
};

/**
 * The words the vocabulary helpers put together, so a client surface can hand in the interface
 * language's (`useApprovalWords`). Each helper defaults to {@link ENGLISH_WORDS}.
 */
export interface ApprovalWords {
	status: Record<ApprovalStatus, string>;
	operation: Record<ApprovalOperation, string>;
	credential: Record<CredentialKind, string>;
	/** The "Requested through" kind line for a console request (the second-person case). */
	secondPerson: string;
}

/** The English words: the labels above, as one {@link ApprovalWords}. */
export const ENGLISH_WORDS: ApprovalWords = {
	status: {
		pending: APPROVAL_STATUS.pending.label,
		approved: APPROVAL_STATUS.approved.label,
		consumed: APPROVAL_STATUS.consumed.label,
		rejected: APPROVAL_STATUS.rejected.label,
		expired: APPROVAL_STATUS.expired.label,
		superseded: APPROVAL_STATUS.superseded.label,
	},
	operation: OPERATION_LABEL,
	credential: CREDENTIAL_LABEL,
	secondPerson: "Started by them, needs a second person",
};

/** The fields of an approval that say what asked for it. */
export interface RequesterCredential {
	requester_credential: CredentialKind;
	requester_credential_name: string | null;
}

/**
 * What asked, as one name: the connected agent's app name ("Claude Code"), the service token's name,
 * or the credential's label when there is no name to show. Used in sentences ("Approving lets Claude
 * Code deploy…"), so it is a proper name, never the enum.
 */
export function requesterName(a: RequesterCredential, words: ApprovalWords = ENGLISH_WORDS): string {
	if ((a.requester_credential === "agent_oauth" || a.requester_credential === "service_token") && a.requester_credential_name) {
		return a.requester_credential_name;
	}
	return words.credential[a.requester_credential];
}

/**
 * The "Requested through" line: the name and, when the name is not already the label, the kind under
 * it ("Claude Code" · "Connected agent"; "ci-deploy" · "Service token"). A console request is the
 * Enterprise second-person case: the requester started it themselves and it needs someone else.
 */
export function requestedThrough(
	a: RequesterCredential,
	words: ApprovalWords = ENGLISH_WORDS,
): { name: string; kind: string | null } {
	const name = requesterName(a, words);
	if (a.requester_credential === "session") {
		return { name, kind: words.secondPerson };
	}
	const kind = words.credential[a.requester_credential];
	return { name, kind: name === kind ? null : kind };
}

/**
 * What an approval acts on, as one name: `project / environment`, or the project alone for a project
 * delete (#8877), which names no environment.
 */
export function approvalSubject(a: { project_name: string; environment_name: string | null }): string {
	return a.environment_name === null ? a.project_name : `${a.project_name} / ${a.environment_name}`;
}

/** The sheet's title and the dialog's accessible name: "Deploy · payments-api / staging". */
export function approvalTitle(
	a: { operation: ApprovalOperation; project_name: string; environment_name: string | null },
	words: ApprovalWords = ENGLISH_WORDS,
): string {
	return `${words.operation[a.operation]} · ${approvalSubject(a)}`;
}
