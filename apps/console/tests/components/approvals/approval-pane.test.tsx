// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The open request in the inbox (approvals final design 2026-12-26 §2–§5), ported from the decision
// sheet's suite (AGT-L2-U1, #7501): the read states; a waiting deploy with its digest and the agent's
// note rendered as untrusted text; Approve and Deny (with and without a reason); the release dialog
// that a key cannot complete; the 700 ms guard after a request opens; a viewer who cannot decide,
// named by who can; the re-authentication refusal; and a decided request's outcome.
//
// The reads are the oRPC client's (mocked); the decision is the server action's (mocked). Nothing here
// talks to a server.

import { ORPCError } from "@orpc/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createRef, type ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const reads = vi.hoisted(() => ({ get: vi.fn(), plan: vi.fn() }));

vi.mock("@/lib/rpc/client", () => ({
	orpc: {
		approvals: {
			key: () => ["approvals"],
			get: {
				queryOptions: ({ input }: { input: { id: string } }) => ({
					queryKey: ["approvals", "get", input.id],
					queryFn: () => reads.get(input.id),
				}),
			},
			accessChanges: {
				get: {
					queryOptions: ({ input }: { input: { id: string } }) => ({
						queryKey: ["approvals", "accessChanges", "get", input.id],
						queryFn: () => reads.get(input.id),
					}),
				},
			},
		},
		jobs: {
			planResult: {
				queryOptions: ({ input }: { input: { id: string } }) => ({
					queryKey: ["jobs", "planResult", input.id],
					queryFn: () => reads.plan(input.id),
				}),
			},
		},
	},
}));
vi.mock("@/app/server/actions/approvals", () => ({ decideApplyApproval: vi.fn() }));
vi.mock("@/lib/approvals/access-change/actions", () => ({ decideAccessChangeRequest: vi.fn() }));
vi.mock("@/components/providers/viewer-provider", () => ({ useViewer: () => ({ viewer: { id: "u-me" }, isPending: false }) }));
vi.mock("next/navigation", () => ({
	useParams: () => ({ org: "acme" }),
	useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
	usePathname: () => "/acme/~/approvals",
	useSearchParams: () => new URLSearchParams(),
}));

import { decideApplyApproval } from "@/app/server/actions/approvals";
import type { DecisionHandle } from "@/components/approvals/approval-decision";
import { ApprovalPane } from "@/components/approvals/approval-pane";

const ID = "11111111-1111-4111-8111-111111111111";
const PLAN_JOB = "22222222-2222-4222-8222-222222222222";
const RUN_JOB = "33333333-3333-4333-8333-333333333333";

/** The approval as `approvals.get` answers it; `over` replaces fields. */
function approval(over: Record<string, unknown> = {}) {
	return {
		id: ID,
		status: "pending",
		operation: "deploy",
		project_id: "p1",
		project_name: "payments-api",
		environment_id: "e1",
		environment_name: "staging",
		environment_stage: "staging",
		plan_job_id: PLAN_JOB,
		digest_prefix: "9f3c1a7e",
		requester_user_id: "u-dana",
		requester_name: "Dana Petrova",
		requester_credential: "agent_oauth",
		requester_credential_name: "Claude Code",
		requester_credential_ref: "https://claude.ai/code/oauth",
		requester_credential_icon: null,
		created_at: new Date(Date.now() - 8 * 60_000).toISOString(),
		expires_at: new Date(Date.now() + 52 * 60_000).toISOString(),
		decided_at: null,
		approver_user_id: null,
		approver_name: null,
		consumed_job_id: null,
		note: null,
		decision_reason: null,
		plan_counts: { create: 14, update: 1, replace: 0, delete: 0 },
		verify_verdict: "pass",
		verify_warnings: 0,
		outcome: null,
		...over,
	};
}

/** The pane's whole read. */
function sheet(over: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) {
	return {
		approval: approval(over),
		canDecide: true,
		approveBlock: null,
		blockSince: null,
		reviewKind: null,
		deciders: null,
		sessionFreshUntil: null,
		...extra,
	};
}

