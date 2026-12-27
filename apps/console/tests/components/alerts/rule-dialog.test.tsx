// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Alerts page · the rule dialogs (P2-3). Each opens from the URL (§4): the picker on ?new=1, the form
// on ?new=1&with=<signal> or ?rule=<id>, the delete confirm on ?confirm=rule-delete:<id>. The save
// button says why it is off; a read-only member sees the rule and no save; a delete names what stops.

import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PolicyDTO } from "@/app/server/actions/alerts";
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
	createPolicy: vi.fn(),
	updatePolicy: vi.fn(),
	togglePolicy: vi.fn(),
	deletePolicy: vi.fn(),
}));
vi.mock("@/lib/rpc/client", async () => {
	const { fakeOrpc } = await import("@/tests/helpers/fake-orpc");
	return { orpc: fakeOrpc(h.handlers, h.calls).orpc };
});
vi.mock("@/app/server/actions/alerts", () => actions);
const toasts = vi.hoisted(() => ({ undoable: vi.fn(), done: vi.fn(), problem: vi.fn() }));
vi.mock("@repo/ui/notify", async (orig) => ({ ...(await orig<typeof import("@repo/ui/notify")>()), notify: toasts }));
vi.mock("next/navigation", () => ({
	useRouter: () => ({ push: h.push, replace: h.replace }),
	usePathname: () => "/acme/~/alerts",
	useSearchParams: () => h.params,
}));

import { RuleDialogs } from "@/components/alerts/rule-dialog";

const RULE: PolicyDTO = {
	id: "r1",
	name: "Production deploys",
	description: null,
	event_patterns: ["system.deploy.failed"],
	is_security: false,
	severity: "critical",
	match: { stages: ["production"] },
	throttle_seconds: 300,
	escalate: false,
	recipient: null,
	enabled: true,
	channels: [{ id: "c1", minSeverity: null }],
	channelIds: ["c1"],
};

/** The hub the dialogs read; `over` replaces any field. */
function hub(over: Partial<AlertsHub> = {}): AlertsHub {
	return {
		alerting: true,
		advancedAlerting: false,
		canManage: true,
		canRespond: true,
		encryptionConfigured: true,
		categories: [],
		conditionOptions: { projects: [], environments: [], jobTypes: [], resourceTypes: [], actions: [] },
		policies: [RULE],
		policiesKnown: true,
		channels: [
			{
				id: "c1",
				type: "email",
				name: "Owners and admins",
				enabled: true,
				is_verified: true,
				recipients: [],
				audience: "owners_and_admins",
				has_secret: false,
				last_verified_at: null,
				retired_reason: null,
			},
		],
		...over,
	};
}

/** Renders the dialogs at the URL `query`. */
function renderAt(query: string, over: Partial<AlertsHub> = {}) {
	h.params = new URLSearchParams(query);
	return render(<RuleDialogs hub={hub(over)} />, { wrapper: queryWrapper() });
}

beforeEach(() => {
	h.push.mockReset();
	h.replace.mockReset();
	for (const fn of Object.values(actions)) fn.mockReset();
	for (const fn of Object.values(toasts)) fn.mockReset();
	h.handlers["alerts.ruleStats"] = async () => [{ ruleId: "r1", fired7d: 3, sent7d: 5, today: 0, daily: [] }];
	h.handlers["alerts.routing"] = async () => ({ openBySignal: [], failing: [], noisyRuleIds: [] });
});

