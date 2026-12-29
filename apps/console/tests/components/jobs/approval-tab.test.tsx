// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The Jobs page's Approval tab (design §3.3): who asked through what, the note as unverified data,
// the four steps, the digest, and — while it waits — who can decide and where. Deciding stays in
// Approvals: the tab only ever links there.

import { render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
// The tab reads the viewer, which follows the live session. Left real, better-auth's session atom
// mounts here and unmounts on nanostores' delayed timer, which can fire after the file's jsdom window
// is gone: `target.removeEventListener is not a function`, an unhandled error that fails the shard
// although every test passed (queue run 52583318226). A session that never answers is all this file
// needs. `get` returns ONE object: `useSyncExternalStore` re-renders whenever the snapshot is a new one.
const PENDING_SESSION = vi.hoisted(() => ({ data: null, isPending: true, error: null, settled: false }));
vi.mock("@/lib/auth/client", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/auth/client")>()),
	liveSession: {
		subscribe: () => () => {},
		get: () => PENDING_SESSION,
		onPossibleChange: () => () => {},
	},
}));
import { ApprovalReview } from "@/components/jobs/workspace/approval-tab";
import type { Deciders } from "@/lib/approvals/deciders";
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
		plan_counts: null,
		verify_verdict: null,
		verify_warnings: 0,
		outcome: null,
		note: "Bumps the node pool to 5 for the sale.",
		decision_reason: null,
		...fields,
	};
}

/** Who can decide, as the decision sheet answers it for a reader who cannot. */
const DECIDERS: Deciders = { names: ["Dana Petrova"], more: 2, partial: false, viewerAt: null, refused: null };

