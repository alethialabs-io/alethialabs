// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { ORPCError } from "@orpc/client";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NotificationsPopover } from "@/components/shell/notifications-popover";
import { jobWantsAttention } from "@/hooks/use-job-notifications";
import type { ApprovalNotification } from "@/hooks/use-approval-notifications";
import { useNotificationsStore } from "@/lib/stores/use-notifications-store";
import { makeJob } from "../fixtures/jobs";

const { useRecentJobsQuery, useSupportNotifications, useAlertNotifications, useApprovalNotifications } = vi.hoisted(
	() => ({
		useRecentJobsQuery: vi.fn(),
		useSupportNotifications: vi.fn(),
		useAlertNotifications: vi.fn(),
		useApprovalNotifications: vi.fn(),
	}),
);
vi.mock("@/lib/query/use-jobs-query", () => ({
	useRecentJobsQuery: () => useRecentJobsQuery(),
}));
// The popover composes support notifications too; default it to an empty feed so these
// job-focused tests stay isolated (support wiring is covered in its own hook test).
vi.mock("@/hooks/use-support-notifications", () => ({
	useSupportNotifications: () => useSupportNotifications(),
}));
// The approvals half is its own hook over `approvals.bell`; it defaults to an empty, answered feed.
vi.mock("@/hooks/use-approval-notifications", () => ({
	useApprovalNotifications: () => useApprovalNotifications(),
}));
vi.mock("next/navigation", () => ({ useParams: () => ({ org: "acme" }) }));
// The open alerts (the in-app destination); empty by default, exercised in "open alerts" below.
vi.mock("@/hooks/use-alert-notifications", () => ({
	useAlertNotifications: () => useAlertNotifications(),
}));

const NO_ALERTS = { alerts: [], openCount: 0, feed: { status: "ready", retry: vi.fn() } };
// The bell carries only the viewer's own jobs (#10094); the fixtures' jobs are user-1's.
vi.mock("@/components/providers/viewer-provider", () => ({
	useViewer: () => ({ viewer: { id: "user-1" }, isPending: false }),
}));

const EMPTY_SUPPORT = {
	notifications: [],
	unreadCount: 0,
	markAsRead: vi.fn(),
	markAllRead: vi.fn(),
	feed: { status: "ready", retry: vi.fn() },
};

const EMPTY_APPROVALS = {
	notifications: [],
	waitingMore: false,
	unreadCount: 0,
	markAsRead: vi.fn(),
	markAllRead: vi.fn(),
	feed: { status: "ready", retry: vi.fn() },
};

/** An approval bell entry: a plan approval waiting on the viewer unless `over` says otherwise. */
function approvalEntry(over: Partial<ApprovalNotification> = {}): ApprovalNotification {
	return {
		key: `waiting:${over.id ?? "a1"}`,
		kind: "approval",
		id: "a1",
		reason: "waiting",
		operation: "destroy",
		summary: null,
		project_name: "shop",
		environment_name: "staging",
		decision: null,
		person_name: "Jonas Weber",
		credential_name: null,
		at: new Date(Date.now() + 20 * 60_000).toISOString(),
		read: false,
		...over,
	};
}

beforeEach(() => {
	localStorage.clear();
	useNotificationsStore.setState({ readJobIds: [], supportAcks: [], approvalAcks: [] });
	useRecentJobsQuery.mockReset();
	useSupportNotifications.mockReset();
	useSupportNotifications.mockReturnValue(EMPTY_SUPPORT);
	useAlertNotifications.mockReset();
	useAlertNotifications.mockReturnValue(NO_ALERTS);
	useApprovalNotifications.mockReset();
	useApprovalNotifications.mockReturnValue(EMPTY_APPROVALS);
});

