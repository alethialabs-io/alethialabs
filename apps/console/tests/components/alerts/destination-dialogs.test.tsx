// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Alerts page · the destination dialogs (P2-4), each opened from the URL (§4). Adding sends a test
// and keeps the form open with the answer when it does not get through; a destination shows who uses
// it and what it sent; "Owners and admins" has no edit or delete; a pause or delete names what stops.

import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ChannelDTO, PolicyDTO } from "@/app/server/actions/alerts";
import type { AlertsHub } from "@/components/alerts/alerts-hub";
import type { FakeCall, FakeHandler } from "@/tests/helpers/fake-orpc";
import { queryWrapper } from "@/tests/helpers/query-wrapper";

const h = vi.hoisted(() => ({
	handlers: {} as Record<string, FakeHandler>,
	calls: [] as FakeCall[],
	params: new URLSearchParams(),
	push: vi.fn(),
	replace: vi.fn(),
}));
const actions = vi.hoisted(() => ({
	addChannel: vi.fn(),
	updateChannel: vi.fn(),
	deleteChannel: vi.fn(),
	rotateChannelSecret: vi.fn(),
	endSigningOverlap: vi.fn(),
	setChannelEnabled: vi.fn(),
	verifyChannel: vi.fn(),
}));
vi.mock("@/lib/rpc/client", async () => {
	const { fakeOrpc } = await import("@/tests/helpers/fake-orpc");
	return { orpc: fakeOrpc(h.handlers, h.calls).orpc };
});
vi.mock("@/app/server/actions/alerts", () => actions);
vi.mock("next/navigation", () => ({
	useRouter: () => ({ push: h.push, replace: h.replace }),
	usePathname: () => "/acme/~/alerts",
	useSearchParams: () => h.params,
}));

import { DestinationDialogs } from "@/components/alerts/destination-dialogs";

/** A destination with sensible defaults; `over` replaces any field. */
function channel(over: Partial<ChannelDTO> = {}): ChannelDTO {
	return {
		id: "c1",
		type: "webhook",
		name: "Platform hook",
		enabled: true,
		is_verified: true,
		recipients: [],
		audience: null,
		has_secret: true,
		last_verified_at: null,
		retired_reason: null,
		...over,
	};
}

/** A rule sending to `channelIds`. */
function rule(id: string, name: string, channelIds: string[]): PolicyDTO {
	return {
		id,
		name,
		description: null,
		event_patterns: ["system.deploy.failed"],
		is_security: false,
		severity: "critical",
		match: {},
		throttle_seconds: 300,
		escalate: false,
		recipient: null,
		enabled: true,
		channels: channelIds.map((c) => ({ id: c, minSeverity: null })),
		channelIds,
	};
}

const OWNERS = channel({ id: "c0", type: "email", name: "Owners and admins", audience: "owners_and_admins", has_secret: false });

/** Renders the dialogs at the URL `query`. */
function renderAt(query: string, over: Partial<AlertsHub> = {}) {
	h.params = new URLSearchParams(query);
	const hub: AlertsHub = {
		alerting: true,
		advancedAlerting: false,
		canManage: true,
		canRespond: true,
		encryptionConfigured: true,
		categories: [],
		conditionOptions: { projects: [], environments: [], jobTypes: [], resourceTypes: [], actions: [] },
		policies: [rule("r1", "Deploys", ["c1"]), rule("r2", "Prod", ["c1", "c0"])],
		policiesKnown: true,
		channels: [channel(), OWNERS],
		...over,
	};
	return render(<DestinationDialogs hub={hub} />, { wrapper: queryWrapper() });
}

beforeEach(() => {
	h.push.mockReset();
	h.replace.mockReset();
	for (const fn of Object.values(actions)) fn.mockReset();
	h.handlers["alerts.routing"] = async () => ({ openBySignal: [], failing: [], noisyRuleIds: [] });
	h.handlers["alerts.deliveries"] = async () => ({
		rows: [
			{
				id: "d1",
				event_key: "system.deploy.failed",
				status: "dead",
				title: "Deploy failed",
				attempts: 5,
				last_error: "410",
				created_at: "2026-12-26T09:00:00.000Z",
				sent_at: null,
			},
		],
		nextCursor: null,
		facets: { status: [] },
		universeEmpty: false,
	});
});

