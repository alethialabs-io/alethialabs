// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The approvals inbox's filter model (approvals final design 2026-12-26 §7) and its words. A bare
// link is Waiting on you, the tab and the credential facet read from `view` and `through`, and the
// normalized query — the inbox's key — is the same object for the same selections in any order.

import { describe, expect, it } from "vitest";
import {
	APPROVAL_STATUS,
	requestedThrough,
	requesterName,
} from "@/components/approvals/approval-vocabulary";
import {
	activeApprovalFilters,
	approvalsQueryFromUrl,
	DEFAULT_APPROVALS_FILTERS,
	inboxTabOf,
	normalizeApprovalsQuery,
} from "@/components/approvals/approvals-query";
import { APPROVAL_STATUSES } from "@/lib/approvals/types";

describe("the filter model", () => {
	it("a bare link is Waiting on you, with nothing filtered", () => {
		expect(approvalsQueryFromUrl(new URLSearchParams(""))).toEqual({ view: "mine" });
		expect(activeApprovalFilters(DEFAULT_APPROVALS_FILTERS)).toBe(0);
	});

	it("reads the tab from `view` and the credential from `through`", () => {
		expect(approvalsQueryFromUrl(new URLSearchParams("view=decided&through=agent_oauth"))).toEqual({
			view: "decided",
			credential: ["agent_oauth"],
		});
	});

	it("opens Waiting on you for a tab it does not know", () => {
		expect(inboxTabOf("everything")).toBe("mine");
		expect(approvalsQueryFromUrl(new URLSearchParams("view=nope")).view).toBe("mine");
	});

	it("equal selections build an equal key: sorted, trimmed, empties dropped", () => {
		const a = normalizeApprovalsQuery({
			view: "others",
			search: "  pay ",
			operation: [],
			credential: ["service_token", "agent_oauth"],
			environment: [],
		});
		const b = normalizeApprovalsQuery({
			view: "others",
			search: "pay",
			operation: [],
			credential: ["agent_oauth", "service_token"],
			environment: [],
		});
		expect(a).toEqual(b);
		expect(a).toEqual({ view: "others", search: "pay", credential: ["agent_oauth", "service_token"] });
		expect(activeApprovalFilters({ ...DEFAULT_APPROVALS_FILTERS, view: "decided", search: "x", operation: ["deploy"] })).toBe(2);
	});
});

describe("the words", () => {
	it("every status has a label and an explicit tier", () => {
		for (const status of APPROVAL_STATUSES) expect(APPROVAL_STATUS[status].label).toBeTruthy();
		expect(APPROVAL_STATUS.pending.label).toBe("Waiting");
		expect(APPROVAL_STATUS.rejected.label).toBe("Denied");
		expect(APPROVAL_STATUS.superseded).toEqual({ label: "Replaced", tier: "disabled" });
		expect(APPROVAL_STATUS.consumed).toEqual({ label: "Used", tier: "active" });
	});

	it("what asked is a name, never the enum", () => {
		expect(requesterName({ requester_credential: "agent_oauth", requester_credential_name: "Claude Code" })).toBe("Claude Code");
		expect(requesterName({ requester_credential: "agent_oauth", requester_credential_name: null })).toBe("Connected agent");
		expect(requesterName({ requester_credential: "cli_session", requester_credential_name: null })).toBe("Alethia CLI");
		expect(requesterName({ requester_credential: "agent_in_app", requester_credential_name: null })).toBe("Alethia assistant");
		expect(requestedThrough({ requester_credential: "service_token", requester_credential_name: "ci-deploy" })).toEqual({
			name: "ci-deploy",
			kind: "Service token",
		});
		expect(requestedThrough({ requester_credential: "session", requester_credential_name: null })).toEqual({
			name: "Alethia console",
			kind: "Started by them, needs a second person",
		});
	});
});
