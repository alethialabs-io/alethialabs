// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Alerts page · one alert (?alert=) and one delivery (?delivery=). The alert's timeline opens each
// message's delivery; a read-only member is told they can look but not act; a given-up delivery
// offers Retry now to a manager only; a link to an alert that aged out says so. A drift alert lists
// what changed and plans the environment back to its design; its header names what it is about,
// never the internal subject key, and its State says it resolves on its own (fidelity audit ALR-1/2).

import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AlertDetail, DeliveryDetail } from "@/lib/queries/alert-detail";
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
	acknowledgeAlerts: vi.fn(),
	snoozeAlerts: vi.fn(),
	resolveAlerts: vi.fn(),
	reopenAlerts: vi.fn(),
	retryDelivery: vi.fn(),
}));
vi.mock("@/lib/rpc/client", async () => {
	const { fakeOrpc } = await import("@/tests/helpers/fake-orpc");
	return { orpc: fakeOrpc(h.handlers, h.calls).orpc };
});
vi.mock("@/app/server/actions/alerts", () => actions);
const planEnvironmentAction = vi.hoisted(() => vi.fn());
vi.mock("@/app/server/actions/canvas-writes", () => ({ planEnvironmentAction }));
vi.mock("next/navigation", () => ({
	useParams: () => ({ org: "acme" }),
	useRouter: () => ({ push: h.push, replace: h.replace }),
	usePathname: () => "/acme/~/alerts",
	useSearchParams: () => h.params,
}));

import { AlertDetailDialogs } from "@/components/alerts/alert-detail-dialogs";

const DETAIL: AlertDetail = {
	alert: {
		id: "11111111-1111-4111-8111-111111111111",
		signal: "system.deploy.failed",
		title: "Deploy failed",
		severity: "critical",
		status: "open",
		subjectKey: "env:e1",
		summary: "The apply stopped at step 3.",
		events: 3,
		firstAt: "2026-12-26T09:00:00.000Z",
		lastAt: "2026-12-26T09:30:00.000Z",
		projectId: "p1",
		projectName: "billing",
		environmentId: "e1",
		environmentName: "production",
		acknowledgedBy: null,
		acknowledgedAt: null,
		snoozedUntil: null,
		resolvedAt: null,
		resolvedReason: null,
		caughtUp: false,
		subject: { kind: "job", id: "7f3c1e2a-0000-4000-8000-000000000000" },
		told: [],
	},
	rule: { id: "r1", name: "Production deploys" },
	fix: { kind: "job", jobId: "7f3c1e2a-0000-4000-8000-000000000000" },
	messages: [
		{
			deliveryId: "22222222-2222-4222-8222-222222222222",
			eventKey: "system.deploy.failed",
			kind: "opened",
			status: "dead",
			attempts: 5,
			at: "2026-12-26T09:00:01.000Z",
			channelId: "c1",
			channelName: "Platform hook",
			channelType: "webhook",
		},
	],
};

/** An infrastructure drift alert on billing / production, its scan listing two changed resources. */
const DRIFT: AlertDetail = {
	...DETAIL,
	alert: {
		...DETAIL.alert,
		signal: "system.project.drift",
		title: "Drift on billing / production",
		severity: "warning",
		subjectKey: "env:0d6360cb-6c34-56ef-bc32-9e3992e6b0a6",
		summary: "The drift scan found 2 resources that no longer match the design.",
		events: 1,
		subject: { kind: "resources", n: 2 },
	},
	fix: {
		kind: "drift",
		projectId: "p1",
		environmentId: "0d6360cb-6c34-56ef-bc32-9e3992e6b0a6",
		scannedAt: "2026-12-26T09:00:00.000Z",
		details: [
			{ address: "aws_security_group.web", type: "aws_security_group", kind: "modified", attributes: ["ingress"] },
			{ address: "aws_s3_bucket.logs", type: "aws_s3_bucket", kind: "deleted" },
		],
	},
};

/** The same alert on a Hetzner environment: one firewall changed. */
const HETZNER_DRIFT: AlertDetail = {
	...DRIFT,
	fix: {
		kind: "drift",
		projectId: "p1",
		environmentId: "0d6360cb-6c34-56ef-bc32-9e3992e6b0a6",
		scannedAt: "2026-12-26T09:00:00.000Z",
		details: [{ address: "hcloud_firewall.edge", type: "hcloud_firewall", kind: "modified", attributes: ["rules"] }],
	},
};

const DELIVERY: DeliveryDetail = {
	id: "22222222-2222-4222-8222-222222222222",
	eventKey: "system.deploy.failed",
	title: "Deploy failed",
	status: "dead",
	attempts: 5,
	maxAttempts: 5,
	lastError: "410 Gone",
	createdAt: "2026-12-26T09:00:01.000Z",
	sentAt: null,
	nextAttemptAt: null,
	channel: { id: "c1", name: "Platform hook", type: "webhook" },
	alert: { id: DETAIL.alert.id, signal: "system.deploy.failed", projectName: "billing", environmentName: "production" },
	tries: [{ attempt: 1, outcome: "failed", statusCode: 410, latencyMs: 96, error: "410 Gone", at: "2026-12-26T09:00:01.000Z" }],
	request: "webhook system.deploy.failed: Deploy failed",
};

/** Renders the dialogs at the URL `query`. */
function renderAt(query: string, canManage = true, canRespond = canManage) {
	h.params = new URLSearchParams(query);
	return render(<AlertDetailDialogs canManage={canManage} canRespond={canRespond} />, { wrapper: queryWrapper() });
}

