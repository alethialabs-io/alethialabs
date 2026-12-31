// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// THE BELL HYDRATES WITHOUT A MISMATCH, whatever the hydrating browser's clock, timezone and read
// marks are.
//
// Two renders are proved here. The panel (`BellPanel`) carries every time the bell prints — an
// alert's "6 min ago", a request's "expires in 14 min", a job's "yesterday" — and is rendered on the
// "server" in UTC at the read's instant, then hydrated in Auckland and Los Angeles 50 seconds later,
// across a rung of `formatRelative`'s ladder. The trigger (`NotificationsPopover`, closed) renders
// the bell's dot and accessible name from the same reads plus this browser's read marks, which the
// server cannot see; the browser here holds a mark that clears the only unread row.
//
// Mutation check (done when this was written): printing `formatRelative(at)` in a row in place of
// `useRelativeTime()` fails the panel cases with a text mismatch.

import { act, type ReactNode } from "react";
import { hydrateRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BellPanel } from "@/components/notifications/bell-panel";
import { buildBell, type BellInputs } from "@/components/notifications/bell-model";
import type { NotificationFeed } from "@/hooks/use-job-notifications";
import { useNotificationsStore } from "@/lib/stores/use-notifications-store";
import { makeJob } from "../../fixtures/jobs";

const { useRecentJobsQuery } = vi.hoisted(() => ({ useRecentJobsQuery: vi.fn() }));
vi.mock("next/navigation", () => ({ useParams: () => ({ org: "acme" }) }));
vi.mock("@/lib/query/use-jobs-query", () => ({ useRecentJobsQuery: () => useRecentJobsQuery() }));
vi.mock("@/components/providers/viewer-provider", () => ({
	useViewer: () => ({ viewer: { id: "user-1" }, isPending: false }),
}));
const READY: NotificationFeed = { status: "ready", retry: () => {} };
vi.mock("@/hooks/use-support-notifications", () => ({
	useSupportNotifications: () => ({ notifications: [], unreadCount: 0, markAsRead: () => {}, markAllRead: () => {}, feed: READY }),
}));
vi.mock("@/hooks/use-alert-notifications", () => ({
	useAlertNotifications: () => ({ alerts: [], openCount: 0, feed: READY }),
}));
vi.mock("@/hooks/use-approval-notifications", () => ({
	useApprovalNotifications: () => ({
		notifications: [],
		waitingMore: false,
		unreadCount: 0,
		markAsRead: () => {},
		markAllRead: () => {},
		feed: READY,
	}),
}));

import { NotificationsPopover } from "@/components/shell/notifications-popover";

/** The instant the server read the bell's sources — and rendered it. */
const READ_AT = Date.parse("2026-12-31T11:40:00.000Z");
/** An ISO time `seconds` from the read. */
const at = (seconds: number) => new Date(READ_AT + seconds * 1000).toISOString();

/** The Proposed state's sources, with the times the mockup draws. */
function inputs(): BellInputs {
	return {
		alerts: {
			alerts: [
				{ id: "al1", signal: "connection.failing", title: "Connection failing", severity: "critical", events: 1, lastAt: at(-6 * 60 - 10), projectName: null, environmentName: null },
				{ id: "al2", signal: "drift", title: "Drift detected", severity: "warning", events: 2, lastAt: at(-3 * 3600), projectName: "payments-api", environmentName: "staging" },
			],
			openCount: 2,
			feed: READY,
		},
		approvals: {
			notifications: [
				{ key: "waiting:r1", kind: "approval", id: "r1", reason: "waiting", operation: "deploy", summary: null, project_name: "payments-api", environment_name: "production", decision: null, person_name: "Rafael Costa", credential_name: null, at: at(14 * 60 + 10), read: false },
				{ key: "decided:r2", kind: "approval", id: "r2", reason: "decided", operation: "deploy", summary: null, project_name: "web-storefront", environment_name: "staging", decision: "approved", person_name: "Rafael Costa", credential_name: null, at: at(-3 * 3600), read: true },
			],
			waitingMore: false,
			unreadCount: 1,
			feed: READY,
		},
		jobs: {
			notifications: [
				{ jobId: "j1", jobType: "PLAN", status: "FAILED", projectName: "payments-api", environmentName: "staging", createdAt: at(-25 * 60), read: false },
				{ jobId: "j2", jobType: "DEPLOY", status: "SUCCESS", projectName: "payments-api", environmentName: "production", createdAt: at(-26 * 3600), read: false },
			],
			unreadCount: 1,
			feed: READY,
		},
		support: {
			notifications: [
				{ caseId: "c42", caseNumber: 42, subject: "Plan for payments-api / staging stuck in Queued", status: "pending_customer", lastAuthorType: "staff", lastMessageAt: at(-18 * 60), read: false },
			],
			unreadCount: 1,
			feed: READY,
		},
	};
}

