// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The system banner slot (#10094, SPEC §5.6): one banner at a time by priority, a lower one waiting
// rather than stacking, and a status region that exists before any banner does.

import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { BANNER_PRIORITY, SystemBannerSlot, setSystemBanner, useSystemBanner } from "../src/system-banner";

afterEach(() => {
	act(() => {
		for (const kind of BANNER_PRIORITY) setSystemBanner(kind, null);
	});
});

/** Registers one condition while mounted. */
function Raise({ message }: { message: string | null }) {
	useSystemBanner("live-paused", message ? { message } : null);
	return null;
}

describe("SystemBannerSlot", () => {
	it("is an empty status region until a condition is raised", () => {
		render(<SystemBannerSlot />);
		expect(screen.getByRole("status")).toBeEmptyDOMElement();
	});

	it("shows only the highest-priority condition, and the next once it clears", () => {
		render(<SystemBannerSlot />);
		act(() => setSystemBanner("live-paused", { message: "Live updates paused." }));
		act(() => setSystemBanner("offline", { message: "You're offline." }));
		act(() => setSystemBanner("new-version", { message: "Alethia was updated." }));
		expect(screen.getByRole("status")).toHaveTextContent("You're offline.");
		expect(screen.queryByText("Live updates paused.")).toBeNull();
		act(() => setSystemBanner("offline", null));
		expect(screen.getByRole("status")).toHaveTextContent("Alethia was updated.");
		expect(screen.getByRole("status")).toHaveAttribute("data-kind", "new-version");
	});

	it("puts active maintenance above everything", () => {
		render(<SystemBannerSlot />);
		act(() => setSystemBanner("offline", { message: "You're offline." }));
		act(() => setSystemBanner("maintenance-active", { message: "Maintenance in progress." }));
		expect(screen.getByRole("status")).toHaveTextContent("Maintenance in progress.");
	});

	it("offers its one action and its dismiss", () => {
		const reload = vi.fn();
		const dismiss = vi.fn();
		render(<SystemBannerSlot />);
		act(() =>
			setSystemBanner("new-version", {
				message: "Alethia was updated.",
				action: { label: "Reload", onSelect: reload },
				onDismiss: dismiss,
			}),
		);
		fireEvent.click(screen.getByRole("button", { name: "Reload" }));
		fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
		expect(reload).toHaveBeenCalledTimes(1);
		expect(dismiss).toHaveBeenCalledTimes(1);
	});

	it("clears a condition when its owner passes null or unmounts", () => {
		render(<SystemBannerSlot />);
		const { rerender, unmount } = render(<Raise message="Live updates paused." />);
		expect(screen.getByRole("status")).toHaveTextContent("Live updates paused.");
		rerender(<Raise message={null} />);
		expect(screen.getByRole("status")).toBeEmptyDOMElement();
		rerender(<Raise message="Live updates paused." />);
		unmount();
		expect(screen.getByRole("status")).toBeEmptyDOMElement();
	});
});
