// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// #5522 — a finished paid create-a-team setup says what the SERVER reported about the plan.
//
// `runSteps` ended every paid setup with `toast.success("Subscription active — your organization is
// ready.")`, and the final view showed no plan state at all, whatever the subscription was: still
// settling, waiting on the bank, or closed before it was paid. Each state below is run through the real
// `finishPaidSetup` with the server actions mocked, and rendered through the real `InviteView`. On dev
// every non-active state got the "Subscription active" toast, the outcome carried no state, and the
// view showed none — so each case fails there.

import { QueryClient } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { resolveNewOrgSetup, linkSubscriptionToNewOrg, toast } = vi.hoisted(() => ({
	resolveNewOrgSetup: vi.fn(),
	linkSubscriptionToNewOrg: vi.fn(),
	toast: { success: vi.fn(), info: vi.fn(), warning: vi.fn(), error: vi.fn() },
}));
vi.mock("@/app/server/actions/billing", () => ({
	attachTaxIdToCustomer: vi.fn(),
	findUnfinishedNewOrgSetup: vi.fn(),
	linkSubscriptionToNewOrg: (...a: unknown[]) => linkSubscriptionToNewOrg(...a),
	resolveNewOrgSetup: (...a: unknown[]) => resolveNewOrgSetup(...a),
	saveNewOrgSetupDetails: vi.fn(async () => ({ ok: true })),
	setCustomerBillingAddress: vi.fn(),
}));
vi.mock("@/app/server/actions/legal", () => ({ declarePayer: vi.fn(async () => undefined) }));
vi.mock("@/app/server/actions/org-settings", () => ({ updateOrgPrimaryAddress: vi.fn() }));
vi.mock("@/app/server/actions/workspace", () => ({ setActiveOrganization: vi.fn() }));
vi.mock("@/lib/auth/client", () => ({ authClient: { organization: { create: vi.fn() } } }));
vi.mock("sonner", () => ({ toast }));

import { InviteView } from "@/components/org/org-purchase-ui";
import {
	finishPaidSetup,
	type PendingPaidSetup,
	followSettlingPlanState,
} from "@/components/org/pending-paid-setup";
import {
	actionNeededNextStep,
	NEW_ORG_PLAN_COPY,
	NEW_ORG_PLAN_STATES,
	type NewOrgPlanState,
	SETTLING_PLAN_STATES,
} from "@/lib/billing/new-org-plan-state";
import type { NewOrgSetupState } from "@/lib/billing/new-org-setup";
import { TOPIC_KEYS } from "@/lib/query/topics";
import { createCoalescer } from "@/lib/realtime/client/coalescer";
import type { Topic } from "@/lib/realtime/topics";

/** A paid setup whose org already exists and whose link has not landed yet. */
function record(subscriptionId: string, linked = false): PendingPaidSetup {
	return {
		subscriptionId,
		customerId: "cus_1",
		name: "Acme Cloud",
		slug: "acme-cloud",
		currency: "eur",
		declaration: { capacity: "organization", billingCountry: "DE", authorityAttestation: "CTO" },
		billing: null,
		customerDetailsSaved: true,
		createdOrgId: "org-1",
		createdSlug: "acme-cloud",
		linked,
		slugRefusal: null,
	};
}

/** What the server says about the setup: the org exists; linked or not; the plan state it read. */
function serverSays(
	subscriptionId: string,
	linked: boolean,
	planState: NewOrgPlanState,
	paymentUrl: string | null = null,
): NewOrgSetupState {
	return {
		subscriptionId,
		customerId: "cus_1",
		paid: planState === "active",
		planState,
		paymentUrl,
		ended: null,
		org: { id: "org-1", slug: "acme-cloud" },
		linked,
		declared: false,
		name: "Acme Cloud",
		slug: "acme-cloud",
		billing: null,
		currency: "eur",
	};
}

const hooks = { onProgress: vi.fn(), fetchWorkspace: vi.fn(async () => undefined) };

/** Every toast text the run produced, of any kind. */
function toasted(): string[] {
	return [toast.success, toast.info, toast.warning, toast.error].flatMap((fn) =>
		fn.mock.calls.map((c: unknown[]) => String(c[0])),
	);
}

/** The toast a finished run shows for `state` — the copy, plus the next step for `action_needed`. */
function expectedToast(state: NewOrgPlanState, paymentUrl: string | null = null): string {
	const copy = NEW_ORG_PLAN_COPY[state].toast;
	return state === "action_needed" ? `${copy} ${actionNeededNextStep(paymentUrl)}` : copy;
}

