// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Unit tests for the settings scope model: deriving org-vs-project scope from a pathname and
// filtering the settings sections to the current scope.

import { describe, expect, it } from "vitest";
import { settingsScope } from "@/components/shell/nav-config";
import { settingsNavItemsForScope } from "@/components/settings/settings-nav-items";
import { settingsPlanSlot } from "@/components/shell/shell-edition";

describe("settingsScope", () => {
	it("detects the org scope under the reserved ~ segment", () => {
		expect(settingsScope("/acme/~/settings")).toEqual({ kind: "org" });
		expect(settingsScope("/acme/~/settings/billing")).toEqual({ kind: "org" });
	});

	it("detects a project scope and carries the project slug", () => {
		expect(settingsScope("/acme/prod/settings/activity")).toEqual({
			kind: "project",
			projectSlug: "prod",
		});
	});

	it("returns null for non-settings paths", () => {
		expect(settingsScope("/acme")).toBeNull();
		expect(settingsScope("/acme/~/jobs")).toBeNull();
		expect(settingsScope("/acme/prod")).toBeNull();
		expect(settingsScope("/acme/prod/staging")).toBeNull(); // an environment, not settings
	});
});

describe("settingsNavItemsForScope", () => {
	it("shows the full section list at the org scope where plans are sold, with Billing", () => {
		const subs = settingsNavItemsForScope("org", "billing").map((i) => i.sub);
		expect(subs).toEqual([
			"general",
			"billing",
			"members",
			"teams",
			"roles",
			"access",
			"agents",
			"tokens",
			"sso",
			"classification",
			"activity",
		]);
	});

	it("shows License in Billing's slot on a self-managed instance, and no Billing (#6939)", () => {
		const subs = settingsNavItemsForScope("org", "license").map((i) => i.sub);
		expect(subs.slice(0, 3)).toEqual(["general", "license", "members"]);
		expect(subs).not.toContain("billing");
	});

	it("shows neither Billing nor License when the edition is not known", () => {
		const subs = settingsNavItemsForScope("org", null).map((i) => i.sub);
		expect(subs).not.toContain("billing");
		expect(subs).not.toContain("license");
	});

	it("shows the project-scopable sections inside a project", () => {
		const subs = settingsNavItemsForScope("project", "license").map((i) => i.sub);
		// Preview environments is hidden while no deploy renders previews (previews-offered.ts).
		expect(subs).toEqual(["general", "access", "activity"]);
		// Org-only surfaces never leak into project scope.
		expect(subs).not.toContain("billing");
		expect(subs).not.toContain("sso");
	});
});

describe("settingsPlanSlot (#6939)", () => {
	it("Billing where plans are sold, License on a self-managed instance that sells none, nothing when unknown", () => {
		expect(settingsPlanSlot({ deployment: "hosted", edition: "enterprise", offering: "hosted" })).toBe("billing");
		expect(settingsPlanSlot({ deployment: "self-managed", edition: "enterprise", offering: "self-hosted", sellsPlans: true })).toBe("billing");
		expect(settingsPlanSlot({ deployment: "self-managed", edition: "enterprise", offering: "enterprise", sellsPlans: false })).toBe("license");
		expect(settingsPlanSlot({ deployment: "self-managed", edition: "community", offering: "self-hosted" })).toBe("license");
		expect(settingsPlanSlot(null)).toBeNull();
	});
});