describe("NotificationsPopover — open alerts", () => {
	const ALERT = {
		id: "a1",
		signal: "system.deploy.failed",
		title: "Deploy failed",
		severity: "critical",
		events: 3,
		lastAt: new Date().toISOString(),
		projectName: "shop",
		environmentName: "production",
	};

	it("lists open alerts first, linked to the alert, and names the bell with the open count", async () => {
		useRecentJobsQuery.mockReturnValue({ data: [makeJob({ id: "j1", status: "SUCCESS" })] });
		useAlertNotifications.mockReturnValue({ ...NO_ALERTS, alerts: [ALERT], openCount: 1 });
		render(<NotificationsPopover />);
		const bell = screen.getByRole("button", { name: "Notifications, 1 open alert" });
		await userEvent.click(bell);

		// The successful job is listed but asks nothing of anyone, so only the alert is counted.
		expect(screen.getByText("1 open alert")).toBeInTheDocument();
		const link = screen.getByRole("link", { name: /Deploy failed/ });
		expect(link).toHaveAttribute("href", expect.stringContaining("alerts?alert=a1"));
		expect(link).toHaveTextContent("shop · production · 3 times");
		expect(link).toHaveTextContent("Critical");
	});

	it("points to the Alerts page for the open alerts the bell does not list", async () => {
		useRecentJobsQuery.mockReturnValue({ data: [] });
		useAlertNotifications.mockReturnValue({ ...NO_ALERTS, alerts: [ALERT], openCount: 4 });
		render(<NotificationsPopover />);
		await userEvent.click(screen.getByRole("button", { name: /^Notifications/ }));
		expect(screen.getByRole("link", { name: "3 more open alerts on the Alerts page" })).toBeInTheDocument();
	});

	it("a member who cannot view alerts sees no refusal sentence about them", async () => {
		useRecentJobsQuery.mockReturnValue({ data: [] });
		useAlertNotifications.mockReturnValue({ ...NO_ALERTS, feed: { status: "forbidden", retry: vi.fn() } });
		render(<NotificationsPopover />);
		await userEvent.click(screen.getByRole("button", { name: /^Notifications/ }));
		expect(screen.getByText("You're all caught up")).toBeInTheDocument();
	});
});