const PAY_URL = "https://invoice.stripe.com/i/acct_1/test_inv";

beforeEach(() => {
	vi.clearAllMocks();
	window.sessionStorage.clear();
});

afterEach(() => {
	vi.useRealTimers();
});

describe("a finished paid setup reports the plan state the LINK read (#5522)", () => {
	for (const state of NEW_ORG_PLAN_STATES) {
		it(`${state}: the outcome carries it, and the toast is that state's copy`, async () => {
			const sub = `sub_${state}`;
			// The resume lookup says something else, so only the link's answer can produce this.
			const other: NewOrgPlanState = state === "not_active" ? "active" : "not_active";
			resolveNewOrgSetup.mockResolvedValue(serverSays(sub, false, other));
			const paymentUrl = state === "action_needed" ? PAY_URL : null;
			linkSubscriptionToNewOrg.mockResolvedValue({ kind: "linked", planState: state, paymentUrl });

			const outcome = await finishPaidSetup("user-1", record(sub), hooks);

			expect(linkSubscriptionToNewOrg).toHaveBeenCalledTimes(1);
			expect(outcome).toMatchObject({ kind: "done", planState: state, paymentUrl });
			expect(toasted()).toEqual([expectedToast(state, paymentUrl)]);
			// A ready organization whose plan is on or settling is the result elsewhere (`notify.done`);
			// every other state asks something of the customer and stays as a problem. Only an active
			// plan says "Subscription active".
			expect(toast.success.mock.calls.length > 0).toBe(state === "active" || SETTLING_PLAN_STATES.has(state));
			expect(toast.error.mock.calls.length > 0).toBe(!(state === "active" || SETTLING_PLAN_STATES.has(state)));
			expect(/Subscription active/.test(toasted().join(" "))).toBe(state === "active");
		});
	}
});

// ADR 0002 C88, the sheet half (#5714): a link refused beside the team's other live plan used to come
// back as a plan report — on dev the link ignored its refused sync and the run ended "Subscription
// active". Now the link returns `{ kind: "refused", clause }`, and the run must end there: failed, NOT
// retryable (a retry is refused again), with the server's clause, and no success toast.
describe("a refused link stops the run with its clause (ADR 0002 C88)", () => {
	it("ends failed and non-retryable with the clause; nothing says the subscription is active", async () => {
		const sub = "sub_refused";
		resolveNewOrgSetup.mockResolvedValue(serverSays(sub, false, "active"));
		const clause =
			"This organization already has an active plan, so this payment was not linked to it. Contact support at support@alethialabs.io, who will refund it or move it to the right organization.";
		linkSubscriptionToNewOrg.mockResolvedValue({ kind: "refused", clause });

		const outcome = await finishPaidSetup("user-1", record(sub), hooks);

		expect(outcome).toMatchObject({ kind: "failed", message: clause, retryable: false });
		expect(toast.success).not.toHaveBeenCalled();
		expect(/Subscription active/.test(toasted().join(" "))).toBe(false);
	});
});

describe("an already-linked setup reports the state from the RESUME lookup (#5522)", () => {
	// Every state but `unconfirmed`, the run's fallback when the server never answered: each of these
	// is produced ONLY by `report = { planState: server.planState, … }` in runSteps, so removing that
	// line turns each case red.
	const fromServer = NEW_ORG_PLAN_STATES.filter((s) => s !== "unconfirmed");
	for (const state of fromServer) {
		it(`${state}: shown exactly as the server said, without linking again`, async () => {
			const sub = `sub_resumed_${state}`;
			const paymentUrl = state === "action_needed" ? PAY_URL : null;
			resolveNewOrgSetup.mockResolvedValue(serverSays(sub, true, state, paymentUrl));

			const outcome = await finishPaidSetup("user-1", record(sub, true), hooks);

			expect(linkSubscriptionToNewOrg).not.toHaveBeenCalled();
			expect(outcome).toMatchObject({ kind: "done", planState: state, paymentUrl });
			expect(toasted()).toEqual([expectedToast(state, paymentUrl)]);
		});
	}
});

