// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Which org routes are a workspace (full-bleed) and which keep the shell's one content frame.

import { describe, expect, it } from "vitest";
import { isFullBleedOrgRoute } from "@/components/shell/content-frame";

describe("isFullBleedOrgRoute", () => {
	it("the Jobs and Approvals workspaces, and every route under them, are full-bleed", () => {
		expect(isFullBleedOrgRoute(["acme", "~", "jobs"])).toBe(true);
		expect(isFullBleedOrgRoute(["acme", "~", "jobs", "4e2d9b10-1111-4111-8111-111111111111"])).toBe(true);
		expect(isFullBleedOrgRoute(["acme", "~", "approvals"])).toBe(true);
		expect(isFullBleedOrgRoute(["acme", "~", "approvals", "33333333-3333-4333-8333-333333333333"])).toBe(true);
		expect(isFullBleedOrgRoute(["acme", "~", "approvals", "changes", "33333333-3333-4333-8333-333333333333"])).toBe(true);
	});

	it("every other org route keeps the frame", () => {
		expect(isFullBleedOrgRoute(["acme", "~", "evidence"])).toBe(false);
		expect(isFullBleedOrgRoute(["acme", "~"])).toBe(false);
		// A project named "jobs" is a project, not the org's Jobs workspace.
		expect(isFullBleedOrgRoute(["acme", "jobs"])).toBe(false);
	});
});
