// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Which org routes are a workspace (full-bleed) and which keep the shell's one content frame.

import { describe, expect, it } from "vitest";
import { APPROVAL_PANE_MEASURE, APPROVALS_SPLIT, WORKSPACE_LIST, WORKSPACE_PANE, WORKSPACE_ROW } from "@/components/approvals/layout";
import { EVIDENCE_LIST, EVIDENCE_PANE, EVIDENCE_SPLIT } from "@/components/evidence/layout";
import { isFullBleedOrgRoute } from "@/components/shell/content-frame";

describe("isFullBleedOrgRoute", () => {
	it("the Jobs, Approvals and Evidence workspaces, and every route under them, are full-bleed", () => {
		expect(isFullBleedOrgRoute(["acme", "~", "evidence"])).toBe(true);
		expect(isFullBleedOrgRoute(["acme", "~", "jobs"])).toBe(true);
		expect(isFullBleedOrgRoute(["acme", "~", "jobs", "4e2d9b10-1111-4111-8111-111111111111"])).toBe(true);
		expect(isFullBleedOrgRoute(["acme", "~", "approvals"])).toBe(true);
		expect(isFullBleedOrgRoute(["acme", "~", "approvals", "33333333-3333-4333-8333-333333333333"])).toBe(true);
		expect(isFullBleedOrgRoute(["acme", "~", "approvals", "changes", "33333333-3333-4333-8333-333333333333"])).toBe(true);
	});

	it("every other org route keeps the frame", () => {
		expect(isFullBleedOrgRoute(["acme", "~", "settings"])).toBe(false);
		expect(isFullBleedOrgRoute(["acme", "~"])).toBe(false);
		// A project named "jobs" is a project, not the org's Jobs workspace.
		expect(isFullBleedOrgRoute(["acme", "jobs"])).toBe(false);
	});
});

describe("the list-and-pane workspaces agree", () => {
	/** The classes of a class list, as a set. */
	const set = (classes: string) => new Set(classes.split(/\s+/).filter(Boolean));
	/** Whether every class of `part` is in `whole`. */
	const contains = (whole: string, part: string) => [...set(part)].every((c) => set(whole).has(c));

	it("Approvals and Evidence are the ONE workspace row (a flex row from md), never a grid", () => {
		expect(contains(APPROVALS_SPLIT, WORKSPACE_ROW)).toBe(true);
		expect(contains(EVIDENCE_SPLIT, WORKSPACE_ROW)).toBe(true);
		expect(set(WORKSPACE_ROW).has("md:flex-row")).toBe(true);
		for (const split of [APPROVALS_SPLIT, EVIDENCE_SPLIT]) expect([...set(split)].some((c) => c.includes("grid"))).toBe(false);
	});

	it("Evidence's list column is a fixed width that never shrinks (its mockup's 330px), and both panes take the rest", () => {
		for (const c of ["w-full", "min-w-0", "md:shrink-0", "lg:w-[330px]"]) expect(set(EVIDENCE_LIST).has(c)).toBe(true);
		expect(set(WORKSPACE_LIST).has("md:shrink-0")).toBe(true);
		expect(contains(EVIDENCE_PANE, WORKSPACE_PANE)).toBe(true);
		expect(contains(APPROVAL_PANE_MEASURE, WORKSPACE_PANE)).toBe(true);
	});
});
