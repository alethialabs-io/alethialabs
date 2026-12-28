// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// `InlineStatus` (#10094, SPEC §2 row 1): the result of an explicit save beside its button. The region
// exists while idle so the first change is announced, and a failure reads by its text and a square
// marker, never by colour alone.

import { act, render, renderHook, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { InlineStatus, useInlineStatus } from "../src/inline-status";
import { ENGLISH_UI_WORDS, UiWordsProvider } from "../src/ui-words";

describe("InlineStatus", () => {
	it("renders an empty status region while idle", () => {
		render(<InlineStatus state="idle" />);
		const region = screen.getByRole("status");
		expect(region).toBeEmptyDOMElement();
		expect(region).toHaveAttribute("data-state", "idle");
	});

	it("says Saving… with the mark, then Saved", () => {
		const { rerender } = render(<InlineStatus state="pending" />);
		expect(screen.getByRole("status")).toHaveTextContent("Saving…");
		rerender(<InlineStatus state="saved" />);
		expect(screen.getByRole("status")).toHaveTextContent("Saved");
	});

	it("shows a failure as its sentence with a square marker", () => {
		render(<InlineStatus state="failed" message="Couldn't save the policy. Try again." />);
		expect(screen.getByRole("status")).toHaveTextContent("Couldn't save the policy. Try again.");
		expect(document.querySelector('[data-slot="inline-status-marker"]')).not.toBeNull();
	});

	it("speaks the provider's language, and a prop still wins", () => {
		const { rerender } = render(
			<UiWordsProvider words={{ ...ENGLISH_UI_WORDS, saved: "Запазено" }}>
				<InlineStatus state="saved" />
			</UiWordsProvider>,
		);
		expect(screen.getByRole("status")).toHaveTextContent("Запазено");
		rerender(
			<UiWordsProvider words={{ ...ENGLISH_UI_WORDS, saved: "Запазено" }}>
				<InlineStatus state="saved" savedLabel="Published" />
			</UiWordsProvider>,
		);
		expect(screen.getByRole("status")).toHaveTextContent("Published");
	});
});

describe("useInlineStatus", () => {
	it("walks pending → saved → reset and pending → failed", () => {
		const { result } = renderHook(() => useInlineStatus());
		expect(result.current.state).toBe("idle");
		act(() => result.current.pending());
		expect(result.current.state).toBe("pending");
		act(() => result.current.saved());
		expect(result.current.state).toBe("saved");
		act(() => result.current.reset());
		expect(result.current.state).toBe("idle");
		act(() => result.current.failed("Couldn't save."));
		expect(result.current).toMatchObject({ state: "failed", message: "Couldn't save." });
	});

	it("drives the component through `status`", () => {
		const { result } = renderHook(() => useInlineStatus());
		act(() => result.current.saved());
		render(<InlineStatus status={result.current} />);
		expect(screen.getByRole("status")).toHaveTextContent("Saved");
	});
});
