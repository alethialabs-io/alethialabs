// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// EDN-E8-UI (#8655) — Settings › Activity › Streaming, state by state, as the signed-off design draws
// it: a member's one line (Q7), the three empty states, rows in each state, the limit, a lapsed plan
// (pause and delete live, the rest disabled with the reason), pause confirming and resume not (Q4),
// re-validate with the server's refusal inline, the delivery-address card, and the add sheet with a
// generated webhook secret (Q5) and the S3 trust policy with the organization's subject (Q2).

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AuditStreamDestinationView } from "@/lib/audit-stream/destinations";
import type { AuditStreamBootstrap } from "@/lib/rpc/procedures/audit-stream";
import type { FakeHandler } from "@/tests/helpers/fake-orpc";

const h = vi.hoisted(() => ({
	create: vi.fn(),
	update: vi.fn(),
	revalidate: vi.fn(),
	setEnabled: vi.fn(),
	remove: vi.fn(),
	openUpgrade: vi.fn(),
	toast: { success: vi.fn(), error: vi.fn() },
	handlers: {} as Record<string, FakeHandler>,
}));

vi.mock("next/navigation", () => ({
	useRouter: () => ({ replace: vi.fn(), push: vi.fn(), refresh: vi.fn() }),
	usePathname: () => "/acme/~/settings/activity",
	useSearchParams: () => new URLSearchParams(),
}));
vi.mock("@/lib/rpc/client", async () => {
	const { fakeOrpc } = await import("@/tests/helpers/fake-orpc");
	return { orpc: fakeOrpc(h.handlers).orpc };
});
vi.mock("@/app/server/actions/audit-stream", () => ({
	createAuditStreamDestination: h.create,
	updateAuditStreamDestination: h.update,
	revalidateAuditStreamDestination: h.revalidate,
	setAuditStreamDestinationEnabled: h.setEnabled,
	deleteAuditStreamDestination: h.remove,
}));
vi.mock("@/components/org/upgrade-sheet-provider", () => ({
	useUpgradeSheet: () => ({ openUpgrade: h.openUpgrade }),
}));
vi.mock("sonner", () => ({ toast: h.toast }));
// The sheet itself is tested in tests/components/enterprise/talk-to-sales-sheet.test.tsx.
vi.mock("@/components/enterprise/talk-to-sales-sheet", () => ({
	TalkToSalesButton: ({ children }: { children: ReactNode }) => <button type="button">{children}</button>,
}));

import { AuditStreamSection } from "@/components/settings/audit-stream/audit-stream-section";
import { AUDIT_STREAM_UPSELL } from "@/lib/validations/audit-stream-config";

const ORG = "0b7f2c9e-5d1a-4c3e-9f20-7a1b6d4e8c35";

/** An entitled owner's bootstrap on the hosted service; `over` applied. */
function boot(over: Partial<AuditStreamBootstrap> = {}): AuditStreamBootstrap {
	return {
		entitled: true,
		canManage: true,
		maxDestinations: 3,
		privateDestinationsAllowed: false,
		egress: { schema_version: 1, published: true, addresses: ["203.0.113.24", "2001:db8:4a::/48"] },
		s3Trust: { issuer: "https://alethialabs.io/api/oidc", audience: "sts.amazonaws.com", subject: `alethia:audit-stream:org:${ORG}` },
		instance: "hosted",
		...over,
	};
}

let n = 0;
/** One destination: an active webhook; `over` applied. */
function dest(over: Partial<AuditStreamDestinationView> = {}): AuditStreamDestinationView {
	n += 1;
	return {
		id: `00000000-0000-4000-8000-00000000000${n}`,
		name: `Destination ${n}`,
		kind: "webhook",
		config: { kind: "webhook", url: "https://siem.acme.com/alethia/events", format: "json_array" },
		hasSecret: true,
		enabled: true,
		state: "active",
		consecutiveFailures: 0,
		lastError: null,
		startsAt: "2026-12-03T10:14:00Z",
		lastAttemptAt: "2026-12-05T15:02:00Z",
		lastSuccessAt: "2026-12-05T15:02:00Z",
		nextAttemptAt: null,
		stateChangedAt: null,
		createdAt: "2026-12-03T10:14:00Z",
		updatedAt: "2026-12-03T10:14:00Z",
		...over,
	};
}

/** A fresh query client around `children`. */
function wrapper({ children }: { children: ReactNode }) {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false, retryDelay: 0 } } });
	return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

/** Serves the two reads and renders the section. */
function renderSection(b: AuditStreamBootstrap, rows: AuditStreamDestinationView[] = []) {
	const reads: string[] = [];
	h.handlers["auditStream.bootstrap"] = async () => {
		reads.push("bootstrap");
		return b;
	};
	h.handlers["auditStream.destinations"] = async () => {
		reads.push("destinations");
		return rows;
	};
	render(<AuditStreamSection orgSlug="acme" />, { wrapper });
	return { reads };
}

