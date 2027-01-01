// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

import { ORPCError } from "@orpc/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NotificationsPopover } from "@/components/shell/notifications-popover";
import { jobWantsAttention } from "@/hooks/use-job-notifications";
import type { ApprovalNotification } from "@/hooks/use-approval-notifications";
import { resetOpenedThisVisit } from "@/hooks/use-notifications-mark";
import { makeJob } from "../fixtures/jobs";

const { useRecentJobsQuery, useSupportNotifications, useAlertNotifications, useApprovalNotifications, MARK, markAllNotificationsRead } =
	vi.hoisted(() => ({
		useRecentJobsQuery: vi.fn(),
		useSupportNotifications: vi.fn(),
		useAlertNotifications: vi.fn(),
		useApprovalNotifications: vi.fn(),
		/** What `notifications.mark` answers: the person's server read mark (null: first visit). */
		MARK: { answer: { seenAt: null as string | null } as { seenAt: string | null } | "pending" },
		markAllNotificationsRead: vi.fn(),
	}));
// The server read mark (lib/notifications/read-mark.ts), through the read router.
vi.mock("@/lib/rpc/client", async () => {
	const { fakeOrpc } = await import("@/tests/helpers/fake-orpc");
	return {
		orpc: fakeOrpc({
			"notifications.mark": () => (MARK.answer === "pending" ? new Promise(() => {}) : Promise.resolve(MARK.answer)),
		}).orpc,
	};
});
// Mark all read's server action: moves the mark to now.
vi.mock("@/app/server/actions/notifications", () => ({
	markAllNotificationsRead: (input: unknown) => markAllNotificationsRead(input),
}));
vi.mock("@/lib/query/use-jobs-query", () => ({
	useRecentJobsQuery: () => useRecentJobsQuery(),
}));
// The popover composes support notifications too; default it to an empty feed so these
// job-focused tests stay isolated (support wiring is covered in its own hook test).
vi.mock("@/hooks/use-support-notifications", () => ({
	useSupportNotifications: (isUnread: unknown) => useSupportNotifications(isUnread),
}));
// The approvals half is its own hook over `approvals.bell`; it defaults to an empty, answered feed.
// The mock still applies the bell's read state on top of the fixture's `read`, the way the real hook
// does, so opening a row and the server mark are exercised for approvals too.
vi.mock("@/hooks/use-approval-notifications", () => ({
	useApprovalNotifications: (isUnread: (key: string, at: string) => boolean) => {
		const out: { notifications: ApprovalNotification[] } = useApprovalNotifications();
		return {
			...out,
			notifications: out.notifications.map((n) => ({ ...n, read: n.read || !isUnread(n.key, n.news_at) })),
		};
	},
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
	feed: { status: "ready", retry: vi.fn() },
};

const EMPTY_APPROVALS = {
	notifications: [],
	waitingMore: false,
	unreadCount: 0,
	feed: { status: "ready", retry: vi.fn() },
};

/** The bell under a fresh query cache, as the shell mounts it. */
function renderBell(client = new QueryClient({ defaultOptions: { queries: { retry: false } } })) {
	return render(
		<QueryClientProvider client={client}>
			<NotificationsPopover />
		</QueryClientProvider>,
	);
}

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
		news_at: new Date(Date.now() - 5 * 60_000).toISOString(),
		read: false,
		...over,
	};
}

beforeEach(() => {
	resetOpenedThisVisit();
	MARK.answer = { seenAt: null };
	markAllNotificationsRead.mockReset();
	// The server moves the mark, so the read router answers the new one from then on.
	markAllNotificationsRead.mockImplementation(async () => {
		MARK.answer = { seenAt: new Date().toISOString() };
		return { ok: true, data: MARK.answer };
	});
	useRecentJobsQuery.mockReset();
	useSupportNotifications.mockReset();
	useSupportNotifications.mockReturnValue(EMPTY_SUPPORT);
	useAlertNotifications.mockReset();
	useAlertNotifications.mockReturnValue(NO_ALERTS);
	useApprovalNotifications.mockReset();
	useApprovalNotifications.mockReturnValue(EMPTY_APPROVALS);
});

const ALERT = {
	id: "a1",
	signal: "system.deploy.failed",
	title: "Deploy failed",
	severity: "critical" as const,
	events: 3,
	lastAt: new Date().toISOString(),
	projectName: "shop",
	environmentName: "production",
};