beforeEach(() => {
	h.push.mockReset();
	for (const fn of Object.values(actions)) fn.mockReset();
	h.handlers["alerts.alert"] = async () => DETAIL;
	h.handlers["alerts.delivery"] = async () => DELIVERY;
});

describe("alert and delivery dialogs", () => {
	it("an alert reads as what happened, and each message opens its delivery", async () => {
		renderAt(`alert=${DETAIL.alert.id}`);
		expect(await screen.findByText("The apply stopped at step 3.")).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Production deploys" })).toBeInTheDocument();
		expect(screen.getByText(/2 more events grouped here/)).toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: /Platform hook/ }));
		expect(h.push).toHaveBeenCalledWith(expect.stringContaining("delivery=22222222"), { scroll: false });
	});

	it("a drift alert names what it is about, says it resolves itself, lists what changed and plans the fix", async () => {
		h.handlers["alerts.alert"] = async () => DRIFT;
		planEnvironmentAction.mockResolvedValue({ ok: true, data: { jobId: "99999999-9999-4999-8999-999999999999" } });
		renderAt(`alert=${DRIFT.alert.id}`);
		expect(await screen.findByText("billing / production · 2 resources changed")).toBeInTheDocument();
		expect(screen.queryByText(/env:0d6360cb/)).not.toBeInTheDocument();
		expect(screen.getByText(/resolves on its own when a later scan finds it in sync/)).toBeInTheDocument();
		expect(screen.queryByText(/a person resolves it/)).not.toBeInTheDocument();
		expect(screen.getByText("What changed")).toBeInTheDocument();
		expect(screen.getByText("aws_security_group.web")).toBeInTheDocument();
		expect(screen.getByText("ingress changed")).toBeInTheDocument();
		expect(screen.getByText("deleted outside Alethia")).toBeInTheDocument();
		// Since when it has stood, from the alert's first scan; AWS names no author until the runner reads CloudTrail.
		expect(screen.getByText(/^Changed outside Alethia since .+\.$/)).toBeInTheDocument();
		expect(screen.queryByText(/records no author/)).not.toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Plan to reconcile" }));
		expect(planEnvironmentAction).toHaveBeenCalledWith({
			projectId: "p1",
			environmentId: "0d6360cb-6c34-56ef-bc32-9e3992e6b0a6",
		});
		expect(h.push).toHaveBeenCalledWith(expect.stringContaining("99999999-9999-4999-8999-999999999999"));
	});

	it("a drift on Hetzner says Hetzner records no author, rather than guessing", async () => {
		h.handlers["alerts.alert"] = async () => HETZNER_DRIFT;
		renderAt(`alert=${DRIFT.alert.id}`);
		expect(await screen.findByText(/Changed outside Alethia since .+\. Hetzner records no author for these changes\.$/)).toBeInTheDocument();
	});

	it("a job alert opens its job from the fix box", async () => {
		renderAt(`alert=${DETAIL.alert.id}`);
		expect(await screen.findByText("billing / production · Job 7f3c1e2a")).toBeInTheDocument();
		expect(screen.getByRole("link", { name: "Open job 7f3c1e2a" })).toHaveAttribute(
			"href",
			expect.stringContaining("7f3c1e2a-0000-4000-8000-000000000000"),
		);
	});

	it("an alert found already true when its rule was turned on says so, not that an event raised it", async () => {
		h.handlers["alerts.alert"] = async () => ({ ...DETAIL, alert: { ...DETAIL.alert, caughtUp: true, events: 1 } });
		renderAt(`alert=${DETAIL.alert.id}`);
		expect(await screen.findByText(/Already the case/)).toBeInTheDocument();
		expect(screen.getByText("when Production deploys was turned on")).toBeInTheDocument();
		expect(screen.queryByText(/^Raised/)).not.toBeInTheDocument();
	});

	it("a manager acknowledges from the dialog", async () => {
		actions.acknowledgeAlerts.mockResolvedValue({ ok: true, data: { changed: [DETAIL.alert.id] } });
		renderAt(`alert=${DETAIL.alert.id}`);
		await userEvent.click(await screen.findByRole("button", { name: "Acknowledge" }));
		expect(actions.acknowledgeAlerts).toHaveBeenCalledWith({ ids: [DETAIL.alert.id] });
	});

	it("a read-only member can look but not act", async () => {
		renderAt(`alert=${DETAIL.alert.id}`, false);
		expect(await screen.findByText("Your role can see this alert but not act on it.")).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Acknowledge" })).not.toBeInTheDocument();
	});

	it("a link to an alert that aged out says so", async () => {
		h.handlers["alerts.alert"] = async () => null;
		renderAt(`alert=${DETAIL.alert.id}`);
		expect(await screen.findByText("Alert not found")).toBeInTheDocument();
	});

	it("a given-up delivery shows its attempts and offers Retry now to a manager", async () => {
		actions.retryDelivery.mockResolvedValue({ ok: true, data: { id: DELIVERY.id } });
		renderAt(`delivery=${DELIVERY.id}`);
		expect(await screen.findByText("Given up after 5 attempts")).toBeInTheDocument();
		expect(screen.getByText("webhook system.deploy.failed: Deploy failed")).toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Retry now" }));
		expect(actions.retryDelivery).toHaveBeenCalledWith({ id: DELIVERY.id });
	});

	it("a read-only member gets no Retry now", async () => {
		renderAt(`delivery=${DELIVERY.id}`, false);
		await screen.findByText("Given up after 5 attempts");
		expect(screen.queryByRole("button", { name: "Retry now" })).not.toBeInTheDocument();
	});
});
