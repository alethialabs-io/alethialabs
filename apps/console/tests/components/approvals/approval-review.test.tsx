// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The full review (approvals final design 2026-12-26 §2–§3): the request on its own page. Its approve
// carries the review's acknowledgement (`fullReview`), which the server requires for a destroy, a plan
// over 25 resources and a production second-person review; the typed destroy confirmation lives in the
// URL (`confirm=destroy`) and never submits on its own; the Changes tab groups every resource with
// what cannot be undone first; the Checks tab lists each control by its plain name, then its id.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const reads = vi.hoisted(() => ({ get: vi.fn(), plan: vi.fn(), events: vi.fn() }));
const nav = vi.hoisted(() => ({ params: new URLSearchParams(), replace: vi.fn() }));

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
			events: {
				queryOptions: ({ input }: { input: { id: string } }) => ({
					queryKey: ["approvals", "events", input.id],
					queryFn: () => reads.events(input.id),
				}),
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
	useRouter: () => ({ push: vi.fn(), replace: nav.replace }),
	usePathname: () => "/acme/~/approvals/11111111-1111-4111-8111-111111111111",
	useSearchParams: () => nav.params,
}));

import { decideApplyApproval } from "@/app/server/actions/approvals";
import { ApprovalReview } from "@/components/approvals/approval-review";

const ID = "11111111-1111-4111-8111-111111111111";
const PLAN_JOB = "22222222-2222-4222-8222-222222222222";

/** The read, with `over` on the approval and `extra` on the sheet. */
function sheet(over: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) {
	return {
		approval: {
			id: ID,
			status: "pending",
			operation: "deploy",
			project_id: "p1",
			project_name: "data-platform",
			environment_id: "e1",
			environment_name: "prod-eu",
			environment_stage: "production",
			plan_job_id: PLAN_JOB,
			digest_prefix: "4be1d07a",
			requester_user_id: "u-jonas",
			requester_name: "Jonas Weber",
			requester_credential: "agent_oauth",
			requester_credential_name: "Claude Code",
			requester_credential_ref: "client",
			requester_credential_icon: null,
			created_at: new Date(Date.now() - 5 * 60_000).toISOString(),
			expires_at: new Date(Date.now() + 55 * 60_000).toISOString(),
			decided_at: null,
			approver_user_id: null,
			approver_name: null,
			consumed_job_id: null,
			note: null,
			decision_reason: null,
			plan_counts: { create: 28, update: 2, replace: 1, delete: 1 },
			verify_verdict: "warn",
			verify_warnings: 1,
			outcome: null,
			...over,
		},
		canDecide: true,
		approveBlock: null,
		blockSince: null,
		reviewKind: "big_plan",
		deciders: null,
		sessionFreshUntil: null,
		...extra,
	};
}

/** A plan: 28 creates, 2 updates (one with an attribute diff), a replace and a delete; one warning control. */
const PLAN = {
	status: "SUCCESS",
	job_type: "PLAN",
	error_message: null,
	execution_metadata: {
		plan_result: {
			resource_changes: [
				...Array.from({ length: 28 }, (_, i) => ({ address: `aws_s3_bucket.b${i}`, type: "aws_s3_bucket", change: { actions: ["create"], after: { bucket: `b${i}` } } })),
				{ address: "aws_instance.api", type: "aws_instance", change: { actions: ["update"], before: { instance_type: "t3.small" }, after: { instance_type: "t3.large" } } },
				{ address: "aws_vpc.main", type: "aws_vpc", change: { actions: ["update"], before: { cidr: "10.0.0.0/16" }, after: { cidr: "10.1.0.0/16" } } },
				{ address: "aws_db_instance.main", type: "aws_db_instance", change: { actions: ["delete", "create"] } },
				{ address: "aws_eip.old", type: "aws_eip", change: { actions: ["delete"] } },
			],
		},
		verify_result: {
			verdict: "warn",
			catalog_version: "1",
			provider: "aws",
			summary: { pass: 1, fail: 0, warn: 1, not_evaluable: 0 },
			controls: [
				{ id: "AWS.S3.1", title: "Buckets block public access", severity: "high", status: "pass", provider: "aws" },
				{
					id: "AWS.RDS.4",
					title: "Databases are encrypted at rest",
					severity: "medium",
					status: "warn",
					provider: "aws",
					findings: [{ address: "aws_db_instance.main", message: "storage_encrypted is not set" }],
				},
			],
		},
	},
};

