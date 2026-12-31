// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Component test for the redesigned Activity feed: bold actor + target segments, the Denied
// badge, avatar image-vs-initials fallback, day grouping with clock times, the empty state, and where the
// caller's paging footer goes (the shared `ListFooter`, LST-10 #7492 — its own states are
// locked in tests/components/settings/activity/activity-paging.test.tsx).

import { render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ActivityRow } from "@/app/server/actions/activity";
import { ActivityFeed } from "@/components/settings/activity/activity-feed";
import type { ActivityContext } from "@/components/settings/activity/humanize-event";

const ctx: ActivityContext = {
	resolveName: (type, id) => (type === "project" && id === "project-1" ? "my-api" : null),
};

function row(over: Partial<ActivityRow> = {}): ActivityRow {
	return {
		id: "1",
		actorId: "u-1",
		actorName: null,
		actorEmail: "borislav@tovr.eu",
		actorImage: null,
		actorUsername: null,
		action: "manage_alerts",
		resourceType: "alert",
		resourceId: null,
		resourceName: null,
		decision: true,
		reason: null,
		ts: "2026-06-20T10:00:00.000Z",
		...over,
	};
}

describe("ActivityFeed", () => {
	it("bolds the actor and the action target", () => {
		render(<ActivityFeed rows={[row()]} ctx={ctx} />);
		// "borislav@tovr.eu updated alert settings" → actor + target bold, "updated" plain.
		expect(screen.getByText("borislav").tagName).toBe("STRONG");
		expect(screen.getByText("alert settings").tagName).toBe("STRONG");
		expect(screen.getByText(/updated/)).toBeInTheDocument();
		// One line only — the email is not rendered as a second line.
		expect(screen.queryByText("borislav@tovr.eu")).toBeNull();
	});

	it("shows a release's record on its row (#6927)", () => {
		render(
			<ActivityFeed
				rows={[
					row({
						action: "release",
						resourceType: "project",
						resourceName: "shop/prod",
						details: {
							kind: "release",
							reason: "Moving to our own pipeline",
							resources: 47,
							cloud_identity_id: null,
							bundle_sha256: "9c1e" + "0".repeat(56) + "a07b",
							approval_id: null,
						},
					}),
				]}
				ctx={ctx}
			/>,
		);
		expect(screen.getByText("shop/prod").tagName).toBe("STRONG");
		expect(screen.getByText(/47 resources handed over · bundle sha256 9c1e…a07b/)).toBeInTheDocument();
		expect(screen.getByText(/reason: Moving to our own pipeline/)).toBeInTheDocument();
	});

	it("renders the resolved resource name in the target", () => {
		render(
			<ActivityFeed
				rows={[row({ action: "create", resourceType: "project", resourceId: "project-1" })]}
				ctx={ctx}
			/>,
		);
		expect(screen.getByText("project my-api").tagName).toBe("STRONG");
	});

	it("renders the RECORDED name of a project that no longer exists (#6735)", () => {
		// The live lookup (ctx) knows nothing about this id — the project is gone.
		render(
			<ActivityFeed
				rows={[
					row({
						action: "destroy",
						resourceType: "project",
						resourceId: "project-deleted",
						resourceName: "qa-20261116-proj",
					}),
				]}
				ctx={ctx}
			/>,
		);
		expect(screen.getByText("project qa-20261116-proj").tagName).toBe("STRONG");
		expect(screen.queryByText("a project")).toBeNull();
	});

	it("flags denials with a badge and shows the reason", () => {
		render(
			<ActivityFeed
				rows={[
					row({
						action: "export_activity",
						resourceType: "activity",
						decision: false,
						reason: "Not an admin",
					}),
				]}
				ctx={ctx}
			/>,
		);
		expect(screen.getByText("Denied")).toBeInTheDocument();
		expect(screen.getByText("an activity-log export").tagName).toBe("STRONG");
		// R6 E-24: the deny reason is on the row as text — a `title` reached only a mouse hover.
		expect(screen.getByText("Not an admin")).toBeInTheDocument();
		expect(screen.queryByTitle("Not an admin")).toBeNull();
		// A neutral bordered tag (the approved mockup), not the failed tier's colour: a denied event
		// is a decision recorded, not something broken now.
		expect(screen.getByText("Denied").closest('[data-slot="badge"]')).not.toBeNull();
		expect(screen.getByText("Denied").closest(".vx-status--failed")).toBeNull();
	});

	it("shows the avatar image when present, else initials", () => {
		const { container, rerender } = render(
			<ActivityFeed
				rows={[row({ actorImage: "https://example.com/a.png" })]}
				ctx={ctx}
			/>,
		);
		expect(container.querySelector("img")).toBeInTheDocument();

		rerender(<ActivityFeed rows={[row({ actorImage: null })]} ctx={ctx} />);
		expect(container.querySelector("img")).toBeNull();
		expect(screen.getByText("BO")).toBeInTheDocument(); // initials of "borislav"
	});

	describe("day grouping (2026-12-31 design, Δ3)", () => {
		afterEach(() => {
			vi.useRealTimers();
		});

		// Local wall-clock instants, so the days are the same whatever zone the suite runs in.
		const at = (d: number, h: number, m: number) => new Date(2026, 11, d, h, m).toISOString();

		it("heads each day once — Today, Yesterday, then the weekday and date — and prints each row's clock time", () => {
			vi.useFakeTimers({ toFake: ["Date"] });
			vi.setSystemTime(new Date(2026, 11, 31, 14, 5));
			render(
				<ActivityFeed
					rows={[
						row({ id: "4", ts: at(31, 11, 2) }),
						row({ id: "3", ts: at(31, 9, 30) }),
						row({ id: "2", ts: at(30, 17, 12) }),
						row({ id: "1", ts: at(29, 16, 40) }),
					]}
					ctx={ctx}
				/>,
			);
			// Each day is a named region (the `<section>`), labelled small above its rows.
			const days = screen.getAllByRole("region").map((r) => r.getAttribute("aria-label"));
			expect(days).toEqual(["Today · Thu 31 Dec", "Yesterday · Wed 30 Dec", "Tue 29 Dec"]);
			expect(screen.queryAllByRole("heading")).toHaveLength(0);
			// Each row says its time once, and the day lives in the heading over it.
			expect(screen.getByText("11:02").tagName).toBe("TIME");
			expect(screen.getByText("09:30")).toBeInTheDocument();
			expect(screen.getByText("16:40")).toBeInTheDocument();
			// The full instant stays on the row, for a reader who copies or hovers it.
			expect(screen.getByText("11:02")).toHaveAttribute("dateTime", at(31, 11, 2));
			expect(screen.getByText("11:02")).toHaveAttribute("title", "31 Dec 2026, 11:02");
			// No relative time: the old column's "3 hours ago" lost the day after "Yesterday".
			expect(screen.queryByText(/ago$/)).toBeNull();
		});

		it("names each day's section after its heading", () => {
			vi.useFakeTimers({ toFake: ["Date"] });
			vi.setSystemTime(new Date(2026, 11, 31, 14, 5));
			render(<ActivityFeed rows={[row({ ts: at(31, 11, 2) })]} ctx={ctx} />);
			expect(screen.getByRole("region", { name: "Today · Thu 31 Dec" })).toBeInTheDocument();
		});
	});

	it("renders an empty state when there are no rows", () => {
		render(<ActivityFeed rows={[]} ctx={ctx} />);
		expect(screen.getByText(/no activity matches these filters/i)).toBeInTheDocument();
	});

	it("renders the caller's footer under the rows, and no paging control of its own", () => {
		render(<ActivityFeed rows={[row()]} ctx={ctx} footer={<p>the footer</p>} />);
		expect(screen.getByText("the footer")).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: /load more/i })).toBeNull();
	});

	it("renders the empty answer, not the footer, when there are no rows", () => {
		render(<ActivityFeed rows={[]} ctx={ctx} empty={<p>nothing</p>} footer={<p>the footer</p>} />);
		expect(screen.getByText("nothing")).toBeInTheDocument();
		expect(screen.queryByText("the footer")).toBeNull();
	});
});
