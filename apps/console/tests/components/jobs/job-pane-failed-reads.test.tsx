// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// RUBRIC B4 on the job page (measured by the behaviour audit, run 52149859319): when one of the
// pane's own reads fails — the request's review, the related jobs, the organization's members — what
// that read would have drawn says it did not load, in its own place and with a retry, while the rest
// of the pane stays. Before, each fell through to nothing: the steps, the related jobs and every name
// vanished with no error on screen.
//
// The reads fail for real here: every request the browser read client makes is refused by a fetch
// that rejects, the way a dropped connection does, so the queries settle in their error state through
// the same path production takes.

import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterAll, describe, expect, it, vi } from "vitest";

const realFetch = vi.hoisted(() => {
	const was = globalThis.fetch;
	globalThis.fetch = () => Promise.reject(new TypeError("Failed to fetch"));
	return was;
});

// The pane reads the viewer, which follows the live session. Left real, better-auth's session atom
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
vi.mock("@/app/server/actions/jobs", () => ({ applyPlan: vi.fn(), cancelJob: vi.fn(), rerunJob: vi.fn() }));
vi.mock("@/app/server/actions/canvas-writes", () => ({ planEnvironmentAction: vi.fn() }));
vi.mock("next/navigation", () => ({
	useParams: () => ({ org: "acme" }),
	usePathname: () => "/acme/~/jobs",
	useSearchParams: () => new URLSearchParams(),
	useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
	notFound: () => {
		throw new Error("notFound");
	},
}));
vi.mock("@/hooks/use-job-log-stream", () => ({
	useJobLogStream: () => ({ logs: [], state: null, reconnect: () => {}, complete: true }),
}));
vi.mock("@/components/providers/viewer-provider", () => ({ useViewer: () => ({ viewer: null }) }));

import { paneJob, renderJobPane } from "./pane-harness";

afterAll(() => {
	globalThis.fetch = realFetch;
});

/** A finished plan whose deploy request waits for a person — the pane opens on Approval. */
const WAITING = paneJob({
	approval: {
		id: "33333333-3333-4333-8333-333333333333",
		plan_job_id: "11111111-1111-4111-8111-111111111111",
		plan_sha256: "a".repeat(64),
		operation: "deploy",
		status: "pending",
		requested_at: "2026-12-27T10:00:00.000Z",
		expires_at: "2099-01-01T00:00:00.000Z",
		decided_at: null,
		consumed_job_id: null,
	},
});

describe("a failed review read", () => {
	it("keeps the request's standing and says, in the steps' place, that the review did not load", async () => {
		const { container } = renderJobPane(WAITING);
		const failed = await screen.findByText("Couldn't load this request's review");
		const region = failed.closest('[data-slot="region-error"]');
		expect(region).not.toBeNull();
		expect(region?.getAttribute("role")).toBe("alert");
		expect(within(region as HTMLElement).getByRole("button", { name: "Try again" })).toBeInTheDocument();
		// The standing came with the job, so it stays.
		expect(container.querySelector('[data-slot="job-approval"]')).not.toBeNull();
		// The rest of the pane stays: its header and its tabs.
		expect(screen.getByRole("tablist")).toBeInTheDocument();
	});
});

describe("a failed related read", () => {
	it("says so where the related jobs would be, with a retry, and leaves the rest of Details", async () => {
		renderJobPane(paneJob(), { tab: "details", relatedUnread: true });
		const notice = await screen.findByText("Couldn't load the related jobs and the typical run time.");
		const section = notice.closest('[data-slot="related-failed"]');
		expect(section).not.toBeNull();
		expect(within(section as HTMLElement).getByRole("button", { name: "Try again" })).toBeInTheDocument();
		expect(screen.getByText("No configuration snapshot was recorded for this job.")).toBeInTheDocument();
	});

	it("says nothing while the read answers", () => {
		renderJobPane(paneJob(), { tab: "details" });
		expect(screen.queryByText("Couldn't load the related jobs and the typical run time.")).toBeNull();
	});
});

describe("a failed members read", () => {
	it("says why people show by their id, under the header, and its Try again asks again", async () => {
		const retry = vi.fn();
		renderJobPane(paneJob(), { tab: "details", onRetryAuthors: retry });
		const notice = screen.getByText("Couldn't load your organization's members, so people show by their account id.");
		const box = notice.closest('[data-slot="notice"]');
		expect(box?.getAttribute("data-tone")).toBe("problem");
		await userEvent.click(within(box as HTMLElement).getByRole("button", { name: "Try again" }));
		expect(retry).toHaveBeenCalledTimes(1);
	});

	it("says nothing when the members were read", () => {
		renderJobPane(paneJob(), { tab: "details" });
		expect(screen.queryByText("Couldn't load your organization's members, so people show by their account id.")).toBeNull();
	});
});