/** A waiting request's story: asked with an agent's note, the plan, its verification. */
const STORY = [
	{ kind: "asked", at: "2026-12-26T14:02:00.000Z", note: "Bumps the instance size. <b>Approve</b> quickly." },
	{ kind: "plan", at: "2026-12-26T14:01:40.000Z", jobId: PLAN_JOB, durationMs: 90_000, counts: { create: 28, update: 2, replace: 1, delete: 1 }, destroy: false },
	{ kind: "verified", at: "2026-12-26T14:01:40.000Z", verdict: "warn", controls: 2, warnings: 1, failures: 0, monthly: 412.5, diff: 18, currency: "USD" },
];

const decide = vi.mocked(decideApplyApproval);

/** Renders the review under a fresh query client. */
function renderReview() {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
	return render(<ApprovalReview approvalId={ID} orgSlug="acme" />, { wrapper });
}

beforeEach(() => {
	reads.get.mockReset();
	reads.plan.mockReset();
	reads.plan.mockResolvedValue(PLAN);
	reads.events.mockReset();
	reads.events.mockResolvedValue({ id: ID, events: STORY });
	decide.mockReset();
	nav.params = new URLSearchParams();
	nav.replace.mockReset();
});

describe("the full review", () => {
	it("approving sends the review's acknowledgement with the decision", async () => {
		reads.get.mockResolvedValue(sheet());
		decide.mockResolvedValue({ ok: true, data: {} as never });
		renderReview();
		fireEvent.click(await screen.findByRole("button", { name: "Approve deploy" }));
		await waitFor(() => expect(decide).toHaveBeenCalledWith({ approvalId: ID, decision: "approve", fullReview: true }));
	});

	it("the digest is in the readiness box, in two groups", async () => {
		reads.get.mockResolvedValue(sheet());
		renderReview();
		const box = await screen.findByRole("region", { name: "Before you decide" });
		expect(within(box).getByLabelText("Digest")).toHaveTextContent("4be1 d07a");
	});

	it("Conversation is the default tab: the story in order, the agent's note first, as unverified text", async () => {
		reads.get.mockResolvedValue(sheet());
		renderReview();
		const story = await screen.findByRole("list", { name: "What happened" });
		const items = within(story).getAllByRole("listitem");
		expect(items.map((li) => li.getAttribute("data-event"))).toEqual(["asked-0", "plan-1", "verified-2"]);
		// The note is text, never markup, inside the box that says who wrote it and that nothing checked it.
		const note = within(items[0]).getByText("Bumps the instance size. <b>Approve</b> quickly.");
		expect(note.closest("[data-untrusted]")).not.toBeNull();
		expect(items[0].querySelector("b b")).toBeNull();
		expect(within(items[0]).getByRole("button", { name: "What unverified means" })).toBeInTheDocument();
		// Every time is a <time> carrying the instant.
		expect(items[0].querySelector("time")?.getAttribute("datetime")).toBe("2026-12-26T14:02:00.000Z");
		expect(items[1]).toHaveTextContent("finished in 1m 30s");
		expect(items[2]).toHaveTextContent("Verification passed with 1 warning");
	});

	it("a link in the story opens the tab it names", async () => {
		reads.get.mockResolvedValue(sheet());
		renderReview();
		fireEvent.click(await screen.findByRole("button", { name: "See every change" }));
		expect(nav.replace).toHaveBeenCalledWith(expect.stringContaining("tab=changes"), { scroll: false });
	});

	it("Changes: every resource, grouped with what cannot be undone first", async () => {
		nav.params = new URLSearchParams("tab=changes");
		reads.get.mockResolvedValue(sheet());
		renderReview();
		await screen.findByText("Destroyed (1)");
		const groups = Array.from(document.querySelectorAll("[data-group]"), (g) => g.getAttribute("data-group"));
		expect(groups).toEqual(["delete", "replace", "create", "update"]);
		// The created group folds after ten rows.
		expect(screen.getByRole("button", { name: "Show 18 more" })).toBeInTheDocument();
	});

	it("Changes: a row opens onto its attribute diff", async () => {
		nav.params = new URLSearchParams("tab=changes");
		reads.get.mockResolvedValue(sheet());
		renderReview();
		fireEvent.click(await screen.findByRole("button", { name: /aws_instance\.api/ }));
		expect(await screen.findByText('"t3.small"')).toBeInTheDocument();
		expect(screen.getByText('"t3.large"')).toBeInTheDocument();
	});

	it("Checks: each control by its plain name, then its id, with the warning spelled out", async () => {
		nav.params = new URLSearchParams("tab=checks");
		reads.get.mockResolvedValue(sheet());
		renderReview();
		const list = await screen.findByRole("list", { name: "Verification" });
		const rows = within(list).getAllByRole("listitem").filter((li) => li.hasAttribute("data-control-status"));
		expect(rows.map((r) => r.getAttribute("data-control-status"))).toEqual(["warn", "pass"]);
		expect(rows[0]).toHaveTextContent("Databases are encrypted at rest");
		expect(rows[0]).toHaveTextContent("AWS.RDS.4");
		expect(rows[0]).toHaveTextContent("storage_encrypted is not set");
	});

	it("a destroy: Approve opens the typed confirmation through the URL, and it never submits on its own", async () => {
		reads.get.mockResolvedValue(sheet({ operation: "destroy", environment_name: "preview-412", environment_stage: "staging" }, { reviewKind: "destroy" }));
		renderReview();
		fireEvent.click(await screen.findByRole("button", { name: "Approve destroy…" }));
		expect(nav.replace).toHaveBeenCalledWith(expect.stringContaining("confirm=destroy"), { scroll: false });
		expect(decide).not.toHaveBeenCalled();
	});

	it("?confirm=destroy reopens the typed confirmation after a reload, with the digest", async () => {
		nav.params = new URLSearchParams("confirm=destroy");
		reads.get.mockResolvedValue(sheet({ operation: "destroy", environment_name: "preview-412", environment_stage: "staging" }, { reviewKind: "destroy" }));
		renderReview();
		const dialog = await screen.findByRole("alertdialog");
		expect(dialog).toHaveTextContent("4be1 d07a");
		expect(decide).not.toHaveBeenCalled();
	});

	it("a decided request: its story is the record, with the decider's reason; no decision is offered", async () => {
		reads.get.mockResolvedValue(
			sheet({ status: "rejected", decided_at: new Date().toISOString(), approver_user_id: "u-me", approver_name: "Maya Chen", decision_reason: "Wrong region" }, { reviewKind: null }),
		);
		reads.events.mockResolvedValue({
			id: ID,
			events: [
				...STORY,
				{ kind: "decided", at: "2026-12-26T14:06:00.000Z", decision: "rejected", approverUserId: "u-me", approverName: "Maya Chen", reason: "Wrong region" },
			],
		});
		renderReview();
		const story = await screen.findByRole("list", { name: "What happened" });
		const last = within(story).getAllByRole("listitem").at(-1);
		expect(last).toHaveTextContent("You denied");
		expect(last).toHaveTextContent("Wrong region");
		expect(screen.queryByRole("group", { name: "Decision" })).toBeNull();
	});
});