/** Opens the bell. */
async function open(): Promise<void> {
	renderBell();
	await userEvent.click(screen.getByRole("button", { name: /^Notifications/ }));
}

/** The tier class of a row's one status mark. */
function markOf(row: HTMLElement): string | undefined {
	const mark = row.querySelector(".vx-status");
	return [...(mark?.classList ?? [])].find((c) => c.startsWith("vx-status--"))?.replace("vx-status--", "");
}

/** The group regions, in the order they are drawn. */
function groupOrder(): string[] {
	return [...document.querySelectorAll("section[data-group]")].map((s) => s.getAttribute("data-group") ?? "");
}

describe("NotificationsPopover — Proposed: three headed groups, one mark per row (Δ1–Δ4, Δ8)", () => {
	it("draws Open alerts, Waiting on you and Recent in that order, with no count line under the title", async () => {
		useRecentJobsQuery.mockReturnValue({ data: [makeJob({ id: "j1", status: "FAILED" })] });
		useAlertNotifications.mockReturnValue({ ...NO_ALERTS, alerts: [ALERT], openCount: 1 });
		useApprovalNotifications.mockReturnValue({ ...EMPTY_APPROVALS, notifications: [approvalEntry()], unreadCount: 1 });
		await open();
		expect(groupOrder()).toEqual(["alerts", "waiting", "recent"]);
		expect(screen.getByRole("region", { name: "Open alerts" })).toBeInTheDocument();
		expect(screen.getByRole("region", { name: "Waiting on you" })).toBeInTheDocument();
		expect(screen.getByRole("region", { name: "Recent" })).toBeInTheDocument();
		expect(screen.queryByText(/open alert ·|\d+ unread$/)).not.toBeInTheDocument();
		expect(screen.queryByText("All caught up")).not.toBeInTheDocument();
	});

	it("an alert row says its severity in words and where, writes project / environment, and drops the count", async () => {
		useRecentJobsQuery.mockReturnValue({ data: [] });
		useAlertNotifications.mockReturnValue({ ...NO_ALERTS, alerts: [ALERT], openCount: 1 });
		renderBell();
		await userEvent.click(screen.getByRole("button", { name: "Notifications, 1 open alert" }));
		const link = screen.getByRole("link", { name: /Deploy failed/ });
		expect(link).toHaveAttribute("href", expect.stringContaining("alerts?alert=a1"));
		expect(link).toHaveTextContent("Critical · shop / production");
		expect(link).not.toHaveTextContent("3 times");
		expect(markOf(link)).toBe("failed");
		// An open alert is not "unread": no dot on its row.
		expect(link).not.toHaveAttribute("data-unread");
	});

	it("a warning alert takes caution's mark", async () => {
		useRecentJobsQuery.mockReturnValue({ data: [] });
		useAlertNotifications.mockReturnValue({ ...NO_ALERTS, alerts: [{ ...ALERT, severity: "warning" }], openCount: 1 });
		await open();
		const link = screen.getByRole("link", { name: /Deploy failed/ });
		expect(link).toHaveTextContent("Warning · shop / production");
		expect(markOf(link)).toBe("caution");
	});

	it("a failed job is marked once, on the left, and carries the unread dot; a success is drawn read", async () => {
		useRecentJobsQuery.mockReturnValue({
			data: [
				makeJob({ id: "j1", job_type: "PLAN", status: "FAILED" }),
				makeJob({ id: "j2", status: "SUCCESS" }),
				makeJob({ id: "j3", status: "CANCELLED" }),
			],
		});
		await open();
		const failed = screen.getByRole("link", { name: /Plan failed/ });
		expect(markOf(failed)).toBe("failed");
		expect(failed).toHaveAttribute("data-unread", "true");
		expect(failed).toHaveTextContent("web / production");
		const ok = screen.getByRole("link", { name: /Deploy complete/ });
		expect(markOf(ok)).toBe("active");
		expect(ok).not.toHaveAttribute("data-unread");
		expect(markOf(screen.getByRole("link", { name: /Deploy cancelled/ }))).toBe("disabled");
	});

	it("a case awaiting your reply takes caution's mark and says so", async () => {
		useRecentJobsQuery.mockReturnValue({ data: [] });
		useSupportNotifications.mockReturnValue({
			...EMPTY_SUPPORT,
			unreadCount: 1,
			notifications: [
				{
					caseId: "c42",
					caseNumber: 42,
					subject: "Plan stuck in Queued",
					status: "pending_customer",
					lastAuthorType: "staff",
					lastMessageAt: new Date().toISOString(),
					read: false,
				},
			],
		});
		await open();
		const link = screen.getByRole("link", { name: /Plan stuck in Queued/ });
		expect(link).toHaveAttribute("href", "/acme/~/support/cases/c42");
		expect(link).toHaveTextContent("CASE-000042");
		expect(link).toHaveTextContent("Awaiting your reply");
		expect(markOf(link)).toBe("caution");
		expect(link).toHaveAttribute("data-unread", "true");
	});
});

