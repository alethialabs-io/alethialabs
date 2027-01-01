// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// RegionNotice's two options: `context`, the sentence said first naming what stays as it was, and
// `retry={false}`, which drops the Retry button where the region's own confirm already repeats the
// action. Without either, it renders as before: the problem's sentence and its Retry.

import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { RegionNotice, type RegionNoticeHandle } from "@/lib/actions/region-notice";

/** A handle holding one failure with a retry. */
function handle(retry = vi.fn()): RegionNoticeHandle {
	return {
		problem: { say: "Couldn't complete that. Try again.", reference: "abc123", retry },
		show: vi.fn(),
		clear: vi.fn(),
	};
}

describe("RegionNotice", () => {
	it("without options: the sentence and a Retry that clears, then runs again", () => {
		const retry = vi.fn();
		const h = handle(retry);
		render(<RegionNotice handle={h} />);
		expect(screen.getByRole("alert").textContent).toContain("Couldn't complete that. Try again.");
		fireEvent.click(screen.getByRole("button", { name: "Retry" }));
		expect(h.clear).toHaveBeenCalled();
		expect(retry).toHaveBeenCalled();
	});

	it("context is said first, before the problem's sentence", () => {
		render(<RegionNotice handle={handle()} context="A request still stays open for 1 hour." />);
		expect(screen.getByRole("alert").textContent?.startsWith("A request still stays open for 1 hour. Couldn't complete that.")).toBe(
			true,
		);
	});

	it("retry={false} offers no Retry, and still shows the reference", () => {
		render(<RegionNotice handle={handle()} retry={false} />);
		expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
		expect(screen.getByRole("alert").textContent).toContain("abc123");
	});

	it("renders nothing while there is no failure", () => {
		const { container } = render(<RegionNotice handle={{ problem: null, show: vi.fn(), clear: vi.fn() }} />);
		expect(container.textContent).toBe("");
	});
});
