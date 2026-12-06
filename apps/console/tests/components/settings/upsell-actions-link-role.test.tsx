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
//
// On a self-managed instance (#6939, artboards C2–C6) neither exists: the row is View license (a link
// to this instance's License page) and Learn more, and nothing offers the hosted upgrade or the
// sales sheet.

import { render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/components/org/upgrade-sheet-provider", () => ({
	useUpgradeSheet: () => ({ openUpgrade: vi.fn() }),
}));
// The sheet itself is tested in tests/components/enterprise/talk-to-sales-sheet.test.tsx.
vi.mock("@/components/enterprise/talk-to-sales-sheet", () => ({
	TalkToSalesButton: () => <button type="button">Talk to sales</button>,
}));
vi.mock("@/lib/stores/use-workspace-store", () => ({ useActiveOrgSlug: () => "acme" }));

import { FeatureUpsell } from "@/components/settings/upgrade/feature-upsell";
import { UpgradeDialog } from "@/components/settings/upgrade/upgrade-dialog";
import { UpsellActions } from "@/components/settings/upgrade/upsell-actions";
import type { ShellEdition } from "@/components/shell/shell-edition";
import { ShellEditionProvider } from "@/components/shell/shell-edition-provider";

const HOSTED: ShellEdition = { deployment: "hosted", edition: "enterprise", offering: "hosted" };
const SELF_MANAGED: ShellEdition = { deployment: "self-managed", edition: "enterprise", offering: "self-hosted" };
const LICENSED: ShellEdition = { deployment: "self-managed", edition: "enterprise", offering: "enterprise" };
/** A console with a billing provider that is not the hosted deployment: the release gate's e2e legs. */
const SELLING: ShellEdition = { deployment: "self-managed", edition: "enterprise", offering: "self-hosted", sellsPlans: true };

/** Renders `ui` inside the shell's edition. */
function renderOn(edition: ShellEdition, ui: ReactNode) {
	return render(<ShellEditionProvider edition={edition}>{ui}</ShellEditionProvider>);
}

describe("UpsellActions on the hosted service", () => {
	it("an Enterprise feature's Talk to sales opens the sheet in place; Learn more is a link", () => {
		renderOn(HOSTED, <UpsellActions feature="teams" />);
		expect(screen.getByRole("button", { name: "Talk to sales" })).toBeInTheDocument();
		expect(screen.queryByRole("link", { name: /contact sales|talk to sales/i })).toBeNull();
		expect(screen.getByRole("link", { name: "Learn more" })).toHaveAttribute("href");
		expect(screen.queryByRole("button", { name: "Learn more" })).toBeNull();
	});

	it("a Pro feature's upgrade opens the sheet in place, so it stays a button", () => {
		renderOn(HOSTED, <UpsellActions feature="invite" />);
		expect(screen.getByRole("button", { name: /^Upgrade to / })).toBeInTheDocument();
		expect(screen.queryByRole("link", { name: /^Upgrade to / })).toBeNull();
		expect(screen.getByRole("link", { name: "Learn more" })).toHaveAttribute("href");
	});

	it("the panel keeps 'Available on the {plan} plan.'", () => {
		renderOn(HOSTED, <FeatureUpsell feature="invite" />);
		expect(screen.getByText("Available on the Pro plan.")).toBeInTheDocument();
	});
});

describe("UpsellActions on a self-managed instance (#6939)", () => {
	it.each(["invite", "alerting", "byoRunners", "teams", "sso"] as const)(
		"%s: View license and Learn more, and no upgrade, no sales sheet",
		(feature) => {
			renderOn(SELF_MANAGED, <UpsellActions feature={feature} />);
			expect(screen.getByRole("link", { name: "View license" })).toHaveAttribute("href", "/acme/~/settings/license");
			expect(screen.getByRole("link", { name: "Learn more" })).toHaveAttribute("href");
			expect(screen.queryByRole("button", { name: /^Upgrade/ })).toBeNull();
			expect(screen.queryByRole("button", { name: "Talk to sales" })).toBeNull();
		},
	);

	it("a Pro feature reads 'Requires an Enterprise license.' (Q6)", () => {
		renderOn(SELF_MANAGED, <FeatureUpsell feature="invite" />);
		expect(screen.getByText("Requires an Enterprise license.")).toBeInTheDocument();
		expect(screen.queryByText(/Available on the/)).toBeNull();
	});

	it("a licensed instance whose license lacks the feature reads 'Not included in this instance's license.' (C3)", () => {
		renderOn(LICENSED, <FeatureUpsell feature="alerting" />);
		expect(screen.getByText("Not included in this instance's license.")).toBeInTheDocument();
	});

	it("the dialog says the same and offers the same row (C6)", () => {
		renderOn(SELF_MANAGED, <UpgradeDialog feature="roles" open onOpenChange={() => {}} />);
		expect(screen.getByText(/Requires an Enterprise license\./)).toBeInTheDocument();
		expect(screen.getByRole("link", { name: "View license" })).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Talk to sales" })).toBeNull();
	});

	it("an instance that sells plans keeps the purchase, whatever its deployment flag", () => {
		renderOn(SELLING, <UpsellActions feature="invite" />);
		expect(screen.getByRole("button", { name: /^Upgrade to / })).toBeInTheDocument();
		expect(screen.queryByRole("link", { name: "View license" })).toBeNull();
	});

	it("outside the shell (edition not known) nothing hosted is offered", () => {
		render(<UpsellActions feature="invite" />);
		expect(screen.queryByRole("button", { name: /^Upgrade/ })).toBeNull();
		expect(screen.getByRole("link", { name: "View license" })).toBeInTheDocument();
	});
});
