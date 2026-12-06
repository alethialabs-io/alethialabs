// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Settings › License (EDN-E4, #6939), drawn from the server's read: the artboards' states (A1, A3,
// A5, A6, A7, A8), the member view (A11) and the Check a license sheet's answers (B2, B3). The
// sheet's answers come from a stubbed `fetch`, so what is asserted is the words each answer draws.

import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LicensePage } from "@/components/settings/license/license-page";
import type { LicensePageRead } from "@/lib/license/types";

const NOW = "2026-12-06T12:00:00.000Z";

/** An owner's read of an active license ending 1 Dec 2027. */
function read(overrides: Partial<LicensePageRead> = {}, status: Partial<LicensePageRead["status"]> = {}): LicensePageRead {
	return {
		build: "enterprise",
		canManage: true,
		contact: { kind: "org-owners" },
		...overrides,
		status: {
			state: "active",
			subject: "Example GmbH",
			tier: "enterprise",
			expiresAt: "2027-12-01T00:00:00.000Z",
			graceEndsAt: "2027-12-31T00:00:00.000Z",
			capabilities: ["organizations", "teams", "customRoles"],
			...status,
		},
	};
}

/** Renders the page with a query client, as the shell provides one. */
function renderPage(r: LicensePageRead) {
	const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
	return render(
		<QueryClientProvider client={client}>
			<LicensePage read={r} orgSlug="acme" now={NOW} />
		</QueryClientProvider>,
	);
}

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("LicensePage", () => {
	it("A1: an owner sees the status, the licensee, what it unlocks and the install steps; no page heading", () => {
		renderPage(read());
		expect(screen.queryByRole("heading", { level: 1 })).toBeNull();
		expect(screen.getByText("Active")).toBeInTheDocument();
		expect(screen.getByText("Example GmbH")).toBeInTheDocument();
		expect(screen.getByText("1 Dec 2027 · in 360 days")).toBeInTheDocument();
		expect(screen.getByText("30 days after the end date")).toBeInTheDocument();
		expect(within(screen.getByRole("list", { name: "Unlocks" })).getAllByRole("listitem").map((li) => li.textContent)).toEqual([
			"Organizations",
			"Teams",
			"Custom roles",
		]);
		expect(screen.getByText("Check the license here first. Nothing is saved.")).toBeInTheDocument();
		expect(screen.getAllByRole("button", { name: "Check a license…" }).length).toBeGreaterThan(0);
	});

	it("A11: a member sees status, tier and expiry, and no licensee, no Check and no install steps", () => {
		renderPage(read({ canManage: false }, { subject: null }));
		expect(screen.getByText("Active")).toBeInTheDocument();
		expect(screen.queryByText("Licensed to")).toBeNull();
		expect(screen.queryByRole("button", { name: "Check a license…" })).toBeNull();
		expect(screen.queryByText(/ALETHIA_LICENSE_KEY/)).toBeNull();
		expect(
			screen.getByText("Only someone who runs this instance can install a license. Ask an owner of acme."),
		).toBeInTheDocument();
	});

	it("a member of a multi-org instance is pointed at the instance admins", () => {
		renderPage(read({ canManage: false, contact: { kind: "instance-admins", emails: ["ops@example.com"] } }, { subject: null }));
		expect(
			screen.getByText("Only someone who runs this instance can install a license. Ask an instance admin: ops@example.com."),
		).toBeInTheDocument();
	});

	it("A3: in grace the page states the exact day read-only starts", () => {
		renderPage(read({}, { state: "grace", expiresAt: "2026-12-02T00:00:00.000Z", graceEndsAt: "2027-01-01T00:00:00.000Z" }));
		expect(screen.getByText("Ended · grace period")).toBeInTheDocument();
		expect(screen.getByText(/Everything keeps working until 1 Jan 2027\./)).toBeInTheDocument();
		expect(screen.getByText("1 Jan 2027 · in 26 days")).toBeInTheDocument();
	});

	it("A5: an invalid license says one thing and shows no claims", () => {
		renderPage(read({}, { state: "invalid", subject: null, tier: null, expiresAt: null, graceEndsAt: null, capabilities: [] }));
		expect(screen.getByText("Not valid")).toBeInTheDocument();
		expect(screen.getByText("Nothing. Enterprise features are off.")).toBeInTheDocument();
		expect(screen.queryByText("Tier")).toBeNull();
		expect(document.body.textContent).not.toMatch(/signature|tamper|\bkeys?\b/i);
	});

	it("A6: an unknown status points at the console log and names no diagnostic", () => {
		renderPage(read({}, { state: "unknown", subject: null, tier: null, expiresAt: null, graceEndsAt: null, capabilities: [] }));
		expect(screen.getByText("Unknown")).toBeInTheDocument();
		expect(screen.getByText(/the console log has the details/)).toBeInTheDocument();
	});

	it("A7: no license on the Enterprise build is the empty state, with a mailto to sales, not the sales sheet", () => {
		renderPage(read({}, { state: "none", subject: null, tier: null, expiresAt: null, graceEndsAt: null, capabilities: [] }));
		expect(screen.getByText("No license installed")).toBeInTheDocument();
		expect(screen.getByRole("link", { name: "Email sales@alethialabs.io" })).toHaveAttribute("href", "mailto:sales@alethialabs.io");
	});

	it("A8: the Community build shows how to switch and no status card", () => {
		renderPage(read({ build: "community" }, { state: "none", subject: null }));
		expect(screen.getByText("This is the Community build")).toBeInTheDocument();
		expect(screen.getByRole("link", { name: "How to switch" })).toHaveAttribute("href", "/docs/self-host/enterprise-setup");
		expect(screen.queryByText("Status")).toBeNull();
	});
});