beforeEach(() => {
	for (const fn of [h.create, h.update, h.revalidate, h.setEnabled, h.remove, h.openUpgrade, h.toast.success, h.toast.error]) {
		fn.mockReset();
	}
	for (const key of Object.keys(h.handlers)) delete h.handlers[key];
});

describe("who sees what", () => {
	it("a member who cannot manage members: one line, no rows, and the destinations are never read (Q7)", async () => {
		const { reads } = renderSection(boot({ canManage: false }), [dest()]);
		expect(await screen.findByText(/visible to people who can manage members/)).toBeTruthy();
		expect(screen.queryByRole("list", { name: "Streaming destinations" })).toBeNull();
		expect(reads).toEqual(["bootstrap"]);
	});

	it("entitled with nothing yet: the empty state, and Add on the heading", async () => {
		renderSection(boot());
		expect(await screen.findByText("No destinations")).toBeTruthy();
		expect(screen.getByRole("button", { name: "Add destination" })).toBeEnabled();
	});

	// 2026-12-31 design, Δ5: the page's ONE upsell. It names CSV export too (the Export button is not
	// drawn on this plan), and its one button is Talk to sales, as SCIM's and SSO's are.
	it("not entitled: the one upsell names export, offers Talk to sales, and no Add", async () => {
		renderSection(boot({ entitled: false }));
		expect(await screen.findByText("Send the activity log to your SIEM or an S3 bucket")).toBeTruthy();
		expect(screen.getByText(/Streaming and CSV export come with Enterprise\./)).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Add destination" })).toBeNull();
		expect(screen.getByRole("button", { name: "Talk to sales" })).toBeTruthy();
		expect(screen.queryByRole("button", { name: "See Enterprise" })).toBeNull();
		expect(h.openUpgrade).not.toHaveBeenCalled();
	});

	it("a community build: streaming is part of Enterprise, and no upgrade sheet", async () => {
		renderSection(boot({ entitled: false, instance: "community", egress: { schema_version: 1, published: false, addresses: [] } }));
		expect(await screen.findByText("Audit-log streaming is part of Alethia Enterprise")).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Talk to sales" })).toBeNull();
	});
});

describe("the rows", () => {
	it("at the limit, Add stays visible, disabled with the reason", async () => {
		renderSection(boot(), [dest(), dest(), dest()]);
		const list = await screen.findByRole("list", { name: "Streaming destinations" });
		expect(within(list).getAllByRole("listitem")).toHaveLength(3);
		const add = screen.getByRole("button", { name: "Add destination" });
		expect(add).toBeDisabled();
		expect(add).toHaveAccessibleDescription("An organization can stream to 3 destinations. Delete one to add another.");
	});

	it("a stopped row: Stopped, its last error, Fix settings and Re-validate; a refusal stays on the row", async () => {
		h.revalidate.mockResolvedValue({
			ok: false,
			error: { kind: "conflict", message: "That address cannot be used: hooks.acme.internal resolves to a private address." },
		});
		renderSection(boot(), [
			dest({ state: "invalid", lastError: "The webhook answered HTTP 401", stateChangedAt: "2026-12-04T18:40:00Z" }),
		]);
		expect(await screen.findByText("Stopped")).toBeTruthy();
		expect(screen.getByText("The webhook answered HTTP 401")).toBeTruthy();
		expect(screen.getByRole("button", { name: "Fix settings" })).toBeEnabled();
		await userEvent.setup().click(screen.getByRole("button", { name: "Re-validate" }));
		await waitFor(() => expect(h.revalidate).toHaveBeenCalledTimes(1));
		expect(await screen.findByRole("alert")).toHaveTextContent(/resolves to a private address/);
	});

	it("the switch pauses and resumes at once, with no confirmation (rung 0, #10094)", async () => {
		const active = dest({ name: "SOC webhook" });
		h.setEnabled.mockResolvedValue({ ok: true, data: { ...active, enabled: false } });
		renderSection(boot(), [active, dest({ name: "Datadog EU", enabled: false, kind: "datadog", config: { kind: "datadog", site: "datadoghq.eu" } })]);
		const user = userEvent.setup();
		await user.click(await screen.findByRole("switch", { name: "Streaming to SOC webhook" }));
		await waitFor(() => expect(h.setEnabled).toHaveBeenCalledWith({ id: active.id, enabled: false }));
		expect(screen.queryByRole("alertdialog")).toBeNull();

		await user.click(screen.getByRole("switch", { name: "Streaming to Datadog EU" }));
		await waitFor(() => expect(h.setEnabled).toHaveBeenCalledTimes(2));
		expect(h.setEnabled.mock.calls[1]?.[0]).toMatchObject({ enabled: true });
	});

	it("a lapsed plan: a notice, pause live, resume and Add disabled with the server's sentence", async () => {
		renderSection(boot({ entitled: false }), [
			dest({ name: "SOC webhook" }),
			dest({ name: "Paused one", enabled: false }),
		]);
		expect(await screen.findByText(/Your plan no longer includes audit-log streaming/)).toBeTruthy();
		expect(screen.getByRole("switch", { name: "Streaming to SOC webhook" })).toBeEnabled();
		const resume = screen.getByRole("switch", { name: "Streaming to Paused one" });
		// base-ui's switch is a `span role="switch"`: disabled reads as `aria-disabled`.
		expect(resume).toHaveAttribute("aria-disabled", "true");
		expect(resume).toHaveAccessibleDescription(AUDIT_STREAM_UPSELL);
		const add = screen.getByRole("button", { name: "Add destination" });
		expect(add).toBeDisabled();
		expect(add).toHaveAccessibleDescription(AUDIT_STREAM_UPSELL);
	});
});

