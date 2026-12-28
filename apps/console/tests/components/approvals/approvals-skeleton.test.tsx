// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The approvals routes' skeletons are their pages' shape (RUBRIC B2). The behaviour audit measured all
// three failing on dev run 52205508524: the inbox pane drew a framed box where the page draws text and
// fact rows (0.078 against 0.02), the full review's readiness box was half the height of the page's
// (0.032), and the access change review painted the plan review's frame over one bordered card
// (0.113). jsdom has no layout, so what is pinned here is the STRUCTURE the scores came from: which
// bordered boxes each skeleton draws, in which column, and that every line is a line box at a rung.

import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import AccessChangeReviewLoading from "@/app/(private)/[org]/~/approvals/changes/[id]/loading";
import ApprovalReviewLoading from "@/app/(private)/[org]/~/approvals/[id]/loading";
import { ApprovalsSkeleton } from "@/components/approvals/approvals-skeleton";
import { ReviewOpeningProvider } from "@/components/approvals/review-opening";
import { reviewOpeningOf, type SheetFrame } from "@/components/approvals/review-opening-model";

/** The `data-part` boxes under `root`, in document order. */
const parts = (root: Element | null) => Array.from(root?.querySelectorAll("[data-part]") ?? []).map((el) => el.getAttribute("data-part"));

describe("the inbox skeleton's pane", () => {
	it("draws no framed box in the 'what will change' column: a heading, a line and three bordered fact rows", () => {
		const { container } = render(<ApprovalsSkeleton />);
		const grid = container.querySelector('[data-skeleton="approvals"] .grid');
		const [changes, side] = Array.from(grid?.children ?? []);
		// The page's column is text and `Fact` rows, so no filled block taller than a line sits in it.
		const tall = Array.from(changes?.querySelectorAll('[data-slot="skeleton"]') ?? []).filter((el) => /\bh-(?:1[0-9]|[2-9][0-9])\b/.test(el.className));
		expect(tall).toEqual([]);
		const rows = changes?.querySelector(".divide-y")?.children;
		expect(rows).toHaveLength(3);
		// The digest and the note beside it, as the pane draws them.
		expect(parts(side ?? null)).toEqual(["digest", "note"]);
	});
});

describe("the full review's skeleton", () => {
	it("without an opening is a waiting request with a note: the note box in the story, the readiness box at the side", () => {
		const { container } = render(<ApprovalReviewLoading />);
		expect(parts(container)).toEqual(["note", "readiness", "digest"]);
	});

	it("draws the band, the note and the readiness box exactly as the request's opening says", () => {
		const bare = render(
			<ReviewOpeningProvider opening={{ band: false, note: false, pending: true }}>
				<ApprovalReviewLoading />
			</ReviewOpeningProvider>,
		);
		expect(parts(bare.container)).toEqual(["readiness", "digest"]);
		bare.unmount();

		const serious = render(
			<ReviewOpeningProvider opening={{ band: true, note: true, pending: true }}>
				<ApprovalReviewLoading />
			</ReviewOpeningProvider>,
		);
		expect(parts(serious.container)).toEqual(["band", "note", "readiness", "digest"]);
		serious.unmount();

		// Decided: the side keeps the digest alone.
		const decided = render(
			<ReviewOpeningProvider opening={{ band: false, note: true, pending: false }}>
				<ApprovalReviewLoading />
			</ReviewOpeningProvider>,
		);
		expect(parts(decided.container)).toEqual(["note", "digest"]);
	});

	it("reads the opening off the request's sheet: band for production or destroy while it waits, the note, waiting", () => {
		const sheet = (approval: Partial<SheetFrame["approval"]>): SheetFrame => ({
			approval: { status: "pending", operation: "deploy", environment_stage: "staging", note: null, ...approval },
		});
		expect(reviewOpeningOf(sheet({}))).toEqual({ band: false, note: false, pending: true });
		expect(reviewOpeningOf(sheet({ environment_stage: "production", note: "Rolling out the fix." }))).toEqual({ band: true, note: true, pending: true });
		expect(reviewOpeningOf(sheet({ operation: "destroy" })).band).toBe(true);
		expect(reviewOpeningOf(sheet({ status: "approved", environment_stage: "production" }))).toEqual({ band: false, note: false, pending: false });
	});
});

describe("the access change review's skeleton", () => {
	it("is ONE bordered card — header, the change beside the digest and the note, the decision — not the plan review's tabs", () => {
		const { container } = render(<AccessChangeReviewLoading />);
		const root = container.querySelector('[data-skeleton="access-change-review"]');
		expect(root?.getAttribute("aria-busy")).toBe("true");
		const card = root?.children[1];
		expect(card?.className).toContain("rounded-md border");
		expect(parts(card ?? null)).toEqual(["digest", "note"]);
		// No tab row: the plan review's `h-9` tab placeholder is not here.
		expect(root?.querySelector(".h-9")).toBeNull();
	});
});

describe("every skeleton line", () => {
	it("is a line box at a type rung, so it is exactly as tall as the line it stands for", () => {
		for (const ui of [<ApprovalsSkeleton key="inbox" />, <ApprovalReviewLoading key="review" />, <AccessChangeReviewLoading key="access" />]) {
			const { container, unmount } = render(ui);
			const lines = Array.from(container.querySelectorAll(".h-\\[1lh\\]"));
			expect(lines.length).toBeGreaterThan(5);
			for (const line of lines) expect(line.className).toMatch(/\btext-(?:ui-[0-9a-z]+|display-xs)\b/);
			unmount();
		}
	});
});
