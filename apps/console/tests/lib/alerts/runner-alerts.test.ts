// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// lib/alerts/runner-alerts.ts: only a self-hosted, org-bearing runner raises "Runner offline", one
// alert per runner; a runner heard from again resolves it.

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/alerts/emit", () => ({ emitAlertEventSafe: vi.fn() }));
vi.mock("@/lib/alerts/lifecycle", () => ({ resolveAlertSafe: vi.fn() }));

import { emitAlertEventSafe } from "@/lib/alerts/emit";
import { resolveAlertSafe } from "@/lib/alerts/lifecycle";
import { raiseRunnersOffline, resolveRunnersBack, RUNNER_OFFLINE_KEY } from "@/lib/alerts/runner-alerts";

/** A db whose SELECT answers `selected` and whose execute answers `executed`. */
function db(selected: unknown[], executed: unknown[] = []) {
	const chain = { from: () => chain, where: () => Promise.resolve(selected) };
	return { select: () => chain, execute: vi.fn(async () => executed) } as never;
}

beforeEach(() => vi.clearAllMocks());

describe("raiseRunnersOffline", () => {
	it("raises for the self-hosted runners only, keyed by runner", async () => {
		const raised = await raiseRunnersOffline(db([{ id: "r-self" }]), [
			{ runner_id: "r-self", org_id: "o", runner_name: "build-box" },
			{ runner_id: "r-managed", org_id: "o", runner_name: "fleet-1" },
			{ runner_id: "r-orphan", org_id: null, runner_name: "x" },
		]);
		expect(raised).toBe(1);
		expect(emitAlertEventSafe).toHaveBeenCalledTimes(1);
		expect(emitAlertEventSafe).toHaveBeenCalledWith(
			"o",
			RUNNER_OFFLINE_KEY,
			expect.objectContaining({ title: "Runner offline: build-box", runner_id: "r-self", subject_key: "runner:r-self" }),
		);
	});

	it("asks nothing when no swept runner has an org", async () => {
		const d = db([]);
		expect(await raiseRunnersOffline(d, [{ runner_id: "r", org_id: null, runner_name: "x" }])).toBe(0);
		expect(emitAlertEventSafe).not.toHaveBeenCalled();
	});
});

describe("resolveRunnersBack", () => {
	it("resolves each runner with an open alert that is heard from again", async () => {
		const n = await resolveRunnersBack(db([], [{ org_id: "o", subject_key: "runner:r-self" }]));
		expect(n).toBe(1);
		expect(resolveAlertSafe).toHaveBeenCalledWith("o", RUNNER_OFFLINE_KEY, "runner:r-self");
	});
});
