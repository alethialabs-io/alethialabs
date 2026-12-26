// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The tenancy fixtures of the router's `jobs.*` procedures. One file per router namespace, so a
// lane adding a read edits only its own feature's file (#8859); ../registry.ts composes them, and
// rpc-tenancy.shared.ts runs every fixture through both entry points in both editions.

import { type TenancyFeature, hasRow, hasStatus, isJob, isLogHead, jobOf, listHas } from "../kit";

/** The `jobs.*` procedures' fixtures. */
export const feature: TenancyFeature = {
	namespace: "jobs",
	fixtures: {
		"jobs.page": {
			kind: "org-scoped",
			input: { range: { preset: "12mo" } },
			markers: (out, s) => ({ x: hasRow(out, s.jobX), y: hasRow(out, s.jobY) }),
		},
		"jobs.detail": {
			kind: "by-id",
			input: (s, org) => ({ id: jobOf(s, org) }),
			reveals: (out, s, org) => isJob(out, jobOf(s, org)),
		},
		"jobs.status": {
			kind: "by-id",
			input: (s, org) => ({ id: jobOf(s, org) }),
			reveals: (out) => hasStatus(out),
		},
		"jobs.planResult": {
			kind: "by-id",
			input: (s, org) => ({ id: jobOf(s, org) }),
			reveals: (out) => hasStatus(out),
		},
		"jobs.changes": {
			kind: "by-id",
			input: (s, org) => ({ id: jobOf(s, org) }),
			// The seeded job is not a finished plan, deploy or drift check, so its answer is null:
			// what is measured is that the other tenant's job id is refused, not what it shows.
			reveals: (out) => out === null,
		},
		"jobs.logsHead": {
			kind: "by-id",
			input: (s, org) => ({ id: jobOf(s, org) }),
			reveals: (out) => isLogHead(out),
		},
		"jobs.logFind": {
			kind: "by-id",
			input: (s, org) => ({ id: jobOf(s, org), text: "the" }),
			reveals: (out) => typeof out === "object" && out !== null && "lines" in out && Array.isArray(out.lines),
		},
		"jobs.logWindow": {
			kind: "by-id",
			input: (s, org) => ({ id: jobOf(s, org), from: 1, limit: 10 }),
			reveals: (out) => typeof out === "object" && out !== null && "lines" in out && Array.isArray(out.lines),
		},
		"jobs.approvalReview": {
			kind: "by-id",
			input: (s, org) => ({ id: org === "x" ? s.approvalPlanX : s.approvalPlanY }),
			reveals: (out, s, org) =>
				typeof out === "object" &&
				out !== null &&
				"sheet" in out &&
				typeof out.sheet === "object" &&
				out.sheet !== null &&
				"approval" in out.sheet &&
				typeof out.sheet.approval === "object" &&
				out.sheet.approval !== null &&
				"id" in out.sheet.approval &&
				out.sheet.approval.id === (org === "x" ? s.approvalX : s.approvalY),
		},
		"jobs.related": {
			kind: "by-id",
			input: (s, org) => ({ id: jobOf(s, org) }),
			reveals: (out) => typeof out === "object" && out !== null && "chain" in out && Array.isArray(out.chain),
		},
		"jobs.project": {
			kind: "by-id",
			input: (s, org) => ({ projectId: org === "x" ? s.projectX : s.projectY }),
			reveals: (out, s, org) => listHas(out, org === "x" ? s.projectJobX : s.projectJobY),
		},
	},
};