describe("destination dialogs", () => {
	it("the picker groups the types and picking one opens its form", async () => {
		renderAt("add=1");
		expect(await screen.findByRole("group", { name: "On-call" })).toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: /PagerDuty/ }));
		expect(h.replace).toHaveBeenCalledWith(expect.stringContaining("type=pagerduty"), { scroll: false });
	});

	it("an add whose test does not get through keeps the form, with the answer in it", async () => {
		actions.addChannel.mockResolvedValue({ ok: true, data: { added: false, error: "The endpoint answered 404." } });
		renderAt("add=1&type=webhook");
		await userEvent.type(await screen.findByLabelText(/URL/), "https://hooks.example.com/a");
		await userEvent.click(screen.getByRole("button", { name: "Add destination" }));
		expect(await screen.findByRole("alert")).toHaveTextContent("The endpoint answered 404.");
		expect(h.push).not.toHaveBeenCalled();
	});

	it("incident.io is on-call, and its form sends the alert source and the secret token apart", async () => {
		actions.addChannel.mockResolvedValue({ ok: true, data: { added: true, id: "c9" } });
		renderAt("add=1");
		const oncall = await screen.findByRole("group", { name: "On-call" });
		expect(within(oncall).getByRole("button", { name: /incident\.io/ })).toBeInTheDocument();
		cleanup();
		renderAt("add=1&type=incident_io");
		await userEvent.type(await screen.findByLabelText("Alert source URL"), "01JABCDEFGHJKMNPQRSTVWXYZ0");
		await userEvent.type(screen.getByLabelText("Secret token"), "tok");
		await userEvent.click(screen.getByRole("button", { name: "Add destination" }));
		expect(actions.addChannel).toHaveBeenCalledWith(
			expect.objectContaining({
				type: "incident_io",
				secret: { url: "https://api.incident.io/v2/alert_events/http/01JABCDEFGHJKMNPQRSTVWXYZ0", token: "tok" },
			}),
		);
	});

	it("the save is off with the reason beside it", async () => {
		renderAt("add=1&type=webhook");
		expect(await screen.findByRole("note")).toHaveTextContent("Fill in the URL.");
		expect(screen.getByRole("button", { name: "Add destination" })).toBeDisabled();
	});

	it("a destination names the rules that use it and what it sent", async () => {
		renderAt("open=c1");
		expect(await screen.findByRole("button", { name: "Deploys" })).toBeInTheDocument();
		expect(await screen.findByText(/given up/)).toBeInTheDocument();
		expect(h.calls.some((c) => c.path === "alerts.deliveries")).toBe(true);
	});

	it("Owners and admins is built in: a test, but no edit and no menu", async () => {
		renderAt("open=c0");
		expect(await screen.findByText(/can't be deleted or edited/)).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Send a test to me" })).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Edit" })).not.toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "More actions" })).not.toBeInTheDocument();
	});

	it("a delete names what stops, what still reaches someone, and what then reaches nobody", async () => {
		renderAt("confirm=dest-delete:c1");
		expect(await screen.findByRole("heading", { name: "Delete Platform hook?" })).toBeInTheDocument();
		expect(screen.getByText("Prod still reaches Owners and admins.")).toBeInTheDocument();
		expect(screen.getByText("Deploys will reach nobody outside Alethia")).toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Pause instead" }));
		expect(h.replace).toHaveBeenCalledWith(expect.stringContaining("confirm=dest-pause"), { scroll: false });
	});

	it("a pause pauses", async () => {
		actions.setChannelEnabled.mockResolvedValue({ ok: true, data: { id: "c1" } });
		renderAt("confirm=dest-pause:c1");
		await userEvent.click(await screen.findByRole("button", { name: "Pause" }));
		expect(actions.setChannelEnabled).toHaveBeenCalledWith({ id: "c1", enabled: false });
	});

	it("a rotation lets the person choose how long both secrets sign, and names when the old one stops", async () => {
		actions.rotateChannelSecret.mockResolvedValue({
			ok: true,
			data: { id: "c1", signingSecret: "whsec_new", overlapUntil: "2027-01-02T12:00:00.000Z" },
		});
		renderAt("open=c1&rotate=1");
		await userEvent.click(await screen.findByRole("button", { name: "7 days" }));
		await userEvent.click(screen.getByRole("button", { name: "Make a new secret" }));
		expect(actions.rotateChannelSecret).toHaveBeenCalledWith({ id: "c1", window: "7d" });
		expect(await screen.findByText(/keeps signing until/)).toBeInTheDocument();
		expect(screen.getByText("whsec_new")).toBeInTheDocument();
	});

	it("a webhook's body format is chosen on the form and sent with it", async () => {
		actions.addChannel.mockResolvedValue({ ok: true, data: { added: true, id: "c9", signingSecret: "whsec_x" } });
		renderAt("add=1&type=webhook");
		await userEvent.type(await screen.findByLabelText(/URL/), "https://hooks.example.com/a");
		await userEvent.click(screen.getByRole("button", { name: "Alertmanager" }));
		expect(screen.getByText(/Prometheus Alertmanager sends/)).toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Add destination" }));
		expect(actions.addChannel).toHaveBeenCalledWith(expect.objectContaining({ type: "webhook", format: "alertmanager" }));
	});

	it("while a rotation overlaps, the destination says until when, and End now asks once before it stops the old secret", async () => {
		actions.endSigningOverlap.mockResolvedValue({ ok: true, data: { id: "c1" } });
		renderAt("open=c1", {
			channels: [channel({ format: "standard", signing_overlap_until: "2027-01-02T12:00:00.000Z" }), OWNERS],
		});
		expect(await screen.findByText(/previous secret also signs until/)).toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "End now" }));
		expect(actions.endSigningOverlap).not.toHaveBeenCalled();
		expect(screen.getByText(/will refuse every delivery/)).toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Stop it" }));
		expect(actions.endSigningOverlap).toHaveBeenCalledWith({ id: "c1" });
	});

	it("someone who may not manage alerting sees when the old secret stops, but no End now", async () => {
		renderAt("open=c1", {
			canManage: false,
			channels: [channel({ signing_overlap_until: "2027-01-02T12:00:00.000Z" }), OWNERS],
		});
		expect(await screen.findByText(/previous secret also signs until/)).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "End now" })).toBeNull();
	});

	it("someone who may not manage alerting gets no writing layer from a pasted link", async () => {
		for (const q of ["add=1", "add=1&type=email", "confirm=dest-pause:c1", "confirm=dest-delete:c1"]) {
			const { unmount } = renderAt(q, { canManage: false });
			expect(screen.queryByRole("dialog")).toBeNull();
			expect(screen.queryByRole("alertdialog")).toBeNull();
			unmount();
		}
	});
});