describe("NotificationsPopover", () => {
	it("leaves a teammate's job out of the bell (SPEC §5.5)", async () => {
		useRecentJobsQuery.mockReturnValue({
			data: [
				makeJob({ id: "j1", job_type: "DEPLOY", status: "SUCCESS" }),
				makeJob({ id: "j2", job_type: "DESTROY", status: "FAILED", user_id: "user-2" }),
			],
		});
		render(<NotificationsPopover />);
		await userEvent.click(screen.getByRole("button", { name: /^Notifications/ }));
		expect(screen.getByText("Deploy complete")).toBeInTheDocument();
		expect(screen.queryByText("Destroy failed")).not.toBeInTheDocument();
	});

	it("renders a row per notifiable job and filters internal types", async () => {
		useRecentJobsQuery.mockReturnValue({
			data: [
				makeJob({ id: "j1", job_type: "DEPLOY", status: "SUCCESS" }),
				makeJob({ id: "j2", job_type: "DETECT_DRIFT", status: "SUCCESS" }),
			],
		});
		render(<NotificationsPopover />);
		await userEvent.click(screen.getByRole("button", { name: /^Notifications/ }));

		expect(screen.getByText("Deploy complete")).toBeInTheDocument();
		expect(screen.queryByText(/Connection Test/i)).not.toBeInTheDocument();
	});

	it("shows an unread count for unacknowledged terminal jobs", async () => {
		useRecentJobsQuery.mockReturnValue({
			data: [makeJob({ id: "j1", status: "FAILED" })],
		});
		render(<NotificationsPopover />);
		await userEvent.click(screen.getByRole("button", { name: /^Notifications/ }));
		expect(screen.getByText("1 unread")).toBeInTheDocument();
	});

	it("leaves a running job out of the bell: it lists jobs once they finish (SPEC §5.5)", async () => {
		useRecentJobsQuery.mockReturnValue({
			data: [makeJob({ id: "j1", status: "PROCESSING" })],
		});
		render(<NotificationsPopover />);
		await userEvent.click(screen.getByRole("button", { name: /^Notifications/ }));
		expect(screen.queryByRole("link", { name: /Deploy/ })).not.toBeInTheDocument();
		expect(screen.getByText("All caught up")).toBeInTheDocument();
	});

	// The badge rule (SPEC §5.5): a job you started that went fine is the durable record of its toast,
	// so it is LISTED, but it asks nothing of you — no count, no dot. A badge that read 3 for three
	// things that went fine would teach people to ignore it.
	it("lists your successful jobs without counting them or marking them unread", async () => {
		useRecentJobsQuery.mockReturnValue({
			data: [
				makeJob({ id: "j1", status: "SUCCESS" }),
				makeJob({ id: "j2", job_type: "PLAN", status: "SUCCESS" }),
				makeJob({ id: "j3", job_type: "DESTROY", status: "SUCCESS" }),
			],
		});
		render(<NotificationsPopover />);
		const bell = screen.getByRole("button", { name: "Notifications" });
		await userEvent.click(bell);
		expect(screen.getAllByRole("link", { name: /complete/ })).toHaveLength(3);
		expect(screen.getByText("All caught up")).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Mark all read" })).not.toBeInTheDocument();
	});

	it("links org-scoped and marks the job read on click", async () => {
		useRecentJobsQuery.mockReturnValue({
			data: [makeJob({ id: "j1", status: "SUCCESS" })],
		});
		render(<NotificationsPopover />);
		await userEvent.click(screen.getByRole("button", { name: /^Notifications/ }));

		const link = screen.getByRole("link", { name: /Deploy/i });
		expect(link).toHaveAttribute("href", "/acme/~/jobs/j1");

		await userEvent.click(link);
		expect(useNotificationsStore.getState().readJobIds).toContain("j1");
	});

	it("clears the unread count when Mark all read is pressed", async () => {
		useRecentJobsQuery.mockReturnValue({
			data: [makeJob({ id: "j1", status: "FAILED" })],
		});
		render(<NotificationsPopover />);
		await userEvent.click(screen.getByRole("button", { name: /^Notifications/ }));
		await userEvent.click(screen.getByText("Mark all read"));
		expect(screen.getByText("All caught up")).toBeInTheDocument();
	});

	// S-13: the unread dot is drawn, so the count rides in the bell's accessible name.
	it("names the bell with its unread count, and plainly when there is none", () => {
		useRecentJobsQuery.mockReturnValue({
			data: [
				makeJob({ id: "j1", status: "FAILED" }),
				makeJob({ id: "j2", status: "SUCCESS" }),
			],
		});
		const { unmount } = render(<NotificationsPopover />);
		// The failure counts; the success beside it does not.
		expect(screen.getByRole("button", { name: "Notifications, 1 unread" })).toBeInTheDocument();
		unmount();
		useRecentJobsQuery.mockReturnValue({ data: [] });
		render(<NotificationsPopover />);
		expect(screen.getByRole("button", { name: "Notifications" })).toBeInTheDocument();
	});

	it("Mark all read is a plain button, not a submit", async () => {
		useRecentJobsQuery.mockReturnValue({
			data: [makeJob({ id: "j1", status: "CANCELLED" })],
		});
		render(<NotificationsPopover />);
		await userEvent.click(screen.getByRole("button", { name: /^Notifications/ }));
		expect(screen.getByRole("button", { name: "Mark all read" })).toHaveAttribute("type", "button");
	});

	it("renders the empty state when there are no notifiable jobs", async () => {
		useRecentJobsQuery.mockReturnValue({ data: [] });
		render(<NotificationsPopover />);
		await userEvent.click(screen.getByRole("button", { name: /^Notifications/ }));
		expect(screen.getByText("You're all caught up")).toBeInTheDocument();
	});
});