/** A plan job's output: fifteen changes and a passed verdict. */
const PLAN = {
	status: "SUCCESS",
	job_type: "PLAN",
	error_message: null,
	execution_metadata: {
		plan_result: {
			resource_changes: [
				...Array.from({ length: 14 }, (_, i) => ({ address: `aws_s3_bucket.b${i}`, type: "aws_s3_bucket", change: { actions: ["create"] } })),
				{ address: "aws_vpc.main", type: "aws_vpc", change: { actions: ["update"] } },
			],
		},
		verify_result: { verdict: "pass", catalog_version: "1", provider: "aws", controls: [], summary: {} },
	},
};

const decide = vi.mocked(decideApplyApproval);
const onDecided = vi.fn();

/** Renders the pane for `id`; `opened` is when the request opened (epoch ms; 0 = long ago). */
function renderPane(id: string = ID, opened = 0) {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false, retryDelay: 0 } } });
	const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
	const decisionRef = createRef<DecisionHandle>();
	const openedAt = { current: opened };
	const view = render(
		<ApprovalPane
			selection={{ kind: "approval", id }}
			orgSlug="acme"
			href={`/acme/~/approvals?selected=${id}`}
			decisionRef={decisionRef}
			copyRef={createRef()}
			openedAt={openedAt}
			onDecided={onDecided}
		/>,
		{ wrapper },
	);
	return { ...view, decisionRef };
}

beforeEach(() => {
	reads.get.mockReset();
	reads.plan.mockReset();
	reads.plan.mockResolvedValue(PLAN);
	decide.mockReset();
	onDecided.mockReset();
});

describe("reading the request", () => {
	it("loading: a skeleton under a busy region, before the read answers", () => {
		reads.get.mockReturnValue(new Promise(() => undefined));
		renderPane();
		expect(document.querySelector('[data-state="loading"]')).not.toBeNull();
	});

	it("error: says nothing was decided and offers a retry", async () => {
		reads.get.mockRejectedValue(new Error("network"));
		renderPane();
		expect(await screen.findByText("Couldn't load this request")).toBeInTheDocument();
		expect(screen.getByText(/Nothing was decided/)).toBeInTheDocument();
	});

	it("not available: a refused read reads exactly like a wrong link", async () => {
		reads.get.mockRejectedValue(new ORPCError("NOT_FOUND", { defined: true }));
		renderPane();
		expect(await screen.findByText("This request isn't available")).toBeInTheDocument();
	});

	it("not available: an id that is not an approval id is answered without a request", () => {
		renderPane("not-an-id");
		expect(screen.getByText("This request isn't available")).toBeInTheDocument();
		expect(reads.get).not.toHaveBeenCalled();
	});
});

