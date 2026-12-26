// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The Jobs page's Approval tab (design §3.3): who asked through what, the note as unverified data,
// the four steps, the digest, and — while it waits — who can decide and where. Deciding stays in
// Approvals: the tab only ever links there.

import { render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApprovalReview } from "@/components/jobs/workspace/approval-tab";
import type { ApprovalDeciders } from "@/lib/approvals/deciders";
import type { ApprovalDetail } from "@/lib/queries/approvals";
import type { JobApproval } from "@/lib/rpc/procedures/jobs";

const ID = "33333333-3333-4333-8333-333333333333";
const PLAN = "4e2d9b10-1111-4111-8111-111111111111";
const DIGEST = "a1b2c3d4".padEnd(64, "e");

/** The job's request, pending unless told otherwise. */
function approval(fields: Partial<JobApproval> = {}): JobApproval {
	return {
		id: ID,
		plan_job_id: PLAN,
		plan_sha256: DIGEST,
		operation: "deploy",
		status: "pending",
		requested_at: "2026-11-20T10:00:00.000Z",
		expires_at: "2026-11-20T11:00:00.000Z",
		decided_at: null,
		consumed_job_id: null,
		...fields,
	};
}

/** The decision sheet's request, asked by Jonas through Claude Code. */
function detail(fields: Partial<ApprovalDetail> = {}): ApprovalDetail {
	return {
		id: ID,
		status: "pending",
		operation: "deploy",
		project_id: "p",
		project_name: "checkout-api",
		environment_id: "e",
		environment_name: "production",
		environment_stage: "production",
		plan_job_id: PLAN,
		digest_prefix: DIGEST.slice(0, 8),
		requester_user_id: "jonas",
		requester_name: "Jonas Weber",
		requester_credential: "agent_oauth",
		requester_credential_name: "Claude Code",
		requester_credential_ref: "claude-code",
		requester_credential_icon: null,
		created_at: "2026-11-20T10:00:00.000Z",
		expires_at: "2026-11-20T11:00:00.000Z",
		decided_at: null,
		approver_user_id: null,
		approver_name: null,
		consumed_job_id: null,
		note: "Bumps the node pool to 5 for the sale.",
		decision_reason: null,
		...fields,
	};
}

const DECIDERS: ApprovalDeciders = {
	people: [
		{ user_id: "maya", name: "Maya Chen", you: true, asked: false },
		{ user_id: "dana", name: "Dana Petrova", you: false, asked: false },
		{ user_id: "jonas", name: "Jonas Weber", you: false, asked: true },
	],
	cut: false,
	nobody: null,
};

/** Draws the review with the defaults of a waiting request the reader can decide. */
function draw(props: Partial<Parameters<typeof ApprovalReview>[0]> = {}) {
	return render(
		<ApprovalReview
			approval={approval()}
			detail={detail()}
			canDecide
			block={null}
			deciders={DECIDERS}
			windowMinutes={60}
			org="acme"
			run={null}
			{...props}
		/>,
	);
}

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(new Date("2026-11-20T10:17:00.000Z"));
});
afterEach(() => vi.useRealTimers());

