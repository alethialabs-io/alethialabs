// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The "Needs attention" rule (lib/jobs/attention.ts) — each rank as its own case, its boundary on
// both sides, and the ordering of the group.

import { describe, expect, it } from "vitest";
import {
	ATTENTION_QUEUED_MS,
	ATTENTION_WINDOW_MS,
	type AttentionSubject,
	attentionGroup,
	attentionOf,
	driftedCount,
} from "@/lib/jobs/attention";

const NOW = Date.parse("2026-12-26T14:02:00.000Z");
const ago = (ms: number) => new Date(NOW - ms).toISOString();
const MIN = 60_000;

/** A finished, successful plan nobody asked about — needs no attention — with overrides. */
function job(over: Partial<AttentionSubject> = {}): AttentionSubject {
	return {
		status: "SUCCESS",
		job_type: "PLAN",
		created_at: ago(10 * MIN),
		completed_at: ago(8 * MIN),
		execution_metadata: null,
		latest_approval: null,
		followed_up: false,
		...over,
	};
}

describe("attentionOf — rank 0: an approval request is waiting", () => {
	it("a pending, unexpired request on a plan", () => {
		const subject = job({ latest_approval: { id: "a", status: "pending", expires_at: new Date(NOW + 46 * MIN) } });
		expect(attentionOf(subject, NOW)).toEqual({ kind: "waiting", rank: 0 });
	});
	it("not once it expired, nor once it was decided", () => {
		expect(attentionOf(job({ latest_approval: { id: "a", status: "pending", expires_at: ago(1) } }), NOW)).toBeNull();
		expect(attentionOf(job({ latest_approval: { id: "a", status: "approved", expires_at: new Date(NOW + MIN) } }), NOW)).toBeNull();
	});
});

describe("attentionOf — rank 1: a failure in the last 24 h, not re-run", () => {
	it("inside the window, measured from when it finished", () => {
		const subject = job({ status: "FAILED", created_at: ago(30 * 60 * MIN), completed_at: ago(ATTENTION_WINDOW_MS - MIN) });
		expect(attentionOf(subject, NOW)).toEqual({ kind: "failed", rank: 1 });
	});
	it("not past the window, and not once something re-planned it", () => {
		expect(attentionOf(job({ status: "FAILED", completed_at: ago(ATTENTION_WINDOW_MS + MIN) }), NOW)).toBeNull();
		expect(attentionOf(job({ status: "FAILED", followed_up: true }), NOW)).toBeNull();
	});
});

describe("attentionOf — rank 2: queued longer than the runner-wait threshold", () => {
	it("over the threshold, and not at or under it", () => {
		expect(attentionOf(job({ status: "QUEUED", completed_at: null, created_at: ago(ATTENTION_QUEUED_MS + 1000) }), NOW)).toEqual({
			kind: "queued",
			rank: 2,
		});
		expect(attentionOf(job({ status: "QUEUED", completed_at: null, created_at: ago(ATTENTION_QUEUED_MS) }), NOW)).toBeNull();
	});
});

describe("attentionOf — rank 3: a recent drift check found drift", () => {
	const drift = (drifted: number, over: Partial<AttentionSubject> = {}) =>
		job({
			job_type: "DETECT_DRIFT",
			execution_metadata: { drift_posture: { in_sync: drifted === 0, drifted, unmanaged: 0, unmanaged_known: false } },
			...over,
		});
	it("drifted resources inside the window", () => {
		expect(attentionOf(drift(3), NOW)).toEqual({ kind: "drift", rank: 3 });
	});
	it("not in sync, not old, and not once a later check or deploy answered it", () => {
		expect(attentionOf(drift(0), NOW)).toBeNull();
		expect(attentionOf(drift(3, { completed_at: ago(ATTENTION_WINDOW_MS + MIN) }), NOW)).toBeNull();
		expect(attentionOf(drift(3, { followed_up: true }), NOW)).toBeNull();
	});
	it("driftedCount reads only a positive finite number", () => {
		expect(driftedCount(null)).toBe(0);
		expect(driftedCount({ drift_posture: { in_sync: false, drifted: 4, unmanaged: 0, unmanaged_known: true } })).toBe(4);
	});
});

describe("attentionGroup", () => {
	it("sorts by rank, then oldest first, and lists a job once", () => {
		const a = { ...job({ status: "QUEUED", completed_at: null, created_at: ago(9 * MIN) }), id: "queued-old" };
		const b = { ...job({ status: "QUEUED", completed_at: null, created_at: ago(5 * MIN) }), id: "queued-new" };
		const c = { ...job({ status: "FAILED", completed_at: ago(MIN) }), id: "failed" };
		const quiet = { ...job(), id: "quiet" };
		const group = attentionGroup([b, quiet, c, a, a], NOW);
		expect(group.map((g) => g.job.id)).toEqual(["failed", "queued-old", "queued-new"]);
	});
});