describe("NotificationsPopover — the footer (Δ6)", () => {
	it("links Your jobs to Jobs filtered to jobs you started, and Your cases to My cases", async () => {
		useRecentJobsQuery.mockReturnValue({ data: [makeJob({ id: "j1", status: "SUCCESS" })] });
		await open();
		const nav = screen.getByRole("navigation", { name: "Your jobs and cases" });
		expect(within(nav).getByRole("link", { name: "Your jobs" })).toHaveAttribute("href", "/acme/~/jobs?authors=user-1");
		expect(within(nav).getByRole("link", { name: "Your cases" })).toHaveAttribute("href", "/acme/~/support/my-cases");
	});

	it("offers no link to a page whose read was refused", async () => {
		useRecentJobsQuery.mockReturnValue({ data: undefined, isError: true, error: new ORPCError("FORBIDDEN", { defined: true }) });
		await open();
		const nav = screen.getByRole("navigation", { name: "Your jobs and cases" });
		expect(within(nav).queryByRole("link", { name: "Your jobs" })).not.toBeInTheDocument();
		expect(within(nav).getByRole("link", { name: "Your cases" })).toBeInTheDocument();
	});
});

describe("NotificationsPopover — more than the bell lists", () => {
	it("points to the Alerts page for the open alerts the bell does not list, and to Approvals for the rest waiting", async () => {
		useRecentJobsQuery.mockReturnValue({ data: [] });
		useAlertNotifications.mockReturnValue({ ...NO_ALERTS, alerts: [ALERT], openCount: 4 });
		useApprovalNotifications.mockReturnValue({ ...EMPTY_APPROVALS, notifications: [approvalEntry()], unreadCount: 1, waitingMore: true });
		await open();
		expect(within(screen.getByRole("region", { name: "Open alerts" })).getByRole("link", { name: "3 more open alerts on the Alerts page" })).toHaveAttribute("href", "/acme/~/alerts");
		expect(within(screen.getByRole("region", { name: "Waiting on you" })).getByRole("link", { name: "See everything waiting in Approvals" })).toHaveAttribute("href", "/acme/~/approvals");
	});
});

describe("NotificationsPopover — after Mark all read", () => {
	it("clears the unread rows and the button, while an open alert keeps the bell's dot on", async () => {
		useRecentJobsQuery.mockReturnValue({ data: [makeJob({ id: "j1", status: "FAILED" })] });
		useAlertNotifications.mockReturnValue({ ...NO_ALERTS, alerts: [ALERT], openCount: 1 });
		await open();
		const job = () => document.querySelector('[data-row="job"]');
		await waitFor(() => expect(job()).toHaveAttribute("data-unread", "true"));
		await userEvent.click(screen.getByRole("button", { name: "Mark all read" }));
		await waitFor(() => expect(job()).not.toHaveAttribute("data-unread"));
		expect(screen.queryByRole("button", { name: "Mark all read" })).not.toBeInTheDocument();
		expect(screen.getByRole("region", { name: "Open alerts" })).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Notifications, 1 open alert" })).toBeInTheDocument();
	});

	it("Mark all read is a plain button, not a submit, and moves the server mark once, with no input", async () => {
		useRecentJobsQuery.mockReturnValue({ data: [makeJob({ id: "j1", status: "CANCELLED" })] });
		useApprovalNotifications.mockReturnValue({ ...EMPTY_APPROVALS, notifications: [approvalEntry()], unreadCount: 1 });
		await open();
		const button = screen.getByRole("button", { name: "Mark all read" });
		expect(button).toHaveAttribute("type", "button");
		await userEvent.click(button);
		await waitFor(() => expect(markAllNotificationsRead).toHaveBeenCalledTimes(1));
		expect(markAllNotificationsRead).toHaveBeenCalledWith({});
	});
});