describe("a waiting request", () => {
	it("deploy: the title, the digest in two groups, and the decision", async () => {
		reads.get.mockResolvedValue(sheet());
		renderPane();
		expect(await screen.findByRole("heading", { name: "Deploy · payments-api / staging" })).toBeInTheDocument();
		expect(screen.getByLabelText("Digest")).toHaveTextContent("9f3c 1a7e");
		expect(screen.getByRole("group", { name: "Decision" })).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Approve deploy" })).toHaveAttribute("aria-keyshortcuts", "a");
	});

	it("the agent's note is untrusted text: markup is shown, never rendered, and it is marked unverified", async () => {
		reads.get.mockResolvedValue(sheet({ note: "<b>Ship it</b> **now** [link](https://evil.example)" }));
		renderPane();
		expect(await screen.findByText("<b>Ship it</b> **now** [link](https://evil.example)")).toBeInTheDocument();
		expect(document.querySelector("b")?.textContent).not.toBe("Ship it");
		expect(screen.queryByRole("link", { name: "link" })).toBeNull();
		expect(screen.getByText("Unverified")).toBeInTheDocument();
	});

	it("production: a band says so above the request", async () => {
		reads.get.mockResolvedValue(sheet({ environment_name: "production", environment_stage: "production" }));
		renderPane();
		await screen.findByRole("heading", { name: /payments-api \/ production/ });
		expect(document.querySelector('[data-band="production"]')).not.toBeNull();
	});

	it("approve: sends the decision for this approval and reports it", async () => {
		reads.get.mockResolvedValue(sheet());
		decide.mockResolvedValue({ ok: true, data: approval({ status: "approved" }) as never });
		renderPane();
		fireEvent.click(await screen.findByRole("button", { name: "Approve deploy" }));
		await waitFor(() => expect(decide).toHaveBeenCalledWith({ approvalId: ID, decision: "approve" }));
		await waitFor(() => expect(onDecided).toHaveBeenCalledWith("approve"));
	});

	it("the A key right after a request opens does not approve: it points at the digest", async () => {
		reads.get.mockResolvedValue(sheet());
		const { decisionRef } = renderPane(ID, Date.now());
		await screen.findByRole("button", { name: "Approve deploy" });
		act(() => decisionRef.current?.approve());
		expect(decide).not.toHaveBeenCalled();
	});

	it("deny with a reason: who sees it, and the trimmed reason sent", async () => {
		reads.get.mockResolvedValue(sheet());
		decide.mockResolvedValue({ ok: true, data: approval({ status: "rejected" }) as never });
		renderPane();
		fireEvent.click(await screen.findByRole("button", { name: "Deny" }));
		expect(screen.getByText("Shown to Dana Petrova and to Claude Code.")).toBeInTheDocument();
		fireEvent.change(screen.getByRole("textbox", { name: /Reason for denying/ }), { target: { value: "  Wrong environment.  " } });
		fireEvent.click(screen.getByRole("button", { name: "Deny request" }));
		await waitFor(() => expect(decide).toHaveBeenCalledWith({ approvalId: ID, decision: "reject", reason: "Wrong environment." }));
	});

	it("release: Approve opens a dialog, and only its own button approves", async () => {
		reads.get.mockResolvedValue(sheet({ operation: "release" }));
		decide.mockResolvedValue({ ok: true, data: approval({ status: "approved" }) as never });
		const { decisionRef } = renderPane();
		await screen.findByRole("button", { name: "Approve release…" });
		act(() => decisionRef.current?.approve());
		expect(await screen.findByRole("alertdialog")).toBeInTheDocument();
		expect(decide).not.toHaveBeenCalled();
		fireEvent.click(screen.getByRole("button", { name: "Approve release" }));
		await waitFor(() => expect(decide).toHaveBeenCalledWith({ approvalId: ID, decision: "approve" }));
	});

	it("a plan over 25 resources: the pane offers Deny and the full review, never Approve, and A does nothing", async () => {
		reads.get.mockResolvedValue(sheet({ plan_counts: { create: 30, update: 0, replace: 0, delete: 0 } }, { reviewKind: "big_plan" }));
		const { decisionRef } = renderPane();
		const open = await screen.findByRole("link", { name: "Open full review" });
		expect(open).toHaveAttribute("href", `/acme/~/approvals/${ID}`);
		expect(screen.queryByRole("button", { name: "Approve deploy" })).toBeNull();
		expect(screen.getByRole("button", { name: "Deny" })).toBeInTheDocument();
		expect(screen.getByText(/changes more than 25 resources/)).toBeInTheDocument();
		act(() => decisionRef.current?.approve());
		expect(decide).not.toHaveBeenCalled();
	});

	it("a destroy is never approved in the pane: no typed field, the full review instead", async () => {
		reads.get.mockResolvedValue(sheet({ operation: "destroy", environment_name: "perf" }, { reviewKind: "destroy" }));
		const { decisionRef } = renderPane();
		await screen.findByRole("link", { name: "Open full review" });
		act(() => decisionRef.current?.approve());
		expect(screen.queryByRole("alertdialog")).toBeNull();
		expect(decide).not.toHaveBeenCalled();
	});

	it("every request links its full review from the header", async () => {
		reads.get.mockResolvedValue(sheet());
		renderPane();
		expect(await screen.findByRole("link", { name: "Full review" })).toHaveAttribute("href", `/acme/~/approvals/${ID}`);
	});

	it("a viewer who cannot decide is told who can, by name, and offered a link for them", async () => {
		reads.get.mockResolvedValue(sheet({}, { canDecide: false, deciders: { names: ["Ivo Marinov", "Dana Petrova"], more: 1, partial: false, viewerAt: null, refused: null } }));
		renderPane();
		expect(await screen.findByText("Deciding needs deploy access: Ivo Marinov, Dana Petrova and 1 other can decide.")).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Copy link for a teammate" })).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Approve deploy" })).toBeNull();
	});

	it("a refusal for an old sign-in offers Sign in again instead of the decision", async () => {
		reads.get.mockResolvedValue(sheet());
		decide.mockResolvedValue({
			ok: false,
			error: { kind: "conflict", message: "Sign in again to decide.", code: "reauthentication_required" },
		} as never);
		renderPane();
		fireEvent.click(await screen.findByRole("button", { name: "Approve deploy" }));
		// Refused at the click: a dialog says nothing was decided, and the footer offers the same way out.
		const dialog = await screen.findByRole("alertdialog");
		expect(dialog).toHaveTextContent("Nothing was decided");
		expect(within(dialog).getByRole("button", { name: "Sign in again" })).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Approve deploy" })).toBeNull();
		expect(screen.queryByRole("button", { name: /^Deny/ })).toBeNull();
	});

	it("a sign-in already too old is known before the click: one Sign in again, no Approve and no Deny", async () => {
		reads.get.mockResolvedValue(sheet({}, { sessionFreshUntil: new Date(Date.now() - 60_000).toISOString() }));
		renderPane();
		expect(await screen.findByRole("button", { name: "Sign in again" })).toBeInTheDocument();
		expect(screen.getByText(/Your sign-in is from/)).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Approve deploy" })).toBeNull();
		expect(screen.queryByRole("button", { name: /^Deny/ })).toBeNull();
		expect(screen.queryByRole("alertdialog")).toBeNull();
	});

	it("a denial reason typed before signing in again is back in the field", async () => {
		window.sessionStorage.setItem(`alethia.approvals.deny-draft.${ID}`, "Wrong region, use eu-west-1");
		reads.get.mockResolvedValue(sheet({}, { sessionFreshUntil: new Date(Date.now() + 3_600_000).toISOString() }));
		renderPane();
		expect(await screen.findByRole("textbox")).toHaveValue("Wrong region, use eu-west-1");
		window.sessionStorage.clear();
	});
});

