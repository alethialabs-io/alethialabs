// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The shell's system conditions (#10094, SPEC §2 rows 16 and 19): offline while the browser says so,
// clearing itself; the new-version banner once the server runs another build, with Reload, set aside
// for the rest of the tab's session when dismissed.

import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BANNER_PRIORITY, SystemBannerSlot, setSystemBanner } from "@repo/ui/system-banner";
import { MAINTENANCE_DISMISSED_KEY, NEW_VERSION_DISMISSED_KEY, SystemConditions } from "@/components/feedback/system-conditions";
import { markVersionSkew } from "@/lib/actions/version-skew";
import { setMaintenanceNotice } from "@/lib/maintenance-store";

let online = true;
Object.defineProperty(window.navigator, "onLine", { configurable: true, get: () => online });

/** The slot and the conditions, as the shell mounts them. */
function Shell() {
	return (
		<>
			<SystemBannerSlot />
			<SystemConditions />
		</>
	);
}

beforeEach(() => {
	online = true;
	window.sessionStorage.clear();
});

afterEach(() => {
	markVersionSkew(false);
	act(() => setMaintenanceNotice(null));
	act(() => {
		for (const kind of BANNER_PRIORITY) setSystemBanner(kind, null);
	});
});

describe("SystemConditions", () => {
	it("says nothing while online and current", () => {
		render(<Shell />);
		expect(screen.getByRole("status")).toBeEmptyDOMElement();
	});

	it("raises the offline banner on the offline event and clears it, unannounced, when back", () => {
		render(<Shell />);
		act(() => {
			online = false;
			window.dispatchEvent(new Event("offline"));
		});
		expect(screen.getByRole("status")).toHaveTextContent("You're offline. Changes can't be saved until the connection is back.");
		act(() => {
			online = true;
			window.dispatchEvent(new Event("online"));
		});
		expect(screen.getByRole("status")).toBeEmptyDOMElement();
	});

	it("raises the new-version banner on a skew, and dismissing it holds for the tab's session", () => {
		const { unmount } = render(<Shell />);
		act(() => markVersionSkew(true));
		expect(screen.getByRole("status")).toHaveTextContent("Alethia was updated.");
		expect(screen.getByRole("button", { name: "Reload" })).toBeTruthy();
		fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
		expect(screen.getByRole("status")).toBeEmptyDOMElement();
		expect(window.sessionStorage.getItem(NEW_VERSION_DISMISSED_KEY)).toBe("1");
		unmount();
		render(<Shell />);
		expect(screen.getByRole("status")).toBeEmptyDOMElement();
	});

	it("puts offline above a new version", () => {
		render(<Shell />);
		act(() => markVersionSkew(true));
		act(() => {
			online = false;
			window.dispatchEvent(new Event("offline"));
		});
		expect(screen.getByRole("status")).toHaveTextContent("You're offline.");
	});

	it("announces a scheduled window with its time and length, set aside for the session on dismiss", () => {
		render(<Shell />);
		act(() => setMaintenanceNotice({ state: "scheduled", startsAt: "2099-01-03T22:00:00Z", minutes: 30 }));
		const region = screen.getByRole("status");
		expect(region).toHaveTextContent(/^Maintenance on .+, for about 30 min\. Alethia may be unavailable then\./);
		fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
		expect(region).toBeEmptyDOMElement();
		expect(window.sessionStorage.getItem(MAINTENANCE_DISMISSED_KEY)).toBe("2099-01-03T22:00:00Z");
		act(() => setMaintenanceNotice({ state: "scheduled", startsAt: "2099-01-10T22:00:00Z" }));
		expect(region).toHaveTextContent(/^Maintenance on .+\. Alethia may be unavailable then\./);
	});

	it("says maintenance is in progress above everything else, with no way to dismiss it", () => {
		render(<Shell />);
		act(() => {
			online = false;
			window.dispatchEvent(new Event("offline"));
		});
		act(() => setMaintenanceNotice({ state: "active" }));
		expect(screen.getByRole("status")).toHaveTextContent("Alethia is under maintenance. Changes may not save until it ends.");
		expect(screen.queryByRole("button", { name: "Dismiss" })).toBeNull();
	});
});
