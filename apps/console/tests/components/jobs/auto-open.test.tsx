// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The Jobs default view opens the top "Needs attention" job (Jobs final design 2026-12-26): once per
// arrival, never over a job the link names, never on a layout where the pane replaces the list, and
// never when nothing needs attention (components/jobs/workspace/auto-open.ts).

import { renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { autoOpenDecision, useAutoOpenAttention, WORKSPACE_SPLIT_QUERY } from "@/components/jobs/workspace/auto-open";

const TOP = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const BASE = { selected: null, ready: true, firstAttention: TOP, split: true, focus: false };

describe("autoOpenDecision", () => {
	it("opens the first attention job when the link names none and the list has landed", () => {
		expect(autoOpenDecision(BASE)).toEqual({ kind: "open", jobId: TOP });
	});

	it("never replaces a job the link names, and counts that as the arrival's decision", () => {
		expect(autoOpenDecision({ ...BASE, selected: OTHER })).toEqual({ kind: "done" });
	});

	it("waits for the first page rather than deciding on an empty placeholder", () => {
		expect(autoOpenDecision({ ...BASE, ready: false, firstAttention: null })).toEqual({ kind: "wait" });
	});

	it("opens nothing when nothing needs attention, on a narrow layout, or on the job's own page", () => {
		expect(autoOpenDecision({ ...BASE, firstAttention: null })).toEqual({ kind: "done" });
		expect(autoOpenDecision({ ...BASE, split: false })).toEqual({ kind: "done" });
		expect(autoOpenDecision({ ...BASE, focus: true })).toEqual({ kind: "done" });
	});
});

/** Stubs `matchMedia` so the split query answers `split`. */
function layout(split: boolean) {
	vi.stubGlobal("matchMedia", (query: string) => ({ matches: query === WORKSPACE_SPLIT_QUERY ? split : false }));
}

describe("useAutoOpenAttention", () => {
	afterEach(() => vi.unstubAllGlobals());

	it("opens once: a later close (the link loses its job) does not reopen it", () => {
		layout(true);
		const open = vi.fn();
		const initialProps: { selected: string | null } = { selected: null };
		const { rerender } = renderHook(
			(props: { selected: string | null }) =>
				useAutoOpenAttention({ selected: props.selected, ready: true, firstAttention: TOP, focus: false }, open),
			{ initialProps },
		);
		expect(open).toHaveBeenCalledTimes(1);
		expect(open).toHaveBeenCalledWith(TOP);
		rerender({ selected: TOP });
		rerender({ selected: null });
		expect(open).toHaveBeenCalledTimes(1);
	});

	it("decides only once the list is ready, then sticks to that decision", () => {
		layout(true);
		const open = vi.fn();
		const initialProps: { ready: boolean; first: string | null } = { ready: false, first: null };
		const { rerender } = renderHook(
			(props: { ready: boolean; first: string | null }) =>
				useAutoOpenAttention({ selected: null, ready: props.ready, firstAttention: props.first, focus: false }, open),
			{ initialProps },
		);
		expect(open).not.toHaveBeenCalled();
		// The first page lands with nothing needing attention: the empty pane stays…
		rerender({ ready: true, first: null });
		// …and a job that starts needing attention later does not pull the pane open under the reader.
		rerender({ ready: true, first: OTHER });
		expect(open).not.toHaveBeenCalled();
	});

	it("does not open on a layout where the pane replaces the list", () => {
		layout(false);
		const open = vi.fn();
		renderHook(() => useAutoOpenAttention({ selected: null, ready: true, firstAttention: TOP, focus: false }, open));
		expect(open).not.toHaveBeenCalled();
	});

	it("does not open over a job the link already names", () => {
		layout(true);
		const open = vi.fn();
		renderHook(() => useAutoOpenAttention({ selected: OTHER, ready: true, firstAttention: TOP, focus: false }, open));
		expect(open).not.toHaveBeenCalled();
	});
});