/** Opens the sheet, pastes `text` and checks it, with the route answering `result`. */
async function checkWith(text: string, result: object) {
	const fetchMock = vi.fn(async () => Response.json({ result }));
	vi.stubGlobal("fetch", fetchMock);
	renderPage(read());
	const user = userEvent.setup();
	await user.click(screen.getAllByRole("button", { name: "Check a license…" })[0]);
	await user.type(screen.getByLabelText("License"), text);
	await user.click(screen.getByRole("button", { name: "Check" }));
	return fetchMock;
}

describe("Check a license", () => {
	it("B3: an unusable license reads the one sentence", async () => {
		await checkWith("eyJa.eyJb.c", { kind: "unusable" });
		expect(await screen.findByText("This license can't be used on this instance. Ask Alethia Labs for a new one.")).toBeInTheDocument();
	});

	it("B3: text that is not a license says to paste the whole text", async () => {
		await checkWith("hello, this is my license", { kind: "not-a-license" });
		expect(await screen.findByText("This isn't a license. Paste the whole text you received.")).toBeInTheDocument();
	});

	it("B2: a valid license shows what it would do and the line to install it", async () => {
		const fetchMock = await checkWith("eyJa.eyJb.c", {
			kind: "valid",
			subject: "Example GmbH",
			tier: "enterprise",
			expiresAt: "2027-12-01T00:00:00.000Z",
			graceEndsAt: "2027-12-31T00:00:00.000Z",
			capabilities: ["organizations", "teams", "customRoles"],
			capabilityDelta: 0,
			replaces: { expiresAt: "2026-12-24T00:00:00.000Z" },
		});
		expect(await screen.findByText("Valid for this instance")).toBeInTheDocument();
		expect(screen.getByText("3 features, the same as now")).toBeInTheDocument();
		expect(screen.getByText("The license ending 24 Dec 2026")).toBeInTheDocument();
		expect(screen.getByText("ALETHIA_LICENSE_KEY=eyJa.eyJb.c")).toBeInTheDocument();
		expect(fetchMock).toHaveBeenCalledWith("/api/license/check", expect.objectContaining({ method: "POST" }));
	});

	it("B3: a failed check offers Try again; an unreadable answer is a failed check", async () => {
		await checkWith("eyJa.eyJb.c", { kind: "valid" });
		expect(await screen.findByText("Couldn't check the license. Try again.")).toBeInTheDocument();
	});
});