describe("rule dialogs", () => {
	it("the picker lists the catalogue, says which rule already sends a signal, and picking one moves on", async () => {
		renderAt("new=1");
		expect(await screen.findByRole("heading", { name: "New rule" })).toBeInTheDocument();
		const deploy = screen.getByRole("button", { name: /Deploy failed/ });
		expect(deploy).toHaveTextContent("Already sent by Production deploys");
		await userEvent.click(deploy);
		expect(h.replace).toHaveBeenCalledWith(expect.stringContaining("with=system.deploy.failed"), { scroll: false });
	});

	it("a search with no match explains what Alethia alerts on", async () => {
		renderAt("new=1");
		await userEvent.type(await screen.findByRole("textbox", { name: "Search signals" }), "pod oom");
		expect(screen.getByText(/Pod and node alerts come from the cluster/)).toBeInTheDocument();
	});

	it("a new deploy rule starts named, in production, sent to Owners and admins, and creates", async () => {
		actions.createPolicy.mockResolvedValue({ ok: true, data: { id: "r2" } });
		renderAt("new=1&with=system.deploy.failed");
		expect(await screen.findByLabelText("Name")).toHaveValue("Deploy failed in production");
		expect(screen.getByRole("button", { name: "Production" })).toHaveAttribute("aria-pressed", "true");
		expect(screen.getByRole("checkbox", { name: "Owners and admins" })).toBeChecked();
		await userEvent.click(screen.getByRole("button", { name: "Create rule" }));
		expect(actions.createPolicy).toHaveBeenCalledWith(
			expect.objectContaining({
				name: "Deploy failed in production",
				event_patterns: ["system.deploy.failed"],
				match: expect.objectContaining({ stages: ["production"] }),
				channels: [{ id: "c1" }],
			}),
		);
	});

	it("the save is off with the reason beside it", async () => {
		renderAt("new=1&with=system.deploy.failed");
		const name = await screen.findByLabelText("Name");
		await userEvent.clear(name);
		expect(screen.getByRole("note")).toHaveTextContent("Give the rule a name.");
		expect(screen.getByRole("button", { name: "Create rule" })).toBeDisabled();
	});

	it("a notices-only rule must name a destination", async () => {
		renderAt("new=1&with=system.job.succeeded");
		await userEvent.click(await screen.findByRole("checkbox", { name: "Owners and admins" }));
		expect(screen.getByRole("note")).toHaveTextContent("Notices never appear in-app.");
	});

	it("an existing rule shows its week and saves", async () => {
		actions.updatePolicy.mockResolvedValue({ ok: true, data: { id: "r1" } });
		renderAt("rule=r1");
		expect(await screen.findByText(/Fired 3 times in 7 days/)).toBeInTheDocument();
		const name = screen.getByLabelText("Name");
		await userEvent.clear(name);
		await userEvent.type(name, "Prod deploys");
		await userEvent.click(screen.getByRole("button", { name: "Save" }));
		expect(actions.updatePolicy).toHaveBeenCalledWith(expect.objectContaining({ id: "r1", name: "Prod deploys" }));
	});

	it("a read-only member sees the rule with nothing to save", async () => {
		renderAt("rule=r1", { canManage: false });
		expect(await screen.findByLabelText("Name")).toBeDisabled();
		expect(screen.queryByRole("button", { name: "Save" })).not.toBeInTheDocument();
		// The footer's Close, not the header's corner button that shares its name.
		const footer = document.querySelector<HTMLElement>("[data-slot='dialog-footer']");
		expect(footer).not.toBeNull();
		if (footer) expect(within(footer).getByRole("button", { name: "Close" })).toBeInTheDocument();
	});

	it("a link to a deleted rule says so", async () => {
		renderAt("rule=gone");
		expect(await screen.findByText("Rule not found")).toBeInTheDocument();
	});

	it("the built-in rule opens read only", async () => {
		renderAt("rule=builtin:builtin");
		expect(await screen.findByText(/A destination that is down cannot be its own alarm/)).toBeInTheDocument();
	});

	it("deleting names what stops and what then reaches nobody, and offers to turn it off instead", async () => {
		actions.togglePolicy.mockResolvedValue({ ok: true, data: { id: "r1" } });
		renderAt("confirm=rule-delete:r1");
		expect(await screen.findByRole("heading", { name: "Delete Production deploys?" })).toBeInTheDocument();
		expect(screen.getByText("After this, Deploy failed reaches nobody.")).toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Turn it off instead" }));
		expect(actions.togglePolicy).toHaveBeenCalledWith({ id: "r1", enabled: false });
		expect(actions.deletePolicy).not.toHaveBeenCalled();
	});

	it("turning a rule off asks nothing and offers Undo, which turns it back on", async () => {
		actions.togglePolicy.mockResolvedValue({ ok: true, data: { id: "r1" } });
		renderAt("confirm=rule-delete:r1");
		await userEvent.click(await screen.findByRole("button", { name: "Turn it off instead" }));
		await vi.waitFor(() => expect(toasts.undoable).toHaveBeenCalledTimes(1));
		const [say, opts] = toasts.undoable.mock.calls[0];
		expect(say).toBe("Production deploys is off");
		expect(opts.subject).toBe("rule-off:r1");
		await opts.undo();
		expect(actions.togglePolicy).toHaveBeenLastCalledWith({ id: "r1", enabled: true });
	});
});