describe("the Approval tab", () => {
	it("says who asked, through what, for which plan and target, and keeps the note as unverified data", () => {
		draw();
		const tab = document.querySelector('[data-slot="job-approval-tab"]');
		expect(tab).toHaveTextContent("Jonas Weber asked through Claude Code to deploy plan 4e2d9b10 to checkout-api / production.");
		expect(screen.getByRole("link", { name: "4e2d9b10" })).toHaveAttribute("href", expect.stringContaining(PLAN));
		expect(screen.getByText("Bumps the node pool to 5 for the sale.")).toBeInTheDocument();
	});

	it("draws the four steps with the decision current while it waits", () => {
		draw();
		const steps = screen.getByRole("list", { name: "From request to result" });
		const items = within(steps).getAllByRole("listitem");
		expect(items.map((i) => i.getAttribute("data-step"))).toEqual(["request", "decision", "run", "after"]);
		expect(items[1]).toHaveAttribute("aria-current", "step");
		expect(items[1]).toHaveTextContent("Waiting for a person");
		expect(items[2]).toHaveTextContent("Not started");
	});

	it("shows the digest large, in full, and explains what it binds", () => {
		draw();
		expect(document.querySelector('[data-slot="digest-glance"]')).toHaveTextContent("a1b2 c3d4");
		expect(screen.getByText(DIGEST)).toBeInTheDocument();
		expect(screen.getByText(/runs only a plan file that hashes to this/)).toBeInTheDocument();
	});

	it("names who can decide, strikes the requester under the different-approver rule, and hands off to Approvals", () => {
		draw();
		const people = screen.getByRole("list", { name: "Who can decide" });
		expect(within(people).getByText("Maya Chen").closest("li")).toHaveTextContent("(you)");
		expect(within(people).getByText("Jonas Weber").closest("li")).toHaveAttribute("data-asked");
		expect(screen.getByText("You can decide this.")).toBeInTheDocument();
		expect(screen.getByRole("link", { name: "Review request" })).toHaveAttribute("href", `/acme/~/approvals?selected=${ID}`);
		// Never the decision controls themselves.
		expect(screen.queryByRole("button", { name: /approve|deny|reject/i })).toBeNull();
	});

	it("tells a reader who cannot decide why, who can, and opens Approvals instead", () => {
		draw({ block: "You asked for it, and this organization requires a different approver." });
		expect(screen.getByText("You can't decide this.")).toBeInTheDocument();
		expect(screen.getByText(/requires a different approver\. Dana Petrova can\./)).toBeInTheDocument();
		expect(screen.getByRole("link", { name: "Open in Approvals" })).toBeInTheDocument();
	});

	it("says why nobody can approve when the policy refuses it whoever decides", () => {
		draw({ canDecide: false, deciders: { people: [], cut: false, nobody: "Agents may not deploy to production." } });
		expect(screen.getByText("Agents may not deploy to production.")).toBeInTheDocument();
		expect(screen.queryByRole("list", { name: "Who can decide" })).toBeNull();
	});

	it("a denied request shows the decider's reason as data, and that the requester was told", () => {
		draw({
			approval: approval({ status: "rejected", decided_at: "2026-11-20T10:10:00.000Z" }),
			detail: detail({
				status: "rejected",
				decided_at: "2026-11-20T10:10:00.000Z",
				approver_user_id: "maya",
				approver_name: "Maya Chen",
				decision_reason: "Not during the freeze.",
			}),
			deciders: null,
		});
		expect(screen.getByText("Denied by Maya Chen")).toBeInTheDocument();
		const reason = document.querySelector('[data-slot="decision-reason"]');
		expect(reason).toHaveTextContent("Maya Chen's reason");
		expect(reason).toHaveTextContent("Not during the freeze.");
		expect(reason).toHaveTextContent("Claude Code was told this reason.");
		expect(screen.getByText("Did not run")).toBeInTheDocument();
	});

	it("a decided request lists its facts and links the full review", () => {
		draw({
			approval: approval({ status: "consumed", decided_at: "2026-11-20T10:05:00.000Z", consumed_job_id: "deploy-1" }),
			detail: detail({ status: "consumed", decided_at: "2026-11-20T10:05:00.000Z", approver_name: "Maya Chen" }),
			deciders: null,
			run: { id: "77777777-2222-4222-8222-222222222222", status: "SUCCESS" },
		});
		expect(screen.getByText("Approved by Maya Chen")).toBeInTheDocument();
		expect(screen.getByText("Applied")).toBeInTheDocument();
		expect(screen.getByText("Asked through")).toBeInTheDocument();
		expect(screen.getByText("60 minutes (organization setting)")).toBeInTheDocument();
		expect(screen.getByRole("link", { name: "Open the full review in Approvals" })).toHaveAttribute(
			"href",
			`/acme/~/approvals?selected=${ID}`,
		);
	});
});
