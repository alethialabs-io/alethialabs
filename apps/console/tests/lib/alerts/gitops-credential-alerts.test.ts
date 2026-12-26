// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// lib/alerts/gitops-credential-alerts.ts: a refusal waiting will not fix raises the environment's
// credential alert, a successful mint resolves it, a retryable refusal raises nothing, and the sweep
// raises for a refresher that never renewed.

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/alerts/emit", () => ({ emitAlertEventSafe: vi.fn() }));
vi.mock("@/lib/alerts/lifecycle", () => ({ resolveAlertSafe: vi.fn() }));

import { emitAlertEventSafe } from "@/lib/alerts/emit";
import {
	applyRefreshOutcome,
	GITOPS_CREDENTIAL_KEY,
	sweepSilentRefreshers,
} from "@/lib/alerts/gitops-credential-alerts";
import { resolveAlertSafe } from "@/lib/alerts/lifecycle";

beforeEach(() => vi.clearAllMocks());

describe("applyRefreshOutcome", () => {
	it("a revoked bot credential raises on the environment, saying why", () => {
		applyRefreshOutcome({ orgId: "o", environmentId: "e", error: "bot_credential_revoked" });
		expect(emitAlertEventSafe).toHaveBeenCalledWith(
			"o",
			GITOPS_CREDENTIAL_KEY,
			expect.objectContaining({
				summary: expect.stringContaining("was revoked"),
				environment_id: "e",
				subject_key: "env:e",
				severity: "warning",
			}),
		);
	});

	it("a successful mint resolves it", () => {
		applyRefreshOutcome({ orgId: "o", environmentId: "e", error: null });
		expect(resolveAlertSafe).toHaveBeenCalledWith("o", GITOPS_CREDENTIAL_KEY, "env:e");
	});

	it("a retryable refusal raises nothing", () => {
		applyRefreshOutcome({ orgId: "o", environmentId: "e", error: "mint_unavailable" });
		expect(emitAlertEventSafe).not.toHaveBeenCalled();
		expect(resolveAlertSafe).not.toHaveBeenCalled();
	});
});

describe("sweepSilentRefreshers", () => {
	const NOW = new Date("2026-12-26T12:00:00Z");
	const minutesAgo = (m: number) => new Date(NOW.getTime() - m * 60_000);

	/** A db whose one SELECT answers `rows`. */
	function db(rows: unknown[]) {
		const chain = {
			select: () => chain,
			from: () => chain,
			innerJoin: () => chain,
			where: () => chain,
			limit: () => Promise.resolve(rows),
		};
		return chain as never;
	}

	it("raises for a refresher silent past its grace, and for keys missing past three hours; not for one still on its way", async () => {
		const raised = await sweepSilentRefreshers(
			db([
				{ environment_id: "e1", org_id: "o", project_id: "p", issuer: "https://i", updated_at: minutesAgo(20) },
				{ environment_id: "e2", org_id: "o", project_id: "p", issuer: null, updated_at: minutesAgo(200) },
				{ environment_id: "e3", org_id: "o", project_id: "p", issuer: "https://i", updated_at: minutesAgo(5) },
				{ environment_id: "e4", org_id: "o", project_id: "p", issuer: null, updated_at: minutesAgo(60) },
			]),
			NOW,
		);
		expect(raised).toBe(2);
		expect(vi.mocked(emitAlertEventSafe).mock.calls.map((c) => c[2].subject_key)).toEqual(["env:e1", "env:e2"]);
		expect(vi.mocked(emitAlertEventSafe).mock.calls[1][2].summary).toContain("signing keys");
	});
});
