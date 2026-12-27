// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The approvals inbox is TWO PANES from `md` up: the list at a fixed width on the left, the open
// request taking the rest on the right. #10269 built it as a grid, and on the founder's wide screen it
// stacked, putting the list across the top and the request under it, while /jobs beside it stayed side
// by side. These tests pin the row, so it cannot silently stack again.

import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { ApprovalsSkeleton } from "@/components/approvals/approvals-skeleton";
import {
	APPROVAL_PANE_MEASURE,
	APPROVALS_LIST,
	APPROVALS_SPLIT,
	APPROVALS_WIDE_QUERY,
} from "@/components/approvals/layout";

/** The classes of `el`, as a set. */
const classes = (el: Element | null | undefined) => new Set((el?.getAttribute("class") ?? "").split(/\s+/));

describe("the approvals inbox frame", () => {
	it("is a row from md up, a stack below it", () => {
		const split = new Set(APPROVALS_SPLIT.split(" "));
		expect(split.has("flex")).toBe(true);
		expect(split.has("md:flex-row")).toBe(true);
		expect(split.has("flex-col")).toBe(true);
		// No grid template to drop out from under it.
		expect([...split].some((c) => c.includes("grid"))).toBe(false);
	});

	it("the list keeps a fixed width beside the pane (the Jobs widths) and never shrinks; the pane takes the rest", () => {
		expect(APPROVALS_LIST.split(" ")).toEqual(expect.arrayContaining(["md:shrink-0", "md:w-[300px]", "lg:w-[22rem]", "xl:w-[24rem]", "2xl:w-[440px]"]));
		expect(APPROVAL_PANE_MEASURE.split(" ")).toEqual(expect.arrayContaining(["flex-1", "min-w-0"]));
	});

	it("the JavaScript that decides 'side by side' (auto-open, the Back button) uses the same breakpoint as the CSS", () => {
		// Tailwind's `md` is 48rem.
		expect(APPROVALS_WIDE_QUERY).toBe("(min-width: 48rem)");
	});

	it("the loading skeleton has the same two panes", () => {
		const { container } = render(<ApprovalsSkeleton />);
		const split = container.querySelector('[data-skeleton="approvals"] > div:nth-child(2)');
		expect(classes(split).has("md:flex-row")).toBe(true);
		const [list, pane] = Array.from(split?.children ?? []);
		expect(classes(list).has("2xl:w-[440px]")).toBe(true);
		expect(classes(pane).has("flex-1")).toBe(true);
		expect(classes(pane).has("md:block")).toBe(true);
	});
});