const HANDLERS = { onMarkAllRead: () => {}, onReadJob: () => {}, onReadCase: () => {}, onReadApproval: () => {} };

/** The panel as the open popover renders it. */
function panel(): ReactNode {
	return <BellPanel model={buildBell(inputs())} org="acme" viewerId="user-1" handlers={HANDLERS} />;
}

/** One renderer's environment: its wall clock and its timezone. */
interface Renderer {
	now: number;
	tz: string;
}

/** Puts the process into `r`'s clock and timezone. */
function become(r: Renderer): void {
	vi.setSystemTime(r.now);
	process.env.TZ = r.tz;
}

const SERVER: Renderer = { now: READ_AT, tz: "UTC" };
const BROWSERS: Array<[string, Renderer]> = [
	["Auckland, clock 50s on", { now: READ_AT + 50_000, tz: "Pacific/Auckland" }],
	["Los Angeles, clock 50s on", { now: READ_AT + 50_000, tz: "America/Los_Angeles" }],
];

const ORIGINAL_TZ = process.env.TZ;
let root: Root | null = null;
let container: HTMLDivElement | null = null;

/** Hydrates `html` with `tree` and returns the recoverable (hydration) errors React reported. */
function hydrate(html: string, tree: ReactNode): string[] {
	container = document.createElement("div");
	container.innerHTML = html;
	document.body.appendChild(container);
	const recoverable: unknown[] = [];
	act(() => {
		root = hydrateRoot(container as HTMLDivElement, tree, {
			onRecoverableError: (error) => recoverable.push(error),
		});
	});
	return recoverable.map((e) => (e instanceof Error ? e.message : String(e)));
}

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["Date"] });
	localStorage.clear();
	useNotificationsStore.setState({ readJobIds: [], supportAcks: [], approvalAcks: [] });
});

afterEach(() => {
	act(() => root?.unmount());
	root = null;
	container?.remove();
	container = null;
	vi.useRealTimers();
	process.env.TZ = ORIGINAL_TZ;
});

describe("the bell's panel renders the same markup on the server and the hydrating client", () => {
	it.each(BROWSERS)("the server's HTML equals the client's first render — %s", (_name, browser) => {
		become(SERVER);
		const serverHtml = renderToString(panel());
		// Every group is in the server's HTML, so the comparison covers every row shape.
		for (const g of ["Open alerts", "Waiting on you", "Recent"]) expect(serverHtml).toContain(g);
		expect(serverHtml).toContain("Deploy payments-api / production");
		become(browser);
		expect(renderToString(panel())).toBe(serverHtml);
	});

	it.each(BROWSERS)("hydrating the server's HTML reports no mismatch — %s", (_name, browser) => {
		become(SERVER);
		const serverHtml = renderToString(panel());
		become(browser);
		expect(hydrate(serverHtml, panel())).toEqual([]);
		// After hydration the times are this browser's relative ones.
		expect(container?.textContent).toContain("ago");
	});
});

describe("the bell's trigger hydrates over read marks the server cannot see", () => {
	it.each(BROWSERS)("no mismatch when this browser has already read the only unread job — %s", (_name, browser) => {
		useRecentJobsQuery.mockReturnValue({ data: [makeJob({ id: "j1", status: "FAILED", completed_at: new Date(READ_AT - 60_000) })] });
		become(SERVER);
		const serverHtml = renderToString(<NotificationsPopover />);
		expect(serverHtml).toContain("Notifications, 1 unread");

		become(browser);
		useNotificationsStore.setState({ readJobIds: ["j1"] });
		expect(hydrate(serverHtml, <NotificationsPopover />)).toEqual([]);
		// Once hydrated, the browser's own read mark wins.
		expect(container?.textContent).toContain("Notifications");
		expect(container?.textContent).not.toContain("1 unread");
	});
});
