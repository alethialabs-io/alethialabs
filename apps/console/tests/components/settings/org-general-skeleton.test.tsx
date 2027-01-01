// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// #6352 (RUBRIC B2): the org General skeleton is the form's layout, box for box. The release gate
// scored the old one 0.182 against a 0.02 budget: it drew every row as a one-line label beside one
// bar, while the form's rows are as tall as their wrapped hints and their real controls. jsdom has no
// layout, so this pins the two things that decide the geometry: the same sections, rows, hints,
// notes and danger rows in the same order and the same column grid as the form, and a placeholder
// at each real control's own height.
//
// Settings General freeze (2026-12-31, Δ1): one column, four profile rows, and the feet empty until
// something changes. The skeleton is compared against the OWNER's page with the exception limit
// theirs to change, which is the layout most first loads resolve to.

import { render } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({
	useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock("@/app/server/actions/org-settings", () => ({
	saveOrgGeneral: vi.fn(),
	deleteOrganization: vi.fn(),
}));
vi.mock("@/lib/org-url", () => ({ orgHost: () => "alethialabs.io", orgUrl: (slug: string) => `alethialabs.io/${slug}` }));

import { OrgGeneralSkeleton } from "@/components/settings/general/org-general-skeleton";
import type { MemberRow } from "@/app/server/actions/members";
import { COMMUNITY_ENTITLEMENTS } from "@/lib/billing/plan";
import { orpc } from "@/lib/rpc/client";
import { ACME, EXCEPTION_POLICY, mountOrgGeneral, seededClient } from "../../support/general-settings";

/** The owner's page, with the exception limit theirs to change. */
function renderOwnerPage() {
	const client = seededClient();
	// The workspace context the [org] layout hydrates: the org resolved and the caller its owner, as on
	// a real first load. Without it the page cannot name the org, and its Leave row says so ("Reload the
	// page to leave this organization"), which no first load shows.
	client.setQueryData(orpc.workspace.context.queryKey(), {
		activeOrgId: "org-1",
		organizations: [{ id: "org-1", name: "Acme", slug: "acme", logo: null, role: "owner", plan: "pro", status: "active" }],
		entitlements: COMMUNITY_ENTITLEMENTS,
		isHosted: true,
	});
	// The member list the route prefetches: another active owner, so Leave is open.
	const owner = (id: string): MemberRow => ({
		id,
		userId: `u-${id}`,
		name: id,
		username: null,
		email: `${id}@acme.test`,
		image: null,
		role: "owner",
		joinedAt: "2026-01-01T00:00:00.000Z",
		teams: [],
		status: "active",
		lastActiveAt: "2026-12-30T23:59:00.000Z",
	});
	client.setQueryData(orpc.members.list.queryKey({ input: undefined }), [owner("me"), owner("ana")]);
	client.setQueryData(orpc.settings.org.queryKey(), { scope: "organization", settings: ACME });
	client.setQueryData(orpc.evidence.exceptionPolicy.queryKey(), { ...EXCEPTION_POLICY, canManage: true });
	return mountOrgGeneral(client);
}

/** Text with its whitespace runs collapsed, the way it reads on screen. */
function words(el: Element | null | undefined): string {
	return (el?.textContent ?? "").replace(/\s+/g, " ").trim();
}

/** A `SettingsField` row's label: the `<span id>` its controls point `aria-labelledby` at. */
const LABEL = "section span[id].font-medium";

/** Every `SettingsField` row in `root`: its label span's grandparent, keyed by the label. */
function fieldRows(root: Element): Map<string, Element> {
	const rows = new Map<string, Element>();
	for (const label of root.querySelectorAll(LABEL)) {
		const row = label.parentElement?.parentElement;
		if (row) rows.set(words(label), row);
	}
	return rows;
}

/**
 * The page's geometry-deciding outline: each section's heading, whether it sits in the two-column
 * grid, its rows' label and hint, the fixed notes under a control, the Save band's note, and each
 * danger row's title and description, with the org's name taken out.
 */
function outline(root: Element, orgName: string) {
	return [...root.querySelectorAll("section")].map((section) => ({
		heading: words(section.querySelector("h2")),
		// The wrapper's classes: `SettingsColumns`' grid for the two side-by-side panels, none for the
		// full-width Danger zone.
		wrapper: section.parentElement?.className ?? null,
		rows: [...section.querySelectorAll(LABEL.replace("section ", ""))].map((label) => {
			const row = label.parentElement?.parentElement;
			return {
				label: words(label),
				hint: words(label.nextElementSibling),
				notes: [...(row?.lastElementChild?.querySelectorAll("span.text-ui-2xs") ?? [])].map(words),
			};
		}),
		saveNote: words(section.querySelector(".bg-surface-sunken.border-t > span")),
		// A danger row is a group NAMED by its title (`aria-labelledby`); a segmented control is a group
		// too, but labelled by `aria-label`, and is a control, not a row.
		dangerRows: [...section.querySelectorAll('[role="group"][aria-labelledby]')].map((group) => ({
			title: words(group.querySelector("[id]")),
			description: words(group.querySelector(".max-w-\\[52ch\\]")).replace(orgName, "").replace(/\s+/g, " "),
		})),
	}));
}

describe("OrgGeneralSkeleton — the form's layout while the read is pending", () => {
	it("draws the form's sections, rows, hints, notes and danger rows, in the form's column grid", () => {
		const skeleton = render(<OrgGeneralSkeleton />);
		const skeletonOutline = outline(skeleton.container, ACME.name);
		skeleton.unmount();
		const form = renderOwnerPage();
		const formOutline = outline(form.container, ACME.name);

		expect(skeletonOutline).toEqual(formOutline);
		// The comparison is about something: three sections in ONE column (no two-column grid, Δ1),
		// four profile rows (no Primary address, Δ6), the limit's row, and three danger rows (Transfer,
		// Leave and Delete), with every foot empty while nothing has changed (Δ2).
		const inColumns = (wrapper: string | null) => wrapper?.includes("grid-cols-2") ?? false;
		expect(formOutline.map((s) => [s.heading, inColumns(s.wrapper), s.rows.length, s.dangerRows.length, s.saveNote])).toEqual([
			["Organization profile", false, 4, 0, ""],
			["Verification exceptions", false, 1, 0, ""],
			["Danger zone", false, 0, 3, ""],
		]);
	});

	it("puts a placeholder at each real control's height", () => {
		const skeleton = render(<OrgGeneralSkeleton />);
		const sRows = fieldRows(skeleton.container);
		const control = (label: string, selector: string) =>
			sRows.get(label)?.lastElementChild?.querySelector(`[data-slot="skeleton"]${selector}`) ?? null;

		// The logo's 56px avatar; the 38px inputs; the textarea's 76px floor.
		expect(control("Logo", ".size-14")).not.toBeNull();
		expect(control("Organization name", ".h-\\[38px\\]")).not.toBeNull();
		expect(control("Organization URL", ".h-\\[38px\\]")).not.toBeNull();
		expect(control("Description", ".h-\\[76px\\]")).not.toBeNull();
		skeleton.unmount();

		// …and those ARE the form's controls' heights, so a resized control fails here rather than on
		// the release gate.
		const fRows = fieldRows(renderOwnerPage().container);
		const formControl = (label: string, selector: string) =>
			fRows.get(label)?.lastElementChild?.querySelector(selector) ?? null;
		expect(formControl("Logo", "div[style*='height: 56px']")).not.toBeNull();
		expect(formControl("Organization name", "input.h-\\[38px\\]")).not.toBeNull();
		expect(formControl("Organization URL", "div.h-\\[38px\\]")).not.toBeNull();
		expect(formControl("Description", "textarea.min-h-\\[76px\\]")).not.toBeNull();
	});

	it("is one hidden region the page can tell from the form", () => {
		const { container } = render(<OrgGeneralSkeleton />);
		const root = container.querySelector('[data-slot="org-general-skeleton"]');
		expect(root).not.toBeNull();
		expect(root?.getAttribute("aria-hidden")).toBe("true");
		expect(container.querySelector("input, textarea, button, form")).toBeNull();
	});
});
