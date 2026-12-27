// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Alerts page · the recommended rules (?recommended=1, P2-3). All six start picked, a rule the org
// already has reads "Already on" and cannot be picked, the button says how many it will create, and
// the org's own live destinations can be added beside Owners and admins. A member gets no dialog.

import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ChannelDTO, PolicyDTO } from "@/app/server/actions/alerts";
import type { AlertsHub } from "@/components/alerts/alerts-hub";
import { queryWrapper } from "@/tests/helpers/query-wrapper";

const h = vi.hoisted(() => ({
	params: new URLSearchParams(),
	push: vi.fn(),
	replace: vi.fn(),
}));
const actions = vi.hoisted(() => ({ turnOnRecommendedRules: vi.fn() }));
vi.mock("@/app/server/actions/alerts", () => actions);
vi.mock("next/navigation", () => ({
	useRouter: () => ({ push: h.push, replace: h.replace }),
	usePathname: () => "/acme/~/alerts",
	useSearchParams: () => h.params,
}));

import { alreadyOn, extraDestinations, RecommendedDialog } from "@/components/alerts/recommended-dialog";

/** A destination with sensible defaults; `over` replaces any field. */
function channel(over: Partial<ChannelDTO> = {}): ChannelDTO {
	return {
		id: "11111111-1111-4111-8111-111111111111",
		type: "pagerduty",
		name: "On-call",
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

/** A rule named `name`. */
function rule(name: string): PolicyDTO {
	return {
		id: `id-${name}`,
		name,
		description: null,
		event_patterns: ["system.project.drift"],
		is_security: false,
		severity: "warning",
		match: {},
		throttle_seconds: 300,
		escalate: false,
		recipient: null,
		enabled: true,
		channels: [],
		channelIds: [],
	};
}

const OWNERS = channel({ id: "c0", type: "email", name: "Owners and admins", audience: "owners_and_admins" });

/** Renders the dialog at the URL `query`. */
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
		policies: [rule("Drift in production")],
		policiesKnown: true,
		channels: [channel(), OWNERS, channel({ id: "c2", name: "Old room", enabled: false })],
		...over,
	};
	return render(<RecommendedDialog hub={hub} />, { wrapper: queryWrapper() });
}

beforeEach(() => {
	h.push.mockReset();
	actions.turnOnRecommendedRules.mockReset();
});

describe("recommended rules", () => {
	it("knows which rules are already on, and which destinations can be added", () => {
		expect([...alreadyOn([rule(" drift in production ")])]).toEqual(["R3"]);
		expect(extraDestinations([channel(), OWNERS, channel({ id: "c2", enabled: false })]).map((c) => c.id)).toEqual([
			"11111111-1111-4111-8111-111111111111",
		]);
	});

	it("starts with every missing rule picked and says how many it will turn on", async () => {
		renderAt("recommended=1");
		expect(await screen.findByRole("dialog", { name: "Recommended rules" })).toBeInTheDocument();
		expect(screen.getByText("Already on")).toBeInTheDocument();
		// A Base UI checkbox is a span, so "disabled" is its aria-disabled.
		expect(screen.getByRole("checkbox", { name: /Drift in production/ })).toHaveAttribute("aria-disabled", "true");
		expect(screen.getByRole("button", { name: "Turn on 5 rules" })).toBeEnabled();
		// Only live destinations of the org's own, never Owners and admins itself.
		expect(screen.getByRole("checkbox", { name: "On-call" })).toBeInTheDocument();
		expect(screen.queryByRole("checkbox", { name: "Old room" })).toBeNull();
	});

	it("sends the picked rules and the extra destinations", async () => {
		actions.turnOnRecommendedRules.mockResolvedValue({ ok: true, data: { created: [], destinationId: "c0" } });
		renderAt("recommended=1");
		await userEvent.click(await screen.findByRole("checkbox", { name: /Usage limits/ }));
		await userEvent.click(screen.getByRole("checkbox", { name: "On-call" }));
		await userEvent.click(screen.getByRole("button", { name: "Turn on 4 rules" }));
		expect(actions.turnOnRecommendedRules).toHaveBeenCalledWith({
			ids: ["R1", "R2", "R4", "R5"],
			alsoTo: ["11111111-1111-4111-8111-111111111111"],
		});
	});

	it("a member gets no dialog from a pasted link", () => {
		renderAt("recommended=1", { canManage: false });
		expect(screen.queryByRole("dialog")).toBeNull();
	});
});
