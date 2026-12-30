// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The Jobs default view opens the top "Needs attention" job, which the route chose
// (components/jobs/workspace/auto-open.ts): never over a job the link names, never after the reader
// dismissed it, never on a layout where the pane replaces the list, and written to the address bar
// once, in place.

import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultJobOf, useDefaultJob, WORKSPACE_SPLIT_QUERY } from "@/components/jobs/workspace/auto-open";

const TOP = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const BASE = { arrival: TOP, linked: null, dismissed: false, split: true, focus: false };

describe("defaultJobOf", () => {
	it("opens the route's job when the link names none", () => {
		expect(defaultJobOf(BASE)).toBe(TOP);
	});

	it("never replaces a job the link names", () => {
		expect(defaultJobOf({ ...BASE, linked: OTHER })).toBeNull();
	});

	it("opens nothing once dismissed, with nothing chosen, on a narrow layout, or on the job's own page", () => {
		expect(defaultJobOf({ ...BASE, dismissed: true })).toBeNull();
		expect(defaultJobOf({ ...BASE, arrival: null })).toBeNull();
		expect(defaultJobOf({ ...BASE, split: false })).toBeNull();
		expect(defaultJobOf({ ...BASE, focus: true })).toBeNull();
	});
});

/** Stubs `matchMedia` so the split query answers `split`. */
function layout(split: boolean) {
	vi.stubGlobal("matchMedia", (query: string) => ({
		matches: query === WORKSPACE_SPLIT_QUERY ? split : false,
		addEventListener: () => {},
		removeEventListener: () => {},
	}));
}

/** The hook's props, typed once so `rerender` takes the same shape. */
interface Props {
	arrival: string | null;
	linked: string | null;
}

describe("useDefaultJob", () => {
	afterEach(() => vi.unstubAllGlobals());

	it("writes the default once, and a dismissal keeps it closed when the link loses its job", () => {
		layout(true);
		const write = vi.fn();
		const initialProps: Props = { arrival: TOP, linked: null };
		const { result, rerender } = renderHook((props: Props) => useDefaultJob({ ...props, focus: false }, write), { initialProps });
		expect(result.current.jobId).toBe(TOP);
		expect(write).toHaveBeenCalledTimes(1);
		expect(write).toHaveBeenCalledWith(TOP);
		// The write lands: the link names the job, so the default stands aside.
		rerender({ arrival: TOP, linked: TOP });
		expect(result.current.jobId).toBeNull();
		// The reader closes it.
		act(() => result.current.dismiss());
		rerender({ arrival: TOP, linked: null });
		expect(result.current.jobId).toBeNull();
		expect(write).toHaveBeenCalledTimes(1);
	});

	it("keeps the arrival's job when a later render names another", () => {
		layout(true);
		const write = vi.fn();
		const initialProps: Props = { arrival: TOP, linked: null };
		const { result, rerender } = renderHook((props: Props) => useDefaultJob({ ...props, focus: false }, write), { initialProps });
		rerender({ arrival: OTHER, linked: null });
		expect(result.current.jobId).toBe(TOP);
	});

	it("draws nothing and writes nothing where the pane replaces the list", () => {
		layout(false);
		const write = vi.fn();
		const { result } = renderHook(() => useDefaultJob({ arrival: TOP, linked: null, focus: false }, write));
		expect(result.current.jobId).toBeNull();
		expect(write).not.toHaveBeenCalled();
	});

	it("does not write over a job the link already names", () => {
		layout(true);
		const write = vi.fn();
		renderHook(() => useDefaultJob({ arrival: TOP, linked: OTHER, focus: false }, write));
		expect(write).not.toHaveBeenCalled();
	});
});