describe("NotificationsPopover — the server read mark", () => {
	it("a job that finished before the mark is read; one after it is unread", async () => {
		const at = (min: number) => new Date(Date.now() + min * 60_000);
		MARK.answer = { seenAt: at(-30).toISOString() };
		useRecentJobsQuery.mockReturnValue({
			data: [
				makeJob({ id: "j1", job_type: "PLAN", status: "FAILED", completed_at: at(-10) }),
				makeJob({ id: "j2", status: "FAILED", completed_at: at(-60) }),
			],
		});
		await open();
		await waitFor(() => expect(screen.getByRole("link", { name: /Plan failed/ })).toHaveAttribute("data-unread", "true"));
		expect(screen.getByRole("link", { name: /Deploy failed/ })).not.toHaveAttribute("data-unread");
		expect(screen.getByRole("button", { name: "Notifications, 1 unread" })).toBeInTheDocument();
	});

	it("first visit (no mark yet): everything that asks for attention is unread", async () => {
		MARK.answer = { seenAt: null };
		useRecentJobsQuery.mockReturnValue({ data: [makeJob({ id: "j1", status: "FAILED", completed_at: new Date(Date.now() - 400 * 86_400_000) })] });
		renderBell();
		expect(await screen.findByRole("button", { name: "Notifications, 1 unread" })).toBeInTheDocument();
	});

	it("while the mark has not answered, nothing flashes unread", () => {
		MARK.answer = "pending";
		useRecentJobsQuery.mockReturnValue({ data: [makeJob({ id: "j1", status: "FAILED" })] });
		renderBell();
		expect(screen.getByRole("button", { name: "Notifications" })).toBeInTheDocument();
	});
});

describe("NotificationsPopover — nothing new (Δ7)", () => {
	it("says it once: the header shows only the title, the body says Nothing new", async () => {
		useRecentJobsQuery.mockReturnValue({ data: [] });
		await open();
		expect(screen.getByText("Nothing new")).toBeInTheDocument();
		expect(screen.getByText("Open alerts, approvals waiting on you, and your own jobs and support cases show up here.")).toBeInTheDocument();
		expect(screen.queryByText(/caught up/i)).not.toBeInTheDocument();
		expect(groupOrder()).toEqual([]);
		// The footer still offers the two pages.
		expect(screen.getByRole("link", { name: "Your jobs" })).toBeInTheDocument();
	});

	it("a running job is not listed: the bell lists jobs once they finish (SPEC §5.5)", async () => {
		useRecentJobsQuery.mockReturnValue({ data: [makeJob({ id: "j1", status: "PROCESSING" })] });
		await open();
		expect(screen.queryByRole("link", { name: /Deploy/ })).not.toBeInTheDocument();
		expect(screen.getByText("Nothing new")).toBeInTheDocument();
	});

	it("a member who cannot view alerts sees no group and no sentence about them", async () => {
		useRecentJobsQuery.mockReturnValue({ data: [] });
		useAlertNotifications.mockReturnValue({ ...NO_ALERTS, feed: { status: "forbidden", retry: vi.fn() } });
		await open();
		expect(screen.queryByRole("region", { name: "Open alerts" })).not.toBeInTheDocument();
		expect(screen.getByText("Nothing new")).toBeInTheDocument();
	});
});

describe("NotificationsPopover — a viewer with only her own case", () => {
	it("shows Recent alone: no alerts group, nothing waiting", async () => {
		useRecentJobsQuery.mockReturnValue({ data: [] });
		useAlertNotifications.mockReturnValue({ ...NO_ALERTS, feed: { status: "forbidden", retry: vi.fn() } });
		useSupportNotifications.mockReturnValue({
			...EMPTY_SUPPORT,
			unreadCount: 1,
			notifications: [
				{
					caseId: "c44",
					caseNumber: 44,
					subject: "Where do I see who approved a deploy?",
					status: "pending_customer",
					lastAuthorType: "staff",
					lastMessageAt: new Date().toISOString(),
					read: false,
				},
			],
		});
		await open();
		expect(groupOrder()).toEqual(["recent"]);
	});
});

