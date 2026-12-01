// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// #8435: the one call site the approval engine reaches the merge sync through. It hands over only a
// decided deploy request a `cli_session` credential made (the only kind the sync asks for), and a
// failure there never fails the committed decision.

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/git/sync/decided", () => ({ advanceAfterSyncApprovalDecided: vi.fn(async () => "deploying") }));

import { advanceAfterSyncApprovalDecided } from "@/lib/git/sync/decided";
import { afterApprovalDecided } from "@/lib/git/sync/on-decided";

const ID = "44444444-4444-4444-8444-444444444444";

beforeEach(() => vi.mocked(advanceAfterSyncApprovalDecided).mockClear());

describe("afterApprovalDecided", () => {
	it("hands an approved or rejected cli_session deploy request to the sync", async () => {
		await afterApprovalDecided({ id: ID, operation: "deploy", requester_credential: "cli_session", status: "approved" });
		await afterApprovalDecided({ id: ID, operation: "deploy", requester_credential: "cli_session", status: "rejected" });
		expect(advanceAfterSyncApprovalDecided).toHaveBeenCalledTimes(2);
		expect(advanceAfterSyncApprovalDecided).toHaveBeenCalledWith(ID);
	});

	it("does not reach the sync for any other approval", async () => {
		await afterApprovalDecided({ id: ID, operation: "deploy", requester_credential: "agent_oauth", status: "approved" });
		await afterApprovalDecided({ id: ID, operation: "deploy", requester_credential: "session", status: "approved" });
		await afterApprovalDecided({ id: ID, operation: "destroy", requester_credential: "cli_session", status: "approved" });
		await afterApprovalDecided({ id: ID, operation: "deploy", requester_credential: "cli_session", status: "expired" });
		expect(advanceAfterSyncApprovalDecided).not.toHaveBeenCalled();
	});

	it("never throws: the decision is already recorded", async () => {
		vi.mocked(advanceAfterSyncApprovalDecided).mockRejectedValueOnce(new Error("db down"));
		await expect(
			afterApprovalDecided({ id: ID, operation: "deploy", requester_credential: "cli_session", status: "approved" }),
		).resolves.toBeUndefined();
	});
});
