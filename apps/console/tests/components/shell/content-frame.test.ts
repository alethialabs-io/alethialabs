// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Which org routes are a workspace (full-bleed) and which keep the shell's one content frame.

import { describe, expect, it } from "vitest";
import { APPROVALS_SPLIT } from "@/components/approvals/layout";
import { EVIDENCE_SPLIT } from "@/components/evidence/layout";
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

/** The responsive column templates in a class list (`lg:grid-cols-[…]` and the like), in order. */
function columnTemplates(classes: string): string[] {
	return classes.split(/\s+/).filter((c) => /^(?:[a-z0-9]+:)?grid-cols-\[/.test(c));
}

describe("the list-and-pane workspaces agree", () => {
	it("Evidence's list column is the Approvals inbox's, at every breakpoint", () => {
		expect(columnTemplates(EVIDENCE_SPLIT)).toEqual(columnTemplates(APPROVALS_SPLIT));
		expect(columnTemplates(EVIDENCE_SPLIT)).toHaveLength(3);
	});
});