/** Draws the review with the defaults of a waiting request the reader can decide. */
function draw(props: Partial<Parameters<typeof ApprovalReview>[0]> = {}) {
	return render(
		<ApprovalReview
			approval={approval()}
			detail={detail()}
			canDecide
			block={null}
			selfRequested={false}
			viewerId={null}
			deciders={null}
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

	it("a reader who can decide is told so and handed to the review in Approvals", () => {
		draw();
		expect(screen.getByText("You can decide this.")).toBeInTheDocument();
		expect(screen.getByRole("link", { name: "Review request" })).toHaveAttribute("href", `/acme/~/approvals?selected=${ID}`);
		// Never the decision controls themselves.
		expect(screen.queryByRole("button", { name: /approve|deny|reject/i })).toBeNull();
	});

	it("tells a reader who cannot decide why, who can, and opens Approvals instead", () => {
		draw({ block: "You asked for it, and this organization requires a different approver.", deciders: DECIDERS });
		const people = screen.getByRole("list", { name: "Who can decide" });
		expect(within(people).getByText("Dana Petrova")).toBeInTheDocument();
		expect(people).toHaveTextContent("and 2 more");
		expect(screen.getByText("You can't decide this.")).toBeInTheDocument();
		expect(screen.getByText(/requires a different approver\. Dana Petrova can\./)).toBeInTheDocument();
		expect(screen.getByRole("link", { name: "Open in Approvals" })).toBeInTheDocument();
	});

	it("gives a count, not names, to a reader who may not see the members", () => {
		draw({ canDecide: false, deciders: { names: [], more: 3, partial: false, viewerAt: null, refused: null } });
		expect(screen.getByText("3 people can decide this.")).toBeInTheDocument();
		expect(screen.queryByRole("list", { name: "Who can decide" })).toBeNull();
	});

	it("says so when nobody holds the access", () => {
		draw({ canDecide: false, deciders: { names: [], more: 0, partial: false, viewerAt: null, refused: null } });
		expect(screen.getByText("Nobody in this organization has that access yet.")).toBeInTheDocument();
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

// The reader, named the console's one way (components/approvals/approval-person.ts): "you" inside a
// sentence, and the name with the members table's YOU mark where a name stands alone. Matched by id.
describe("the Approval tab, when the reader is in it", () => {
	it("the reader asked: the sentence says you, and the second-person rule is one plain sentence", () => {
		draw({
			viewerId: "jonas",
			canDecide: false,
			block: "This organization requires a different person to approve a request than the one it was made for.",
			selfRequested: true,
			deciders: DECIDERS,
		});
		const tab = document.querySelector('[data-slot="job-approval-tab"]');
		expect(tab).toHaveTextContent("You asked through Claude Code to deploy plan 4e2d9b10 to checkout-api / production.");
		expect(screen.getByRole("list", { name: "From request to result" })).toHaveTextContent("By you");
		expect(screen.getByText("You requested this, so someone else decides it")).toBeInTheDocument();
		// Not "can't", and not the organization's rule text: the reader is not refused, someone else decides.
		expect(screen.queryByText("You can't decide this.")).toBeNull();
		expect(screen.queryByText(/requires a different person/)).toBeNull();
		expect(screen.getByText("Dana Petrova can.")).toBeInTheDocument();
		// Nobody is struck through.
		expect(document.querySelector("s, del, .line-through")).toBeNull();
	});

	it("the reader can decide: their name in who can decide carries the YOU mark, read as part of the name", () => {
		draw({ viewerId: "dana", deciders: { names: ["Dana Petrova", "Jonas Weber"], more: 0, partial: false, viewerAt: 0, refused: null } });
		const people = within(screen.getByRole("list", { name: "Who can decide" })).getAllByRole("listitem");
		expect(people[0]).toHaveTextContent("Dana Petrova, you");
		expect(people[0]?.querySelector('[data-slot="you-mark"]')).toHaveAttribute("aria-hidden");
		expect(people[1]?.querySelector('[data-slot="you-mark"]')).toBeNull();
		// The requester is someone else, so the lede keeps their name.
		expect(document.querySelector('[data-slot="job-approval-tab"]')).toHaveTextContent("Jonas Weber asked through");
	});

	it("the reader who can decide is listed first, and the sentence names only the others", () => {
		draw({
			viewerId: "dana",
			deciders: { names: ["Dana Petrova", "Ivo Marinov"], more: 0, partial: false, viewerAt: 0, refused: null },
		});
		const people = within(screen.getByRole("list", { name: "Who can decide" })).getAllByRole("listitem");
		expect(people[0]).toHaveTextContent("Dana Petrova, you");
		expect(screen.getByText("You can decide this.")).toBeInTheDocument();
	});

	it("a reader with no name on record is listed as You", () => {
		draw({ viewerId: "dana", deciders: { names: ["", "Ivo Marinov"], more: 0, partial: false, viewerAt: 0, refused: null } });
		const people = within(screen.getByRole("list", { name: "Who can decide" })).getAllByRole("listitem");
		expect(people[0]).toHaveTextContent(/^You$/);
		expect(people[1]).toHaveTextContent("Ivo Marinov");
	});

	it("the requester the different-approver rule refuses is drawn apart, struck out, as asked for it", () => {
		draw({
			viewerId: "jonas",
			canDecide: false,
			block: "This organization requires a different person to approve a request than the one it was made for.",
			selfRequested: true,
			deciders: { names: ["Dana Petrova", "Ivo Marinov"], more: 0, partial: false, viewerAt: null, refused: { name: "Jonas Weber", you: true } },
		});
		const refused = document.querySelector('[data-decider="refused"]');
		expect(refused).toHaveTextContent("Jonas Weber");
		expect(refused).toHaveTextContent("asked for it");
		expect(refused?.querySelector("s")).toHaveTextContent("Jonas Weber");
		expect(refused?.querySelector('[data-slot="you-mark"]')).not.toBeNull();
		expect(screen.getByText("Dana Petrova, Ivo Marinov can.")).toBeInTheDocument();
	});

	it("the reader decided: the steps say you, the decided-by fact marks the name", () => {
		draw({
			viewerId: "maya",
			approval: approval({ status: "consumed", decided_at: "2026-11-20T10:05:00.000Z", consumed_job_id: "deploy-1" }),
			detail: detail({ status: "consumed", decided_at: "2026-11-20T10:05:00.000Z", approver_user_id: "maya", approver_name: "Maya Chen" }),
			deciders: null,
			run: { id: "77777777-2222-4222-8222-222222222222", status: "SUCCESS" },
		});
		expect(screen.getByText("Approved by you")).toBeInTheDocument();
		const decided = document.querySelector('[data-you="true"]');
		expect(decided).toHaveTextContent("Maya Chen, you");
	});

	it("the reader is neither: names everywhere, no mark", () => {
		draw({
			viewerId: "someone-else",
			approval: approval({ status: "consumed", decided_at: "2026-11-20T10:05:00.000Z", consumed_job_id: "deploy-1" }),
			detail: detail({ status: "consumed", decided_at: "2026-11-20T10:05:00.000Z", approver_user_id: "maya", approver_name: "Maya Chen" }),
			deciders: null,
			run: { id: "77777777-2222-4222-8222-222222222222", status: "SUCCESS" },
		});
		expect(screen.getByText("Approved by Maya Chen")).toBeInTheDocument();
		expect(screen.getByRole("list", { name: "From request to result" })).toHaveTextContent("By Jonas Weber");
		expect(document.querySelector('[data-slot="you-mark"]')).toBeNull();
	});
});