describe("a decided request", () => {
	it("approved and used: the four steps of what happened, with the run's job", async () => {
		reads.get.mockResolvedValue(
			sheet({
				status: "consumed",
				decided_at: new Date(Date.now() - 4 * 60_000).toISOString(),
				approver_user_id: "u-me",
				approver_name: "Maya Chen",
				consumed_job_id: RUN_JOB,
				outcome: {
					job_id: RUN_JOB,
					job_status: "SUCCESS",
					job_started_at: null,
					job_completed_at: null,
					job_error: null,
					has_receipt: true,
				},
			}),
		);
		renderPane();
		const steps = await screen.findByRole("list", { name: "What happened" });
		expect(steps).toHaveTextContent("Approved by you");
		expect(steps).toHaveTextContent("Succeeded");
		expect(steps).toHaveTextContent("Receipt signed");
		expect(screen.queryByRole("group", { name: "Decision" })).toBeNull();
	});

	it("denied with a reason: the reason is quoted as text", async () => {
		reads.get.mockResolvedValue(
			sheet({ status: "rejected", decided_at: new Date().toISOString(), approver_user_id: "u-ivo", approver_name: "Ivo Marinov", decision_reason: "Wrong <i>env</i>." }),
		);
		renderPane();
		expect(await screen.findByText("Reason from Ivo Marinov")).toBeInTheDocument();
		expect(screen.getByText("Wrong <i>env</i>.")).toBeInTheDocument();
	});
});
