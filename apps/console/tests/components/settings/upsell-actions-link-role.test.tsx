// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The upgrade CTAs that LEAVE the page are links, and say so (#5413); the ones that open a sheet in
// place are buttons.
//
// `UpsellActions` renders Learn more as `<a href target="_blank">` through base-ui's Button with
// `nativeButton={false}`, and base-ui stamps `role="button"` on any non-native render, so the release
// gate's RBAC flow once could not find the links in three of its dialogs (run 37063039802).
// "Upgrade to Pro" opens the upgrade sheet in place, and "Talk to sales" opens the in-app request
// sheet (#8255, which replaced the link out to the marketing site's form), so both are buttons.

import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/components/org/upgrade-sheet-provider", () => ({
	useUpgradeSheet: () => ({ openUpgrade: vi.fn() }),
}));
// The sheet itself is tested in tests/components/enterprise/talk-to-sales-sheet.test.tsx.
vi.mock("@/components/enterprise/talk-to-sales-sheet", () => ({
	TalkToSalesButton: () => <button type="button">Talk to sales</button>,
}));

import { UpsellActions } from "@/components/settings/upgrade/upsell-actions";

describe("UpsellActions", () => {
	it("an Enterprise feature's Talk to sales opens the sheet in place; Learn more is a link", () => {
		render(<UpsellActions feature="teams" />);
		expect(screen.getByRole("button", { name: "Talk to sales" })).toBeInTheDocument();
		expect(screen.queryByRole("link", { name: /contact sales|talk to sales/i })).toBeNull();
		expect(screen.getByRole("link", { name: "Learn more" })).toHaveAttribute("href");
		expect(screen.queryByRole("button", { name: "Learn more" })).toBeNull();
	});

	it("a Pro feature's upgrade opens the sheet in place, so it stays a button", () => {
		render(<UpsellActions feature="invite" />);
		expect(screen.getByRole("button", { name: /^Upgrade to / })).toBeInTheDocument();
		expect(screen.queryByRole("link", { name: /^Upgrade to / })).toBeNull();
		expect(screen.getByRole("link", { name: "Learn more" })).toHaveAttribute("href");
	});
});