// #7004: the settling state follows the `billing` topic instead of a 3-second timer. Each case drives
// the REAL client path a hint takes — the coalescer the change stream feeds, over the real `TOPIC_KEYS`
// — into a real QueryClient, so a `billing` hint that did not reach the wait entry turns them red.
//
// The clock is FAKE (#8348). The bound case ran on real timers — a 30 ms bound and a 60 ms sleep — and
// a loaded CI runner read it as a second read. Every case here moves time only by advancing it, so
// "nothing happened" means nothing happened in that much time, not that the runner was slow.
describe("a settling state follows the change stream, not a timer (#5522, #7004)", () => {
	const ids = { subscriptionId: "sub_follow", customerId: "cus_1" };

	beforeEach(() => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
	});

	/** A real QueryClient and the stream's coalescer over it, flushing each hint on the next tick. */
	function stream() {
		const queryClient = new QueryClient();
		const coalescer = createCoalescer({
			queryClient,
			topicKeys: TOPIC_KEYS,
			isVisible: () => true,
			random: () => 0,
			timers: { setTimeout: (fn: () => void) => setTimeout(fn, 0), clearTimeout: (h) => clearTimeout(h) },
		});
		return { queryClient, hint: (t: Topic) => coalescer.hint({ t }) };
	}

	/** Advances the fake clock by `ms`, running pending promises and the timers due on the way. */
	const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);
	/** Lets pending promises and zero-delay timers (a hint's flush) run, without moving time on. */
	const settle = () => advance(0);

	it("reads once at once, then again only when a billing hint arrives, and flips to active", async () => {
		resolveNewOrgSetup
			.mockResolvedValueOnce(serverSays("sub_follow", true, "processing"))
			.mockResolvedValueOnce(serverSays("sub_follow", true, "active"));
		const onReport = vi.fn();
		const { queryClient, hint } = stream();

		const stop = followSettlingPlanState(ids, "processing", onReport, { queryClient });
		await settle();
		expect(resolveNewOrgSetup).toHaveBeenCalledTimes(1);
		// Ten minutes and nothing moved, so nothing is asked: there is no timer behind the wait.
		await advance(10 * 60_000);
		expect(resolveNewOrgSetup).toHaveBeenCalledTimes(1);
		expect(onReport).not.toHaveBeenCalled();

		hint("billing");
		await settle();
		expect(onReport).toHaveBeenCalledWith({ planState: "active", paymentUrl: null });
		expect(resolveNewOrgSetup).toHaveBeenCalledTimes(2);

		// Settled: a later hint asks nothing.
		hint("billing");
		await settle();
		expect(resolveNewOrgSetup).toHaveBeenCalledTimes(2);
		stop();
	});

	it("a hint on another topic is not a reason to read", async () => {
		resolveNewOrgSetup.mockResolvedValue(serverSays("sub_follow", true, "processing"));
		const { queryClient, hint } = stream();

		const stop = followSettlingPlanState(ids, "processing", vi.fn(), { queryClient });
		await settle();
		expect(resolveNewOrgSetup).toHaveBeenCalledTimes(1);
		hint("jobs");
		hint("usage");
		await settle();
		expect(resolveNewOrgSetup).toHaveBeenCalledTimes(1);
		stop();
	});

	it("a failed read is skipped, and the next hint still reads", async () => {
		resolveNewOrgSetup
			.mockRejectedValueOnce(new Error("Failed to fetch"))
			.mockResolvedValueOnce(serverSays("sub_follow", true, "active"));
		const onReport = vi.fn();
		const { queryClient, hint } = stream();

		const stop = followSettlingPlanState(ids, "unconfirmed", onReport, { queryClient });
		await settle();
		expect(resolveNewOrgSetup).toHaveBeenCalledTimes(1);
		hint("billing");
		await settle();
		expect(onReport).toHaveBeenCalledWith({ planState: "active", paymentUrl: null });
		stop();
	});

	it("follows right up to its bound, stops at it, and a hint after it reads nothing", async () => {
		resolveNewOrgSetup.mockResolvedValue(serverSays("sub_follow", true, "processing"));
		const { queryClient, hint } = stream();

		followSettlingPlanState(ids, "processing", vi.fn(), { queryClient, timeoutMs: 30_000 });
		await settle();
		expect(resolveNewOrgSetup).toHaveBeenCalledTimes(1);

		// Just inside the bound a hint still reads: the bound is where the follow ends, not sooner.
		await advance(29_000);
		hint("billing");
		await settle();
		expect(resolveNewOrgSetup).toHaveBeenCalledTimes(2);

		// Reaching the bound reads nothing by itself (the old wall-clock test re-read here when the
		// timer fired a hair early, #8348), and no hint after it reads either.
		await advance(1_000);
		expect(resolveNewOrgSetup).toHaveBeenCalledTimes(2);
		await advance(60_000);
		hint("billing");
		await settle();
		expect(resolveNewOrgSetup).toHaveBeenCalledTimes(2);
	});

	it("a timer that fires a hair before the bound's wall-clock deadline still ends the follow (#8348)", async () => {
		resolveNewOrgSetup.mockResolvedValue(serverSays("sub_follow", true, "processing"));
		const { queryClient, hint } = stream();

		followSettlingPlanState(ids, "processing", vi.fn(), { queryClient, timeoutMs: 30_000 });
		await settle();
		expect(resolveNewOrgSetup).toHaveBeenCalledTimes(1);
		// The wall clock steps back 5 ms, as a real one can: when the bound's timer fires, Date.now()
		// reads just short of the deadline computed from it. No extra read may come of that.
		vi.setSystemTime(Date.now() - 5);
		await advance(30_000);
		expect(resolveNewOrgSetup).toHaveBeenCalledTimes(1);
		hint("billing");
		await settle();
		expect(resolveNewOrgSetup).toHaveBeenCalledTimes(1);
	});

	it("an answer already in flight when the bound passes is still reported", async () => {
		let answer: (s: NewOrgSetupState) => void = () => {};
		resolveNewOrgSetup.mockImplementationOnce(
			() =>
				new Promise<NewOrgSetupState>((resolve) => {
					answer = resolve;
				}),
		);
		const onReport = vi.fn();
		const { queryClient } = stream();

		followSettlingPlanState(ids, "processing", onReport, { queryClient, timeoutMs: 30_000 });
		await advance(31_000);
		answer(serverSays("sub_follow", true, "active"));
		await settle();
		expect(onReport).toHaveBeenCalledWith({ planState: "active", paymentUrl: null });
		expect(resolveNewOrgSetup).toHaveBeenCalledTimes(1);
	});

	it("stopped by the sheet, it reads nothing more", async () => {
		resolveNewOrgSetup.mockResolvedValue(serverSays("sub_follow", true, "processing"));
		const { queryClient, hint } = stream();

		const stop = followSettlingPlanState(ids, "processing", vi.fn(), { queryClient });
		await settle();
		expect(resolveNewOrgSetup).toHaveBeenCalledTimes(1);
		stop();
		hint("billing");
		await settle();
		expect(resolveNewOrgSetup).toHaveBeenCalledTimes(1);
	});

	it("a state that is not settling is never followed", async () => {
		const { queryClient, hint } = stream();
		followSettlingPlanState(ids, "action_needed", vi.fn(), { queryClient });
		hint("billing");
		await settle();
		expect(resolveNewOrgSetup).not.toHaveBeenCalled();
	});
});