// Pending, empty, error and forbidden are four different renders (#6114). The bell used to read
// `data ?? []`, so a job feed that FAILED or was REFUSED said "You're all caught up!" — a claim about
// the viewer's jobs that nothing had checked.
describe("NotificationsPopover — the four read states", () => {
	/** Opens the bell. */
	async function open(): Promise<void> {
		render(<NotificationsPopover />);
		await userEvent.click(screen.getByRole("button", { name: /^Notifications/ }));
	}

	it("a failed job feed renders an error with a retry, never the empty state", async () => {
		const refetch = vi.fn(async () => undefined);
		useRecentJobsQuery.mockReturnValue({ data: undefined, isError: true, error: new Error("boom"), refetch });
		await open();
		expect(screen.getByRole("alert")).toHaveTextContent("Couldn't load notifications");
		expect(screen.getByRole("alert")).toHaveTextContent("Your job activity didn't load.");
		expect(screen.queryByText(/all caught up/i)).not.toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Try again" }));
		expect(refetch).toHaveBeenCalledTimes(1);
	});

	it("a REFUSED job feed says so, offers no retry, and still shows the support rows' empty answer", async () => {
		useRecentJobsQuery.mockReturnValue({
			data: undefined,
			isError: true,
			error: new ORPCError("FORBIDDEN", { defined: true }),
		});
		await open();
		expect(screen.getByText(/your role can't view jobs/i)).toHaveAttribute("data-state", "forbidden");
		expect(screen.queryByRole("alert")).not.toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Try again" })).not.toBeInTheDocument();
		// Support answered with nothing, so that half IS caught up.
		expect(screen.getByText("You're all caught up")).toBeInTheDocument();
	});

	it("every feed refused: no empty state claims anything", async () => {
		const refused = new ORPCError("FORBIDDEN", { defined: true });
		useRecentJobsQuery.mockReturnValue({ data: undefined, isError: true, error: refused });
		useSupportNotifications.mockReturnValue({ ...EMPTY_SUPPORT, feed: { status: "forbidden", retry: vi.fn() } });
		// A role refused jobs and support is refused alerts too; the alerts half drops out silently.
		useAlertNotifications.mockReturnValue({ ...NO_ALERTS, feed: { status: "forbidden", retry: vi.fn() } });
		useApprovalNotifications.mockReturnValue({ ...EMPTY_APPROVALS, feed: { status: "forbidden", retry: vi.fn() } });
		await open();
		expect(screen.queryByText("You're all caught up")).not.toBeInTheDocument();
		expect(screen.getAllByText(/aren't shown|isn't shown/)).toHaveLength(3);
	});

	it("a failed approvals feed names approvals, and two failed feeds say several did", async () => {
		useRecentJobsQuery.mockReturnValue({ data: [] });
		useApprovalNotifications.mockReturnValue({ ...EMPTY_APPROVALS, feed: { status: "error", retry: vi.fn() } });
		const { unmount } = render(<NotificationsPopover />);
		await userEvent.click(screen.getByRole("button", { name: /^Notifications/ }));
		expect(screen.getByRole("alert")).toHaveTextContent("Your approvals didn't load.");
		unmount();
		useSupportNotifications.mockReturnValue({ ...EMPTY_SUPPORT, feed: { status: "error", retry: vi.fn() } });
		await open();
		expect(screen.getByRole("alert")).toHaveTextContent("Some of your notifications didn't load.");
	});

	it("an unanswered feed renders the pending skeleton, not the empty state", async () => {
		useRecentJobsQuery.mockReturnValue({ data: undefined, isError: false });
		await open();
		expect(screen.getByRole("status", { name: "Loading notifications" })).toBeInTheDocument();
		expect(screen.getByText("Loading…")).toBeInTheDocument();
		expect(screen.queryByText(/all caught up/i)).not.toBeInTheDocument();
	});

	it("a failed refetch that still holds rows shows the rows, not an error", async () => {
		useRecentJobsQuery.mockReturnValue({
			data: [makeJob({ id: "j1", job_type: "DEPLOY", status: "SUCCESS" })],
			isError: true,
			error: new Error("background refetch failed"),
		});
		await open();
		expect(screen.getByText("Deploy complete")).toBeInTheDocument();
		expect(screen.queryByRole("alert")).not.toBeInTheDocument();
	});
});

// Feedback-system SPEC §5.5: the bell carries approvals waiting on you and the decisions others made
// on your requests, each opening the approvals inbox with the request selected.
describe("NotificationsPopover — approvals", () => {
	/** Opens the bell with these approval entries. */
	async function openWith(entries: ApprovalNotification[], over: Partial<typeof EMPTY_APPROVALS> = {}) {
		useRecentJobsQuery.mockReturnValue({ data: [] });
		useApprovalNotifications.mockReturnValue({
			...EMPTY_APPROVALS,
			notifications: entries,
			unreadCount: entries.filter((e) => !e.read).length,
			...over,
		});
		render(<NotificationsPopover />);
		await userEvent.click(screen.getByRole("button", { name: /^Notifications/ }));
	}

	it("lists a request waiting on you under its own heading, linking to the inbox with it selected", async () => {
		const markAsRead = vi.fn();
		await openWith([approvalEntry()], { markAsRead });
		const group = screen.getByRole("region", { name: "Waiting on you" });
		const link = within(group).getByRole("link", { name: /Approval waiting: destroy shop · staging/ });
		expect(link).toHaveAttribute("href", "/acme/~/approvals?selected=a1");
		expect(link).toHaveTextContent(/Requested by Jonas Weber · expires in/);
		await userEvent.click(link);
		expect(markAsRead).toHaveBeenCalledWith("waiting:a1");
	});

	it("an access change waiting on you opens with ?change=, under its own summary", async () => {
		await openWith([
			approvalEntry({ kind: "access", id: "c1", key: "waiting:c1", operation: null, summary: "Turn enforced single sign-on on." }),
		]);
		expect(screen.getByRole("link", { name: /Approval waiting: Turn enforced single sign-on on\./ })).toHaveAttribute(
			"href",
			"/acme/~/approvals?change=c1",
		);
	});

	it("a decision on your request opens on Decided and says who decided", async () => {
		await openWith([
			approvalEntry({
				key: "decided:a2",
				id: "a2",
				reason: "decided",
				operation: "deploy",
				environment_name: "prod",
				decision: "denied",
				person_name: "Mira Petrova",
				at: new Date(Date.now() - 5 * 60_000).toISOString(),
			}),
		]);
		expect(screen.queryByRole("region", { name: "Waiting on you" })).not.toBeInTheDocument();
		const link = screen.getByRole("link", { name: /Denied: deploy shop · prod/ });
		expect(link).toHaveAttribute("href", "/acme/~/approvals?view=decided&selected=a2");
		expect(link).toHaveTextContent(/By Mira Petrova/);
	});

	it("counts unread approvals in the bell's name and offers the inbox when more wait", async () => {
		await openWith([approvalEntry()], { waitingMore: true });
		expect(screen.getByText("1 unread")).toBeInTheDocument();
		expect(screen.getByRole("link", { name: "See everything waiting in Approvals" })).toHaveAttribute(
			"href",
			"/acme/~/approvals",
		);
	});

	it("Mark all read clears the approvals too", async () => {
		const markAllRead = vi.fn();
		await openWith([approvalEntry()], { markAllRead });
		await userEvent.click(screen.getByRole("button", { name: "Mark all read" }));
		expect(markAllRead).toHaveBeenCalledTimes(1);
	});
});

describe("jobWantsAttention — what a job adds to the bell's badge (SPEC §5.5)", () => {
	it.each([
		["SUCCESS", false, false],
		["SUCCESS", true, false],
		["FAILED", false, true],
		["FAILED", true, false],
		["CANCELLED", false, true],
		["CANCELLED", true, false],
	] as const)("%s, read=%s → %s", (status, read, wants) => {
		expect(jobWantsAttention({ status, read })).toBe(wants);
	});
});