describe("the delivery-address card", () => {
	it("hosted and published: each address, and the 30-day notice", async () => {
		renderSection(boot(), [dest()]);
		expect(await screen.findByText("203.0.113.24")).toBeTruthy();
		expect(screen.getByText("2001:db8:4a::/48")).toBeTruthy();
		expect(screen.getByText(/A change is announced 30 days ahead\./)).toBeTruthy();
	});

	it("hosted, not yet published: says so, and not to allow-list by IP", async () => {
		renderSection(boot({ egress: { schema_version: 1, published: false, addresses: [] } }), [dest()]);
		expect(await screen.findByText("Not yet published")).toBeTruthy();
		expect(screen.getByText(/do not allow-list by IP yet/)).toBeTruthy();
	});

	it("self-managed: ask the operator, and the private-address switch when it is on", async () => {
		renderSection(boot({ instance: "self-managed", privateDestinationsAllowed: true, egress: { schema_version: 1, published: false, addresses: [] } }), [dest()]);
		expect(await screen.findByText(/delivers from its own network/)).toBeTruthy();
		expect(screen.getByText(/allows destinations on private addresses/)).toBeTruthy();
	});
});

describe("adding a destination", () => {
	it("a webhook with a generated secret: 43 characters, sent once with the config", async () => {
		h.create.mockResolvedValue({ ok: true, data: dest({ name: "SOC webhook" }) });
		renderSection(boot());
		const user = userEvent.setup();
		await user.click(await screen.findByRole("button", { name: "Add destination" }));
		await user.click(await screen.findByRole("radio", { name: /^Webhook/ }));
		await user.type(screen.getByLabelText("Name"), "SOC webhook");
		await user.type(screen.getByLabelText("Endpoint URL"), "https://siem.acme.com/alethia/events");
		await user.click(screen.getByRole("button", { name: "Generate" }));
		const field = screen.getByLabelText("Signing secret");
		if (!(field instanceof HTMLInputElement)) throw new Error("no secret field");
		expect(field.value).toMatch(/^[A-Za-z0-9_-]{43}$/);
		await user.click(screen.getByRole("button", { name: "Add destination" }));
		await waitFor(() => expect(h.create).toHaveBeenCalledTimes(1));
		expect(h.create.mock.calls[0]?.[0]).toEqual({
			name: "SOC webhook",
			config: { kind: "webhook", url: "https://siem.acme.com/alethia/events", format: "json_array" },
			secret: field.value,
		});
	});

	it("S3: no secret field, and the trust policy pins this organization's subject (Q2)", async () => {
		renderSection(boot());
		const user = userEvent.setup();
		await user.click(await screen.findByRole("button", { name: "Add destination" }));
		await user.click(await screen.findByRole("radio", { name: /^Amazon S3/ }));
		expect(screen.queryByLabelText(/secret|token|API key/i)).toBeNull();
		expect(screen.getByText("https://alethialabs.io/api/oidc")).toBeTruthy();
		expect(screen.getByLabelText("Role trust policy")).toHaveTextContent(`"alethialabs.io/api/oidc:sub": "alethia:audit-stream:org:${ORG}"`);
	});

	it("Datadog: the 18-hour notice heads the sheet, and the site picker is named by its label", async () => {
		renderSection(boot());
		const user = userEvent.setup();
		await user.click(await screen.findByRole("button", { name: "Add destination" }));
		await user.click(await screen.findByRole("radio", { name: /^Datadog Logs/ }));
		expect(screen.getByText("Datadog accepts events from the last 18 hours only")).toBeTruthy();
		expect(screen.getByRole("combobox", { name: "Site" })).toBeTruthy();
	});

	it("S3 on an instance with no issuer: the server's sentence, before anyone saves", async () => {
		renderSection(boot({ s3Trust: { issuer: null, audience: "sts.amazonaws.com", subject: `alethia:audit-stream:org:${ORG}` } }));
		const user = userEvent.setup();
		await user.click(await screen.findByRole("button", { name: "Add destination" }));
		await user.click(await screen.findByRole("radio", { name: /^Amazon S3/ }));
		expect(screen.getByText(/This instance has no OIDC issuer, so it cannot assume an AWS role\./)).toBeTruthy();
	});
});
