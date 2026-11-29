// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// #8089: the owner's per-page strip after a gifted plan ended (gift-design SPEC §4): "Read-only on
// Hobby · {body}", and Restore Pro — Billing with the plan sheet — only for a viewer who may.

import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({ useParams: () => ({ org: "acme" }) }));

import { NOTICE } from "@/components/gifts/banners/gift-notice-copy";
import { ReadOnlyStrip } from "@/components/gifts/read-only-strip";

describe("ReadOnlyStrip", () => {
	it("says read-only on Hobby with the page's sentence, and offers Restore Pro", () => {
		render(<ReadOnlyStrip body={NOTICE.readOnlyRunners} canRestore />);
		const strip = screen.getByRole("status", { name: "Read-only on Hobby" });
		expect(strip.textContent).toContain(`Read-only on Hobby · ${NOTICE.readOnlyRunners}`);
		expect(screen.getByRole("link", { name: "Restore Pro" }).getAttribute("href")).toMatch(/\/acme\/.*settings\/billing\?keep=pro$/);
	});

	it("says what the runners still do: plan and tear down, with the deploy pause or its date (#8143)", () => {
		expect(NOTICE.readOnlyRunners).toBe("Your runners still plan and tear down. New deploys are paused until you restore Pro.");
		render(<ReadOnlyStrip body={NOTICE.readOnlyRunnersWindDown("10 Dec 2026")} canRestore />);
		expect(screen.getByRole("status").textContent).toContain(
			"Your runners still plan and tear down, and take new deploys within Hobby's limits until 10 Dec 2026.",
		);
	});

	it("offers nothing to restore without the billing permission", () => {
		render(<ReadOnlyStrip body={NOTICE.readOnlyMembers("Acme Cloud")} canRestore={false} />);
		expect(screen.getByRole("status").textContent).toContain("Members other than you can view Acme Cloud");
		expect(screen.queryByRole("link", { name: "Restore Pro" })).toBeNull();
	});
});