describe("the final view shows the reported plan state (#5522)", () => {
	/** Renders the post-purchase view for a paid setup in `state` (or a trial, for null). */
	function renderView(state: NewOrgPlanState | null, paymentUrl: string | null = null, isTrialOrg = false) {
		render(
			<InviteView
				isTrialOrg={isTrialOrg}
				paidPlan={state ? { planState: state, paymentUrl } : null}
				ownerEmail="owner@example.com"
				inviteEmail=""
				setInviteEmail={vi.fn()}
				inviteRole="viewer"
				setInviteRole={vi.fn()}
				sent={[]}
				onAdd={vi.fn()}
				onFinish={vi.fn()}
				onAddPayment={vi.fn()}
			/>,
		);
	}

	for (const state of NEW_ORG_PLAN_STATES) {
		it(`${state}: a status badge with its label and its sentence, and no new page title`, () => {
			renderView(state);
			const status = screen.getByRole("status");
			expect(status).toHaveTextContent(NEW_ORG_PLAN_COPY[state].label);
			expect(status).toHaveTextContent(NEW_ORG_PLAN_COPY[state].sentence);
			expect(status.querySelector(".vx-status")).not.toBeNull();
			expect(status.querySelector("h1")).toBeNull();
			expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
		});
	}

	it("action needed links to Stripe's payment page when the server returned one", () => {
		renderView("action_needed", PAY_URL);
		const link = screen.getByRole("link", { name: actionNeededNextStep(PAY_URL) });
		expect(link).toHaveAttribute("href", PAY_URL);
		expect(link).toHaveAttribute("rel", expect.stringContaining("noopener"));
	});

	it("action needed with no payment page sends the customer to support, not to Billing", () => {
		renderView("action_needed", null);
		expect(screen.queryByRole("link")).toBeNull();
		expect(screen.getByRole("status")).toHaveTextContent(actionNeededNextStep(null));
		expect(screen.getByRole("status")).not.toHaveTextContent(/Billing/);
	});

	it("a trial shows no paid plan state", () => {
		renderView(null, null, true);
		expect(screen.queryByRole("status")).toBeNull();
	});
});
