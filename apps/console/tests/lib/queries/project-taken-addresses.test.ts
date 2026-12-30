// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// A new project's slug is its resource name, which its BYO AppProject, kubeconfig context and cloud
// objects are named from. It must take none of the names another project's objects already have: an
// older project (no resource name) has them derived from its display name by rules that differ from the
// new slug rule, so `Bob's API` (AppProject segment `bob-s-api`) and a new `Bob S API` (slug
// `bob-s-api`) would otherwise share an AppProject.

import { describe, expect, it } from "vitest";
import { takenAddresses } from "@/lib/queries/projects";
import { pickFreeSlug } from "@/lib/routing";
import { legacyDerivedNames, projectSlug } from "@/lib/utils/slugify";

/** The slug (and resource name) a new project named `name` takes beside `existing`. */
function newAddress(name: string, existing: { slug: string | null; project_name: string; resource_name: string | null }[]) {
	return pickFreeSlug(projectSlug(name), takenAddresses(existing));
}

describe("a new project's address against older projects' derived names", () => {
	it("does not take the AppProject segment an older `Bob's API` already has", () => {
		const older = { slug: "bobs-api", project_name: "Bob's API", resource_name: null };
		expect(legacyDerivedNames("Bob's API")).toContain("bob-s-api");
		expect(projectSlug("Bob S API")).toBe("bob-s-api");
		expect(newAddress("Bob S API", [older])).toBe("bob-s-api-2");
	});

	it("does not take an older project's kubeconfig context segment or lowercased display name", () => {
		expect(newAddress("Café", [{ slug: "something-else", project_name: "Cafe", resource_name: null }])).toBe("cafe-2");
		expect(newAddress("shop", [{ slug: "x", project_name: "Shop", resource_name: null }])).toBe("shop-2");
	});

	it("checks a newer project by its stored resource name, not by its display name", () => {
		const newer = { slug: "plashtaniya", project_name: "Плащания", resource_name: "plashtaniya" };
		expect(newAddress("Plashtaniya", [newer])).toBe("plashtaniya-2");
		// Its display name is not a derived object name, so it takes nothing more.
		expect(takenAddresses([newer])).not.toContain("плащания");
	});

	it("still skips the reserved project-child segments", () => {
		expect(newAddress("settings", [])).toBe("settings-2");
	});

	it("takes the plain slug when nothing collides", () => {
		expect(newAddress("Billing", [{ slug: "shop", project_name: "Shop", resource_name: null }])).toBe("billing");
	});

	// An older project with a long display name has the AppProject `byo-<segment>` cut to 63 characters,
	// so a new slug spelling the cut segment would land on it.
	it("does not take the 63-character cut of an older project's AppProject name", () => {
		const long = `Ops ${"a".repeat(70)}`;
		const cut = `ops-${"a".repeat(55)}`;
		expect(cut).toHaveLength(59);
		expect(legacyDerivedNames(long)).toContain(cut);
		expect(newAddress(cut, [{ slug: "ops-long", project_name: long, resource_name: null }])).toBe(`${cut}-2`);
	});

	// An older project whose name has no Latin letter or digit has the shared AppProject `byo-project`.
	it("does not take `project`, the AppProject an older non-Latin project fell back to", () => {
		expect(legacyDerivedNames("Плащания")).toContain("project");
		expect(newAddress("Project", [{ slug: "p", project_name: "Плащания", resource_name: null }])).toBe("project-2");
	});

	// Go lowercases İ to a plain i; the segment must be the runner's, not JavaScript's `i` + U+0307.
	it("derives the segment the runner derives for a dotted capital I", () => {
		expect(legacyDerivedNames("İstanbul")).toContain("istanbul");
	});
});