describe("NotificationsPopover — your jobs only, finished only", () => {
	it("leaves a teammate's job and internal job types out of the bell (SPEC §5.5)", async () => {
		useRecentJobsQuery.mockReturnValue({
			data: [
				makeJob({ id: "j1", job_type: "DEPLOY", status: "SUCCESS" }),
				makeJob({ id: "j2", job_type: "DESTROY", status: "FAILED", user_id: "user-2" }),
				makeJob({ id: "j3", job_type: "DETECT_DRIFT", status: "SUCCESS" }),
			],
		});
		await open();
		expect(screen.getByText("Deploy complete")).toBeInTheDocument();
		expect(screen.queryByText("Destroy failed")).not.toBeInTheDocument();
		expect(screen.queryByText(/Connection Test|drift/i)).not.toBeInTheDocument();
	});

	it("lists your successful jobs without counting them", async () => {
		useRecentJobsQuery.mockReturnValue({
			data: [makeJob({ id: "j1", status: "SUCCESS" }), makeJob({ id: "j2", job_type: "PLAN", status: "SUCCESS" })],
		});
		renderBell();
		await userEvent.click(screen.getByRole("button", { name: "Notifications" }));
		expect(screen.getAllByRole("link", { name: /complete/ })).toHaveLength(2);
		expect(screen.queryByRole("button", { name: "Mark all read" })).not.toBeInTheDocument();
	});

	it("links org-scoped, and opening the row clears its dot for the rest of the visit", async () => {
		useRecentJobsQuery.mockReturnValue({ data: [makeJob({ id: "j1", status: "FAILED" })] });
		await open();
		const link = screen.getByRole("link", { name: /Deploy failed/i });
		expect(link).toHaveAttribute("href", "/acme/~/jobs/j1");
		await waitFor(() => expect(link).toHaveAttribute("data-unread", "true"));
		await userEvent.click(link);
		expect(link).not.toHaveAttribute("data-unread");
		// Opening one row is not Mark all read: the server mark does not move.
		expect(markAllNotificationsRead).not.toHaveBeenCalled();
	});

	// S-13: the unread dot is drawn, so the count rides in the bell's accessible name.
	it("names the bell with its unread count, and plainly when there is none", async () => {
		useRecentJobsQuery.mockReturnValue({ data: [makeJob({ id: "j1", status: "FAILED" }), makeJob({ id: "j2", status: "SUCCESS" })] });
		const { unmount } = renderBell();
		expect(await screen.findByRole("button", { name: "Notifications, 1 unread" })).toBeInTheDocument();
		unmount();
		useRecentJobsQuery.mockReturnValue({ data: [] });
		renderBell();
		expect(screen.getByRole("button", { name: "Notifications" })).toBeInTheDocument();
	});
});

// Pending, empty, error and forbidden are four different renders (#6114): a failed or refused read is
// never "Nothing new".
describe("NotificationsPopover — a read that is still out (looker round 4)", () => {
	it("while the alerts and approvals reads are held, their groups show a heading and a skeleton, never an all-clear; released, the rows replace them", async () => {
		useRecentJobsQuery.mockReturnValue({ data: [makeJob({ id: "j1", status: "FAILED" })] });
		useAlertNotifications.mockReturnValue({ ...NO_ALERTS, feed: { status: "pending", retry: vi.fn() } });
		useApprovalNotifications.mockReturnValue({ ...EMPTY_APPROVALS, feed: { status: "pending", retry: vi.fn() } });
		const view = renderBell();
		await userEvent.click(screen.getByRole("button", { name: /^Notifications/ }));
		expect(groupOrder()).toEqual(["alerts", "waiting", "recent"]);
		for (const name of ["Open alerts", "Waiting on you"]) {
			const region = screen.getByRole("region", { name });
			expect(within(region).getByRole("status", { name: "Loading notifications" })).toBeInTheDocument();
			expect(within(region).queryByRole("link")).not.toBeInTheDocument();
		}
		// Recent answered: its row is listed, with no skeleton of its own.
		const recent = screen.getByRole("region", { name: "Recent" });
		expect(within(recent).getByRole("link", { name: /Deploy failed/ })).toBeInTheDocument();
		expect(within(recent).queryByRole("status")).not.toBeInTheDocument();
		expect(screen.queryByText("Nothing new")).not.toBeInTheDocument();

		// The two reads answer.
		useAlertNotifications.mockReturnValue({ ...NO_ALERTS, alerts: [ALERT], openCount: 1 });
		useApprovalNotifications.mockReturnValue({ ...EMPTY_APPROVALS, notifications: [approvalEntry()], unreadCount: 1 });
		view.rerender(
			<QueryClientProvider client={new QueryClient()}>
				<NotificationsPopover />
			</QueryClientProvider>,
		);
		await waitFor(() => expect(screen.queryByRole("status", { name: "Loading notifications" })).not.toBeInTheDocument());
		expect(within(screen.getByRole("region", { name: "Open alerts" })).getAllByRole("link").length).toBeGreaterThan(0);
		expect(within(screen.getByRole("region", { name: "Waiting on you" })).getByRole("link", { name: /^Destroy shop \/ staging/ })).toBeInTheDocument();
	});

	it("a held read that then fails shows its refusal in its own section, not a skeleton", async () => {
		useRecentJobsQuery.mockReturnValue({ data: [makeJob({ id: "j1", status: "FAILED" })] });
		useApprovalNotifications.mockReturnValue({ ...EMPTY_APPROVALS, feed: { status: "error", retry: vi.fn() } });
		await open();
		const waiting = screen.getByRole("region", { name: "Waiting on you" });
		expect(within(waiting).getByRole("alert")).toHaveTextContent("Your approvals didn't load.");
		expect(within(waiting).queryByRole("status")).not.toBeInTheDocument();
	});
});

