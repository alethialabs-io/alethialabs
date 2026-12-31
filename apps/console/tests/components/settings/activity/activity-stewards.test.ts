// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Whom the Activity log's reader notice names (2026-12-31 design, Δ4): the owners and admins.

import { describe, expect, it } from "vitest";
import { activityStewards } from "@/components/settings/activity/activity-stewards";
import { BUILT_IN_ROLES } from "@/lib/authz/registry";

const m = (name: string | null, email: string, role: string) => ({ name, email, role });

describe("activityStewards", () => {
	it("names owners then admins, alphabetically within each, and nobody else", () => {
		const result = activityStewards([
			m("Rafael Costa", "rafael@acme.io", "admin"),
			m("Mei Lin", "mei@acme.io", "viewer"),
			m("Olu Ade", "olu@acme.io", "operator"),
			m("Dana Okoye", "dana@acme.io", "owner"),
			m("Ana Silva", "ana@acme.io", "admin"),
		]);
		expect(result).toEqual({ names: ["Dana Okoye", "Ana Silva", "Rafael Costa"], more: 0 });
	});

	it("falls back to the email for a member with no name", () => {
		expect(activityStewards([m("  ", "dana@acme.io", "owner"), m(null, "raf@acme.io", "admin")]).names).toEqual([
			"dana@acme.io",
			"raf@acme.io",
		]);
	});

	it("names at most `max` and counts the rest", () => {
		const admins = ["A", "B", "C", "D", "E"].map((n) => m(n, `${n}@acme.io`, "admin"));
		expect(activityStewards(admins)).toEqual({ names: ["A", "B", "C"], more: 2 });
		expect(activityStewards(admins, 1)).toEqual({ names: ["A"], more: 4 });
	});

	it("names nobody when no member holds those roles", () => {
		expect(activityStewards([m("Mei Lin", "mei@acme.io", "viewer")])).toEqual({ names: [], more: 0 });
	});

	// The claim the notice makes: the named roles hold BOTH permissions, and the roles it skips do not.
	it("names exactly the built-in roles that hold both export and member management", () => {
		const holdsBoth = (role: keyof typeof BUILT_IN_ROLES) => {
			const keys = BUILT_IN_ROLES[role];
			return keys === "*" || (keys.includes("activity:export_activity") && keys.includes("member:manage_members"));
		};
		expect(holdsBoth("owner")).toBe(true);
		expect(holdsBoth("admin")).toBe(true);
		expect(holdsBoth("operator")).toBe(false);
		expect(holdsBoth("viewer")).toBe(false);
	});
});
