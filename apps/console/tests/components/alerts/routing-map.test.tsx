// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Alerts page · How you get told (P2-2). Groups start collapsed and say what they route; a rule node
// names its signals and destinations in words; the coverage toggle lives in the URL and lists the
// signals that reach nobody, each with a `+` that starts a rule for it; the built-in rule is locked.

import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ChannelDTO, PolicyDTO } from "@/app/server/actions/alerts";
import type { RoutingMapActions } from "@/components/alerts/routing-map";
import type { FakeHandler } from "@/tests/helpers/fake-orpc";
import { queryWrapper } from "@/tests/helpers/query-wrapper";

const h = vi.hoisted(() => ({
	handlers: {} as Record<string, FakeHandler>,
	params: new URLSearchParams(),
	replace: vi.fn(),
}));
vi.mock("@/lib/rpc/client", async () => {
	const { fakeOrpc } = await import("@/tests/helpers/fake-orpc");
	return { orpc: fakeOrpc(h.handlers).orpc };
});
vi.mock("next/navigation", () => ({
	useRouter: () => ({ replace: h.replace, push: vi.fn() }),
	usePathname: () => "/acme/~/alerts",
	useSearchParams: () => h.params,
}));

import { RoutingMap } from "@/components/alerts/routing-map";

const pager: ChannelDTO = {
	id: "c-pager",
	type: "pagerduty",
	name: "On-call",
	enabled: true,
	is_verified: true,
	recipients: [],
	has_secret: true,
	last_verified_at: null,
	retired_reason: null,
};

const rule: PolicyDTO = {
	id: "r-1",
	name: "Production deploys failing",
	description: null,
	event_patterns: ["system.deploy.failed"],
	is_security: false,
	severity: "critical",
	match: { stages: ["production"] },
	throttle_seconds: 300,
	escalate: false,
	recipient: null,
	enabled: true,
	channels: [{ id: pager.id, minSeverity: null }],
	channelIds: [pager.id],
};

/** Spies for every entry point. */
function spies(): RoutingMapActions {
	return {
		onOpenRule: vi.fn(),
		onOpenDestination: vi.fn(),
		onNewRule: vi.fn(),
		onAddDestination: vi.fn(),
		onShowOpen: vi.fn(),
		onChooseRecommended: vi.fn(),
		onTurnOnRecommended: vi.fn(),
		turningOnRecommended: false,
	};
}

/** Renders the map over `policies` and `channels`. */
function renderMap(actions = spies(), { canManage = true, enterprise = false, policies = [rule] } = {}) {
	render(
		<RoutingMap
			policies={policies}
			channels={[pager]}
			known
			canManage={canManage}
			enterprise={enterprise}
			actions={actions}
		/>,
		{ wrapper: queryWrapper() },
	);
	return actions;
}

beforeEach(() => {
	h.params = new URLSearchParams();
	h.replace.mockReset();
	h.handlers["alerts.routing"] = async () => ({
		openBySignal: [{ signal: "system.deploy.failed", open: 2 }],
		failing: [],
		noisyRuleIds: [],
	});
	h.handlers["alerts.ruleStats"] = async () => [{ ruleId: "r-1", fired7d: 3, sent7d: 3, today: 0, daily: [] }];
});

describe("RoutingMap", () => {
	it("a rule node states its signals and destinations in words, and opens the rule", async () => {
		const actions = renderMap();
		const node = await screen.findByRole("button", {
			name: "Production deploys failing: Deploy failed, to On-call",
		});
		expect(node).toHaveTextContent("Production · fired 3 times in 7 days");
		await userEvent.click(node);
		expect(actions.onOpenRule).toHaveBeenCalledWith("r-1");
	});

	it("groups start collapsed, say how much they route and how many alerts are open", async () => {
		renderMap();
		const group = await screen.findByRole("button", { name: /Deploys and jobs/ });
		expect(group).toHaveAttribute("aria-expanded", "false");
		expect(group).toHaveTextContent("1 of 6 signals");
		expect(group).toHaveTextContent("2 open");
		await userEvent.click(group);
		expect(screen.getByRole("button", { name: /Deploys and jobs/ })).toHaveAttribute("aria-expanded", "true");
		expect(screen.getByText("Deploy failed")).toBeInTheDocument();
	});

	it("the built-in rule opens its read-only view, under its own id", async () => {
		const actions = renderMap();
		const builtin = await screen.findByRole("button", { name: /^Problems with alerting:/ });
		await userEvent.click(builtin);
		expect(actions.onOpenRule).toHaveBeenCalledWith("builtin:builtin");
	});

	it("the coverage toggle writes ?coverage=1, and its signals each start a rule", async () => {
		renderMap();
		await userEvent.click(await screen.findByRole("switch", { name: "Show signals that reach nobody" }));
		expect(h.replace).toHaveBeenCalledWith("/acme/~/alerts?coverage=1", { scroll: false });
	});

	it("with coverage on, an unrouted signal's + starts a rule for it; Enterprise has none below its plan", async () => {
		h.params = new URLSearchParams("coverage=1");
		const actions = renderMap();
		await userEvent.click(await screen.findByRole("button", { name: "Plan failed reaches nobody. Start a rule for it" }));
		expect(actions.onNewRule).toHaveBeenCalledWith({ signalKey: "system.plan.failed" });
		const audit = screen.getByRole("button", { name: "Audit stream failing reaches nobody" });
		expect(audit).toHaveAttribute("aria-disabled", "true");
	});

	it("a reader who cannot manage gets no entry points", async () => {
		h.params = new URLSearchParams("coverage=1");
		renderMap(spies(), { canManage: false });
		await screen.findByRole("button", { name: "Plan failed reaches nobody" });
		expect(screen.queryByRole("button", { name: "Rule" })).toBeNull();
		expect(screen.queryByRole("button", { name: /^New rule to/ })).toBeNull();
	});

	it("a failing destination says so", async () => {
		h.handlers["alerts.routing"] = async () => ({
			openBySignal: [],
			failing: [{ channelId: "c-pager", since: new Date(Date.now() - 3_600_000).toISOString() }],
			noisyRuleIds: [],
		});
		renderMap();
		expect(await screen.findByText(/Refusing since/)).toBeInTheDocument();
	});

	// A new organization: the map offers the recommended rules instead of a blank rule.
	it("with no rule of its own, the map offers to choose or turn on the recommended rules", async () => {
		const actions = renderMap(spies(), { policies: [] });
		await userEvent.click(await screen.findByRole("button", { name: "Turn on 6 rules" }));
		expect(actions.onTurnOnRecommended).toHaveBeenCalled();
		await userEvent.click(screen.getByRole("button", { name: "Choose rules" }));
		expect(actions.onChooseRecommended).toHaveBeenCalled();
		// A rule of its own stays one click away.
		expect(screen.getByRole("button", { name: "Rule" })).toBeInTheDocument();
	});

	it("once the org has a rule, the recommended rules offer is gone", async () => {
		renderMap();
		expect(await screen.findByRole("button", { name: "Rule" })).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Turn on 6 rules" })).toBeNull();
	});

	it("a member sees no recommended rules offer", async () => {
		renderMap(spies(), { policies: [], canManage: false });
		expect(await screen.findByRole("heading", { name: "How you get told" })).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Turn on 6 rules" })).toBeNull();
	});
});