describe("NotificationsPopover — Mark all read seen from a second tab", () => {
	it("after another tab marks everything read, this tab's rows read as read once its mark is read again", async () => {
		useRecentJobsQuery.mockReturnValue({ data: [makeJob({ id: "j1", status: "FAILED", completed_at: new Date(Date.now() - 60_000) })] });
		const tabA = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const tabB = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const a = renderBell(tabA);
		const b = renderBell(tabB);
		const bellOf = (root: HTMLElement) => within(root).getByRole("button", { name: /^Notifications/ });
		await waitFor(() => expect(bellOf(b.container)).toHaveAccessibleName("Notifications, 1 unread"));
		await userEvent.click(bellOf(a.container));
		await userEvent.click(screen.getByRole("button", { name: "Mark all read" }));
		await waitFor(() => expect(markAllNotificationsRead).toHaveBeenCalledTimes(1));
		// Tab B still holds the old mark until it reads it again (focus, or any refetch of the key).
		expect(bellOf(b.container)).toHaveAccessibleName("Notifications, 1 unread");
		await tabB.invalidateQueries();
		await waitFor(() => expect(bellOf(b.container)).toHaveAccessibleName("Notifications"));
	});
});

describe("NotificationsPopover — loading, failed, refused", () => {
	it("an unanswered feed renders the skeleton and no footer, never the empty state", async () => {
		useRecentJobsQuery.mockReturnValue({ data: undefined, isError: false });
		await open();
		expect(screen.getByRole("status", { name: "Loading notifications" })).toBeInTheDocument();
		expect(screen.queryByText("Nothing new")).not.toBeInTheDocument();
		expect(screen.queryByRole("navigation")).not.toBeInTheDocument();
	});

	it("a failed job feed is reported under Recent with a retry, while the alerts and requests that loaded stay listed", async () => {
		const refetch = vi.fn(async () => undefined);
		useRecentJobsQuery.mockReturnValue({ data: undefined, isError: true, error: new Error("boom"), refetch });
		useAlertNotifications.mockReturnValue({ ...NO_ALERTS, alerts: [ALERT], openCount: 1 });
		useApprovalNotifications.mockReturnValue({ ...EMPTY_APPROVALS, notifications: [approvalEntry()], unreadCount: 1 });
		await open();
		expect(groupOrder()).toEqual(["alerts", "waiting", "recent"]);
		const alert = within(screen.getByRole("region", { name: "Recent" })).getByRole("alert");
		expect(alert).toHaveTextContent("Couldn't load notifications");
		expect(alert).toHaveTextContent("Your job activity didn't load.");
		expect(screen.queryByText("Nothing new")).not.toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Try again" }));
		expect(refetch).toHaveBeenCalledTimes(1);
	});

	it("a failed approvals feed is named under Waiting on you; two failed Recent feeds say several did", async () => {
		useRecentJobsQuery.mockReturnValue({ data: [] });
		useApprovalNotifications.mockReturnValue({ ...EMPTY_APPROVALS, feed: { status: "error", retry: vi.fn() } });
		const { unmount } = renderBell();
		await userEvent.click(screen.getByRole("button", { name: /^Notifications/ }));
		expect(within(screen.getByRole("region", { name: "Waiting on you" })).getByRole("alert")).toHaveTextContent("Your approvals didn't load.");
		unmount();
		useApprovalNotifications.mockReturnValue(EMPTY_APPROVALS);
		useRecentJobsQuery.mockReturnValue({ data: undefined, isError: true, error: new Error("boom"), refetch: vi.fn() });
		useSupportNotifications.mockReturnValue({ ...EMPTY_SUPPORT, feed: { status: "error", retry: vi.fn() } });
		await open();
		expect(screen.getByRole("alert")).toHaveTextContent("Some of your notifications didn't load.");
	});

	it("a REFUSED job feed says so under Recent, offers no retry, and the rest still answers Nothing new", async () => {
		useRecentJobsQuery.mockReturnValue({ data: undefined, isError: true, error: new ORPCError("FORBIDDEN", { defined: true }) });
		await open();
		expect(screen.getByText(/your role can't view jobs/i)).toHaveAttribute("data-state", "forbidden");
		expect(screen.queryByRole("alert")).not.toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Try again" })).not.toBeInTheDocument();
		expect(screen.getByText("Nothing new")).toBeInTheDocument();
	});

	it("every feed refused: no empty state claims anything", async () => {
		const refused = new ORPCError("FORBIDDEN", { defined: true });
		useRecentJobsQuery.mockReturnValue({ data: undefined, isError: true, error: refused });
		useSupportNotifications.mockReturnValue({ ...EMPTY_SUPPORT, feed: { status: "forbidden", retry: vi.fn() } });
		useAlertNotifications.mockReturnValue({ ...NO_ALERTS, feed: { status: "forbidden", retry: vi.fn() } });
		useApprovalNotifications.mockReturnValue({ ...EMPTY_APPROVALS, feed: { status: "forbidden", retry: vi.fn() } });
		await open();
		expect(screen.queryByText("Nothing new")).not.toBeInTheDocument();
		expect(screen.getAllByText(/aren't shown|isn't shown/)).toHaveLength(3);
		expect(screen.queryByRole("navigation")).not.toBeInTheDocument();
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
		await open();
	}

	it("names a waiting request by what it asks, with no 'Approval waiting:' prefix (Δ2)", async () => {
		await openWith([approvalEntry()]);
		const group = screen.getByRole("region", { name: "Waiting on you" });
		const link = within(group).getByRole("link", { name: /^Destroy shop \/ staging/ });
		expect(link).not.toHaveTextContent("Approval waiting");
		expect(link).toHaveAttribute("href", "/acme/~/approvals?selected=a1");
		expect(link).toHaveTextContent(/Requested by Jonas Weber · expires in/);
		expect(markOf(link)).toBe("pending");
		await waitFor(() => expect(link).toHaveAttribute("data-unread", "true"));
		await userEvent.click(link);
		expect(link).not.toHaveAttribute("data-unread");
	});

	it("a read waiting request keeps its row without the dot", async () => {
		await openWith([approvalEntry({ read: true })]);
		expect(screen.getByRole("link", { name: /^Destroy shop \/ staging/ })).not.toHaveAttribute("data-unread");
	});

	it("an access change waiting on you opens with ?change=, under its own summary", async () => {
		await openWith([
			approvalEntry({ kind: "access", id: "c1", key: "waiting:c1", operation: null, summary: "Turn enforced single sign-on on." }),
		]);
		expect(screen.getByRole("link", { name: /^Turn enforced single sign-on on\./ })).toHaveAttribute("href", "/acme/~/approvals?change=c1");
	});

	it("a decision on your request sits in Recent, opens on Decided and says who decided", async () => {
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
		const link = within(screen.getByRole("region", { name: "Recent" })).getByRole("link", { name: /Denied: deploy shop \/ prod/ });
		expect(link).toHaveAttribute("href", "/acme/~/approvals?view=decided&selected=a2");
		expect(link).toHaveTextContent(/By Mira Petrova/);
		expect(markOf(link)).toBe("failed");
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
