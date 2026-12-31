// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// THE BELL HYDRATES WITHOUT A MISMATCH, whatever the hydrating browser's clock, timezone and read
// marks are.
//
// Two renders are proved here. The panel (`BellPanel`) carries every time the bell prints — an
// alert's "6 min ago", a request's "expires in 14 min", a job's "yesterday" — and is rendered on the
// "server" in UTC at the read's instant, then hydrated in Auckland and Los Angeles 50 seconds later,
// across a rung of `formatRelative`'s ladder. The trigger (`NotificationsPopover`, closed) renders
// the bell's dot and accessible name from the same reads plus the person's server read mark, which the
// layout prefetches so the server render KNOWS it, and this tab's in-memory "opened in this visit"
// overlay, which the server cannot see; the tab here has opened the only unread row.
//
// Mutation check (done when this was written): printing `formatRelative(at)` in a row in place of
// `useRelativeTime()` fails the panel cases with a text mismatch.

import { dehydrate, HydrationBoundary, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, type ReactNode } from "react";
import { hydrateRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BellPanel } from "@/components/notifications/bell-panel";
import { buildBell, type BellInputs } from "@/components/notifications/bell-model";
import type { NotificationFeed } from "@/hooks/use-job-notifications";
import { markOpenedThisVisit, resetOpenedThisVisit } from "@/hooks/use-notifications-mark";
import { makeJob } from "../../fixtures/jobs";

const { useRecentJobsQuery } = vi.hoisted(() => ({ useRecentJobsQuery: vi.fn() }));
vi.mock("next/navigation", () => ({ useParams: () => ({ org: "acme" }) }));
vi.mock("@/lib/query/use-jobs-query", () => ({ useRecentJobsQuery: () => useRecentJobsQuery() }));
// The read mark stays in flight on the client: what renders is exactly the layout's dehydrated seed.
vi.mock("@/lib/rpc/client", async () => {
	const { fakeOrpc } = await import("@/tests/helpers/fake-orpc");
	return { orpc: fakeOrpc({ "notifications.mark": () => new Promise(() => {}) }).orpc };
});
vi.mock("@/app/server/actions/notifications", () => ({ markAllNotificationsRead: vi.fn() }));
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
				{ key: "waiting:r1", kind: "approval", id: "r1", reason: "waiting", operation: "deploy", summary: null, project_name: "payments-api", environment_name: "production", decision: null, person_name: "Rafael Costa", credential_name: null, at: at(14 * 60 + 10), news_at: at(-46 * 60), read: false },
				{ key: "decided:r2", kind: "approval", id: "r2", reason: "decided", operation: "deploy", summary: null, project_name: "web-storefront", environment_name: "staging", decision: "approved", person_name: "Rafael Costa", credential_name: null, at: at(-3 * 3600), news_at: at(-3 * 3600), read: true },
			],
			waitingMore: false,
			unreadCount: 1,
			feed: READY,
		},
		jobs: {
			notifications: [
				{ jobId: "j1", jobType: "PLAN", status: "FAILED", projectName: "payments-api", environmentName: "staging", createdAt: at(-25 * 60), readKey: "job:j1", read: false },
				{ jobId: "j2", jobType: "DEPLOY", status: "SUCCESS", projectName: "payments-api", environmentName: "production", createdAt: at(-26 * 3600), readKey: "job:j2", read: false },
			],
			unreadCount: 1,
			feed: READY,
		},
		support: {
			notifications: [
				{ caseId: "c42", caseNumber: 42, subject: "Plan for payments-api / staging stuck in Queued", status: "pending_customer", lastAuthorType: "staff", lastMessageAt: at(-18 * 60), readKey: "case:c42", read: false },
			],
			unreadCount: 1,
			feed: READY,
		},
	};
}

const HANDLERS = { onMarkAllRead: () => {}, onOpen: () => {} };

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
	resetOpenedThisVisit();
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

/** The layout's seed: the person's read mark, prefetched on the server and dehydrated. */
function markSeed(seenAt: string | null) {
	const server = new QueryClient();
	server.setQueryData([["notifications", "mark"], { type: "query" }], { seenAt });
	return dehydrate(server);
}

/** The closed bell under a fresh cache hydrated from the layout's seed. */
function bell(state: ReturnType<typeof markSeed>): ReactNode {
	const client = new QueryClient({ defaultOptions: { queries: { staleTime: 60_000, retry: false } } });
	return (
		<QueryClientProvider client={client}>
			<HydrationBoundary state={state}>
				<NotificationsPopover />
			</HydrationBoundary>
		</QueryClientProvider>
	);
}

describe("the bell's trigger hydrates with the server mark known, over what this tab opened", () => {
	it.each(BROWSERS)("no mismatch when this tab has already opened the only unread job — %s", (_name, browser) => {
		useRecentJobsQuery.mockReturnValue({ data: [makeJob({ id: "j1", status: "FAILED", completed_at: new Date(READ_AT - 60_000) })] });
		// The person marked everything read two hours before the job failed: the server knows it is new.
		const state = markSeed(new Date(READ_AT - 2 * 3600_000).toISOString());
		become(SERVER);
		const serverHtml = renderToString(bell(state));
		expect(serverHtml).toContain("Notifications, 1 unread");

		become(browser);
		markOpenedThisVisit("job:j1");
		expect(hydrate(serverHtml, bell(state))).toEqual([]);
		// Once hydrated, what this tab opened wins.
		expect(container?.textContent).toContain("Notifications");
		expect(container?.textContent).not.toContain("1 unread");
	});

	it("a job from before the mark is not unread on the server render either", () => {
		useRecentJobsQuery.mockReturnValue({ data: [makeJob({ id: "j1", status: "FAILED", completed_at: new Date(READ_AT - 3 * 3600_000) })] });
		become(SERVER);
		const html = renderToString(bell(markSeed(new Date(READ_AT - 2 * 3600_000).toISOString())));
		expect(html).not.toContain("1 unread");
	});
});
