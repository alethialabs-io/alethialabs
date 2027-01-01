// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The jobs list must hydrate the server's HTML (#6113, ADR 0005 D1) — ported from the table it
// replaced (Jobs final design, 2026-12-26).
//
// The jobs page prefetches its rows on the server, so the rows are in the server's HTML — the point
// (F004: first paint shows rows). Three things in a row read the CLOCK or the browser's zone: the
// row's time of day, an in-flight job's live elapsed time, and the day a row is grouped under. The
// server's "now" and zone are not the hydrating browser's, so printing any of them during hydration
// is a text mismatch: React #418, and the page's server HTML is thrown away.
//
// The test renders the list on the "server" at T0, moves the clock on, hydrates that HTML and
// asserts React reported nothing — then that the clock text IS there once hydration is over, so the
// fix cannot pass by never showing the time.

import { act } from "react";
import { hydrateRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { JobList } from "@/components/jobs/workspace/job-list";
import type { JobListRow, JobsFacets, JobsPinned } from "@/lib/queries/jobs";
import type { KeysetList } from "@/lib/query/use-keyset-list";
import { makeJobListRow } from "../../fixtures/jobs";

const T0 = new Date("2026-10-20T10:00:00.000Z");

/** One finished job created 50 s before T0, and one still running since then. */
const ROWS: JobListRow[] = [
	makeJobListRow({
		id: "job-done",
		status: "SUCCESS",
		created_at: new Date(T0.getTime() - 50_000),
		started_at: new Date(T0.getTime() - 45_000),
		completed_at: new Date(T0.getTime() - 20_000),
	}),
	makeJobListRow({ id: "job-live", status: "PROCESSING", created_at: new Date(T0.getTime() - 50_000) }),
];

/** A settled one-page list over `rows`. */
function listOf(rows: JobListRow[]): KeysetList<JobListRow, JobsFacets, JobsPinned> {
	return {
		rows,
		facets: null,
		universeEmpty: false,
		query: { isLoading: false, isError: false, error: null, refetch: () => undefined },
		isPending: false,
		isPlaceholderData: false,
		hasMore: false,
		loadingMore: false,
		loadMoreFailed: false,
		loadMore: () => undefined,
	};
}

/** The list as the page renders it. */
function JobsRows({ rows = ROWS }: { rows?: JobListRow[] }) {
	return (
		<JobList
			list={listOf(rows)}
			selectedId={null}
			onSelect={() => undefined}
			authorLabel={(id) => id}
			showProject
			checksOpen={false}
			onToggleChecks={() => undefined}
		/>
	);
}

let root: Root | null = null;
let container: HTMLDivElement | null = null;

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(T0);
});

afterEach(() => {
	act(() => root?.unmount());
	root = null;
	container?.remove();
	container = null;
	vi.useRealTimers();
});

describe("the jobs list hydrates server-rendered rows whatever the clock says (#6113)", () => {
	it("reports no hydration error when the browser's clock is ahead of the server's", async () => {
		const serverHtml = renderToString(<JobsRows />);
		// The browser hydrates three minutes later than the server rendered.
		vi.setSystemTime(new Date(T0.getTime() + 180_000));

		container = document.createElement("div");
		container.innerHTML = serverHtml;
		document.body.appendChild(container);
		const recoverable: unknown[] = [];
		const target = container;
		await act(async () => {
			root = hydrateRoot(target, <JobsRows />, {
				onRecoverableError: (error) => recoverable.push(error),
			});
		});

		expect(recoverable).toEqual([]);
		// Once hydration is over the day group is on screen, read on the browser's calendar.
		expect(container.textContent).toContain("Today");
		// The running job's elapsed time, read against the browser's clock: 50 s + 180 s.
		expect(container.textContent).toContain("3m 50s");
		expect(container.querySelector("[data-list-item] time")?.getAttribute("dateTime")).toBe(
			new Date(T0.getTime() - 50_000).toISOString(),
		);
		// The day heading is a `<time>` too: it is clock-relative text ("Today" becomes "Yesterday"
		// at midnight), and the audit's R11 shots mask every `<time>` (e2e/audit/visual.ts).
		const heading = [...container.querySelectorAll("time")].find((t) => t.textContent === "Today");
		expect(heading?.closest("[data-list-item]")).toBeNull();
		expect(heading?.getAttribute("dateTime")).toMatch(/^\d{4}-\d{2}-\d{2}$/);
	});

	it("a created_at that is not a date renders a dash instead of crashing the list", () => {
		const bad = makeJobListRow({ id: "job-bad", created_at: new Date(Number.NaN) });
		expect(() => renderToString(<JobsRows rows={[bad]} />)).not.toThrow();
	});

	it("the server's HTML carries the rows themselves (first paint is not empty)", () => {
		const html = renderToString(<JobsRows />);
		expect(html.match(/data-list-item/g)?.length).toBe(ROWS.length);
	});
});
