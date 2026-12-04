// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// GIT-A3 (#6874): the board's proposal actions (app/server/actions/proposals.ts). They hold no rule of
// their own — the proposal server does — so what is pinned here is the wrapping:
//   · a refusal of the proposal contract (stale revision, unknown change…) is the DATA of a successful
//     action, because the board treats each one differently and none of them is a toast;
//   · a permission denial is the action's `forbidden` error;
//   · input that is not the contract's never reaches the server.

import { beforeEach, describe, expect, it, vi } from "vitest";
import { ForbiddenError } from "@/lib/authz/types";

const server = vi.hoisted(() => ({
	decideProposalChange: vi.fn(),
	decideProposalChanges: vi.fn(),
	placeProposal: vi.fn(),
	setProposalAside: vi.fn(),
}));
vi.mock("@/lib/proposals/server", () => server);

const {
	decideProposalChangeAction,
	decideProposalChangesAction,
	placeProposalAction,
	setProposalAsideAction,
} = await import("@/app/server/actions/proposals");

const PROPOSAL = "00000000-0000-4000-8000-00000000f001";
const IDENTITY = "00000000-0000-4000-8000-00000000c001";

beforeEach(() => {
	for (const fn of Object.values(server)) fn.mockReset();
});

describe("proposal actions", () => {
	it("answers a contract refusal as data, not as an error", async () => {
		server.decideProposalChange.mockResolvedValue({ ok: false, reason: "stale_revision" });
		const result = await decideProposalChangeAction({ proposal_id: PROPOSAL, revision: 3, key: "database:main", decision: "accepted" });
		expect(result).toEqual({ ok: true, data: { ok: false, reason: "stale_revision" } });
	});

	it("passes a batch to the server whole", async () => {
		server.decideProposalChanges.mockResolvedValue({ ok: false, reason: "unknown_change", key: "queue:gone" });
		const input = {
			proposal_id: PROPOSAL,
			revision: 1,
			decisions: [
				{ key: "database:main", decision: "accepted" as const },
				{ key: "queue:gone", decision: "rejected" as const },
			],
		};
		const result = await decideProposalChangesAction(input);
		expect(server.decideProposalChanges).toHaveBeenCalledWith(input);
		expect(result).toEqual({ ok: true, data: { ok: false, reason: "unknown_change", key: "queue:gone" } });
	});

	it("turns a permission denial into the forbidden error", async () => {
		server.setProposalAside.mockRejectedValue(new ForbiddenError("edit", { type: "project", id: PROPOSAL }));
		const result = await setProposalAsideAction({ proposal_id: PROPOSAL });
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.error.kind).toBe("forbidden");
	});

	it("refuses input that is not the contract's before the server is called", async () => {
		const twice = await decideProposalChangesAction({
			proposal_id: PROPOSAL,
			revision: 1,
			decisions: [
				{ key: "database:main", decision: "accepted" },
				{ key: "database:main", decision: "rejected" },
			],
		});
		expect(twice.ok).toBe(false);
		if (!twice.ok) expect(twice.error.kind).toBe("validation");
		const noRegion = await placeProposalAction({ proposal_id: PROPOSAL, revision: 1, identity_id: IDENTITY, region: "" });
		expect(noRegion.ok).toBe(false);
		expect(server.decideProposalChanges).not.toHaveBeenCalled();
		expect(server.placeProposal).not.toHaveBeenCalled();
	});
});
