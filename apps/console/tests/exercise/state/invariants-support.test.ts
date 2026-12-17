// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// The SUPPORT-CASE machine, model-tested against its own package (PX-L5, #9383; spec §4.4 step 2).
//
// The reference model here is not written in this file: it is `@repo/support/status` itself —
// `TRANSITIONS` (the adjacency every write enforces through `assertTransition`) and the two reply
// rules. The declared table (lib/state-machines/support.ts) must agree with it exactly:
//
//   * the set of (from, to) pairs of the table's events IS the set `TRANSITIONS` allows — no move the
//     package refuses, and none it allows that no event names;
//   * `customerReply` and `staffReply` ARE `nextStatusAfterCustomerReply` / `nextStatusAfterStaffReply`;
//   * across 1 000 seeded sequences of up to 50 events, every step the table applies passes
//     `assertTransition`, and every step it refuses is one `TRANSITIONS` refuses too (or a reply rule
//     that leaves the status where it is).

import { nextStatusAfterCustomerReply, nextStatusAfterStaffReply, TRANSITIONS, assertTransition } from "@repo/support/status";
import type { SupportCaseStatus } from "@repo/support/enums";
import { describe, expect, it } from "vitest";
import { SUPPORT_CASE_MACHINE, type SupportCaseEvent } from "@/lib/state-machines/support";
import { describeFailure, eventsOf, machineProblems, runModel } from "@/lib/state-machines/table";

const SEQUENCES = Number(process.env.EXERCISE_STATE_SEQUENCES ?? "1000");
const SEED = Number(process.env.EXERCISE_STATE_SEED ?? "20261216");

/** Whether the package allows `from → to`. */
function allowed(from: SupportCaseStatus, to: SupportCaseStatus): boolean {
	try {
		assertTransition(from, to);
		return true;
	} catch {
		return false;
	}
}

describe("the support-case machine (declared: SUPPORT_CASE_EVENTS)", () => {
	it("is a well-formed machine over its own enum", () => {
		expect(machineProblems(SUPPORT_CASE_MACHINE)).toEqual([]);
	});

	it("names exactly the moves @repo/support's TRANSITIONS allows", () => {
		const fromTable = new Set<string>();
		for (const e of eventsOf(SUPPORT_CASE_MACHINE)) {
			const t = SUPPORT_CASE_MACHINE.table[e];
			for (const f of t.from) fromTable.add(`${f}→${t.to}`);
		}
		const fromPackage = new Set<string>();
		for (const s of SUPPORT_CASE_MACHINE.states) for (const to of TRANSITIONS[s]) fromPackage.add(`${s}→${to}`);
		expect([...fromTable].sort()).toEqual([...fromPackage].sort());
	});

	it("customerReply and staffReply are the package's reply rules", () => {
		for (const s of SUPPORT_CASE_MACHINE.states) {
			const c = SUPPORT_CASE_MACHINE.table.customerReply;
			expect(c.from.includes(s) ? c.to : s, `customer reply from ${s}`).toBe(nextStatusAfterCustomerReply(s));
			const t = SUPPORT_CASE_MACHINE.table.staffReply;
			expect(t.from.includes(s) ? t.to : s, `staff reply from ${s}`).toBe(nextStatusAfterStaffReply());
		}
	});

	it(`answers ${SEQUENCES} seeded sequences of up to 50 events in agreement with assertTransition (seed ${SEED})`, () => {
		const report = runModel<SupportCaseStatus, SupportCaseEvent, SupportCaseStatus>({
			machine: SUPPORT_CASE_MACHINE,
			sequences: SEQUENCES,
			maxLength: 50,
			seed: SEED,
			start: () => "open",
			stateOf: (s) => s,
			apply: (s, r) => (r.ok ? r.to : s),
			invariants: (_s, r) => {
				const target = SUPPORT_CASE_MACHINE.table[r.event].to;
				if (r.ok && !allowed(r.from, r.to)) return [`${r.event}: ${r.from} → ${r.to} applied, assertTransition refuses it`];
				if (!r.ok && r.event === "customerReply") {
					// a customer reply that does not move the case: the package's rule keeps it where it is
					const next = nextStatusAfterCustomerReply(r.from);
					return next === r.from ? [] : [`customerReply from ${r.from} refused, the package moves it to ${next}`];
				}
				if (!r.ok && allowed(r.from, target)) {
					return [`${r.event}: ${r.from} → ${target} refused, TRANSITIONS allows it`];
				}
				return [];
			},
		});
		expect(report.failures, `${report.failures.slice(0, 3).map(describeFailure).join("\n\n")}`).toEqual([]);
		expect(Object.entries(report.applied).filter(([, n]) => n === 0)).toEqual([]);
	});
});
