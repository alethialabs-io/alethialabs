// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Who started a job, one rule for the list, the pane header and the Details tab.

import { describe, expect, it } from "vitest";
import { startedBy } from "@/components/jobs/workspace/list-model";

describe("startedBy", () => {
	it("a job that carries a person is theirs, even when initiated_by kept its 'system' default", () => {
		expect(startedBy({ initiated_by: "system", user_id: "rafael", job_type: "PLAN" })).toEqual({ kind: "person", userId: "rafael" });
		expect(startedBy({ initiated_by: "user", user_id: "dana", job_type: "DEPLOY" })).toEqual({ kind: "person", userId: "dana" });
	});

	it("a scheduled probe or drift check is a scheduled check, even though the scheduler copied the last deployer's id onto it", () => {
		expect(startedBy({ initiated_by: "system", user_id: null, job_type: "PROBE_CLUSTER" })).toEqual({ kind: "check" });
		expect(startedBy({ initiated_by: "system", user_id: "dana", job_type: "PROBE_CLUSTER" })).toEqual({ kind: "check" });
		expect(startedBy({ initiated_by: "system", user_id: "dana", job_type: "DETECT_DRIFT" })).toEqual({ kind: "check" });
	});

	it("a drift check a person ran by hand is theirs", () => {
		expect(startedBy({ initiated_by: "user", user_id: "dana", job_type: "DETECT_DRIFT" })).toEqual({ kind: "person", userId: "dana" });
	});

	it("a deploy with no person is Alethia's own, never a 'scheduled check'", () => {
		expect(startedBy({ initiated_by: "system", user_id: null, job_type: "DEPLOY" })).toEqual({ kind: "alethia" });
		expect(startedBy({ initiated_by: "system", user_id: null, job_type: "PLAN" })).toEqual({ kind: "alethia" });
	});
});
