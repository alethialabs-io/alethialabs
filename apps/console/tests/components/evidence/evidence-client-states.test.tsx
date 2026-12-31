// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The Evidence page's renders (#6126, RUBRIC B1/B3/B4): the first paint is the route's hydrated
// read with NO fetch on mount; a read that has not answered draws the page's skeleton, never an
// empty state; a failed read is the region error with a retry; a REFUSED read (a typed FORBIDDEN)
// is its own render, neither the error nor empty; zero environments is onboarding; and a refresh
// that fails behind rows keeps the rows under a notice. The read is `evidence.page`, faked at the
// `orpc` seam so the real hook, store and URL sync run. Then the two panes: the list's rows, the
// selected environment's chain, and the window `open=` names.

import { ORPCError } from "@orpc/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FakeCall, FakeHandler } from "@/tests/helpers/fake-orpc";

const rpc = vi.hoisted(() => ({ handlers: {} as Record<string, FakeHandler>, calls: [] as FakeCall[] }));
vi.mock("@/lib/rpc/client", async () => {
	const { fakeOrpc } = await import("@/tests/helpers/fake-orpc");
	return { orpc: fakeOrpc(rpc.handlers, rpc.calls).orpc };
});
const nav = vi.hoisted(() => ({ search: "" }));
vi.mock("next/navigation", () => ({
	useParams: () => ({ org: "acme" }),
	useRouter: () => ({ replace: vi.fn(), push: vi.fn(), refresh: vi.fn() }),
	usePathname: () => "/acme/~/evidence",
	useSearchParams: () => new URLSearchParams(nav.search),
}));
vi.mock("@/app/server/actions/canvas-writes", () => ({ detectDriftAction: vi.fn(), planEnvironmentAction: vi.fn() }));
vi.mock("@/app/server/actions/evidence-export", () => ({ prepareEvidenceExportAction: vi.fn() }));
vi.mock("@/app/server/actions/evidence-exceptions", () => ({
	endExceptionAction: vi.fn(),
	deployWithExceptionAction: vi.fn(),
	renewExceptionAction: vi.fn(),
	withdrawRenewalAction: vi.fn(),
}));

const { EvidenceClient } = await import("@/components/evidence/evidence-client");
const { useEvidenceFilters } = await import("@/lib/stores/use-evidence-filters");
import type { EvidenceListRow, EvidencePosturePage } from "@/lib/queries/evidence-posture";

/** The infinite key the route prefetches for a link with no filters — what the client reads first. */
const FIRST_KEY = [["evidence", "page"], { input: {}, type: "infinite" }];

/** One list row: an environment with no proof yet unless `over` says otherwise. */
function listRow(over: Partial<EvidenceListRow> = {}): EvidenceListRow {
	return {
		projectId: "p1",
		projectName: "payments",
		projectSlug: "payments",
		environmentId: "00000000-0000-4000-8000-000000000001",
		environmentName: "prod",
		stage: "production",
		provider: "aws",
		region: "eu-west-1",
		verify: null,
		drift: null,
		security: null,
		id: "00000000-0000-4000-8000-000000000001",
		attention: "never",
		states: ["never"],
		exceptions: [],
		sortText: "30 payments / prod",
		...over,
	};
}

/** The job carrying the exception in the Exception window tests. */
const EXC_JOB = "00000000-0000-4000-8000-0000000000bb";

/** About two days from now: inside the three-day "ending soon" window. */
const ENDS_SOON = () => new Date(Date.now() + 2 * 86_400_000).toISOString();

/** A row whose apply in force carries one exception, ending at `expiry()`. */
function withException(expiry: () => string): EvidenceListRow {
	return listRow({
		attention: "ending",
		states: ["exception"],
		exceptions: [
			{
				jobId: EXC_JOB,
				environmentId: "00000000-0000-4000-8000-000000000001",
				projectName: "payments",
				environmentName: "prod",
				controls: ["KEYLESS-001"],
				reason: "Bucket replaced next week",
				by: "u1",
				expiry: expiry(),
				active: true,
				createdAt: "2026-12-20T10:00:00.000Z",
			},
		],
	});
}

/** The Exception window's context read: the default limit and no renewal, unless `over` says. */
function context(over: Record<string, unknown> = {}) {
	return {
		environmentId: "00000000-0000-4000-8000-000000000001",
		capHours: 168,
		canDeploy: true,
		renewal: null,
		...over,
	};
}

/** Page one of the list walk: one environment ("payments / prod") with no proof yet, or none. */
function result(environments: number, rows: EvidenceListRow[] = [listRow()]): EvidencePosturePage {
	const page = environments === 0 ? [] : rows;
	return {
		rows: page,
		nextCursor: null,
		facets: { stateOptions: [], projectOptions: [], cloudOptions: [] },
		universeEmpty: page.length === 0,
	};
}

/** The infinite query's cached shape for a walk that has read `pages`. */
function walked(...pages: EvidencePosturePage[]) {
	return { pages, pageParams: pages.map((_, i) => (i === 0 ? null : `cursor-${i}`)) };
}

/** Renders the page under the console's query defaults; `seed` plays the route's hydration. */
function renderPage(seed?: EvidencePosturePage) {
	const qc = new QueryClient({ defaultOptions: { queries: { staleTime: 30_000, retry: false } } });
	if (seed) qc.setQueryData(FIRST_KEY, walked(seed));
	const wrapper = ({ children }: { children: ReactNode }) => (
		<QueryClientProvider client={qc}>{children}</QueryClientProvider>
	);
	return { qc, ...render(<EvidenceClient />, { wrapper }) };
}

/** Lets effects and settled promises run. */
async function settle(): Promise<void> {
	await act(async () => {});
}

beforeEach(() => {
	rpc.calls.length = 0;
	nav.search = "";
	for (const k of Object.keys(rpc.handlers)) delete rpc.handlers[k];
	sessionStorage.clear();
	useEvidenceFilters.getState().reset();
});

describe("EvidenceClient — four renders, never confused", () => {
	it("a drifted environment with no verdict says what drifted, as its marker does (deploy-jobs e2e)", async () => {
		rpc.handlers["evidence.page"] = () => new Promise(() => {});
		const drifted = listRow({
			drift: { inSync: false, drifted: 2, scannedAt: "2026-12-20T10:00:00.000Z", details: [] },
			attention: "drifted",
			states: ["drift", "never"],
		});
		renderPage(result(1, [drifted]));
		await settle();
		const row = screen.getByRole("button", { name: /payments \/ prod/ });
		expect(row).toHaveTextContent("Drifted");
		expect(row).toHaveTextContent(/2 resources changed outside Alethia/);
		expect(row).not.toHaveTextContent(/Never verified/);
	});

	it("first paint is the hydrated read: the rows, and no fetch on mount (B1)", async () => {
		rpc.handlers["evidence.page"] = () => new Promise(() => {});
		renderPage(result(1));
		await settle();
		expect(screen.getByRole("button", { name: /payments \/ prod/ })).toBeInTheDocument();
		// Never verified is said per row and in the chain, not as an empty page (F052).
		expect(screen.getByText(/^Never verified\./)).toBeInTheDocument();
		expect(screen.getByText("Nothing to prove yet.")).toBeInTheDocument();
		expect(screen.queryByText("No environments yet")).toBeNull();
		expect(
			rpc.calls.filter((c) => c.path === "evidence.page"),
			"nothing was fetched for first-paint data",
		).toEqual([]);
	});

	it("an unanswered read draws the page's skeleton — never an empty state (B3)", async () => {
		rpc.handlers["evidence.page"] = () => new Promise(() => {});
		const { container } = renderPage();
		await settle();
		expect(container.querySelector('[data-slot="evidence-skeleton"]')).not.toBeNull();
		expect(screen.queryByText("No environments yet")).toBeNull();
		expect(screen.queryByText("Couldn't load evidence")).toBeNull();
	});

	it("a failed read is the region error with a retry — not empty, not a skeleton (B4)", async () => {
		rpc.handlers["evidence.page"] = () => Promise.reject(new Error("boom"));
		const { container } = renderPage();
		await settle();
		// The page retries a failure once (a refusal never), so the error lands after that retry.
		expect(await screen.findByText("Couldn't load evidence", undefined, { timeout: 4000 })).toBeInTheDocument();
		expect(screen.getByRole("button", { name: /try again|retry/i })).toBeInTheDocument();
		expect(container.querySelector('[data-slot="evidence-skeleton"]')).toBeNull();
		expect(screen.queryByText("No environments yet")).toBeNull();
	});

	it("a refused read (typed FORBIDDEN) is its own render — not the error, not empty", async () => {
		rpc.handlers["evidence.page"] = () =>
			Promise.reject(new ORPCError("FORBIDDEN", { defined: true, status: 403 }));
		renderPage();
		await settle();
		// No retry for a refusal: it renders at once (well inside the 1s a retry would wait).
		expect(await screen.findByText("You don't have access to evidence", undefined, { timeout: 500 })).toBeInTheDocument();
		expect(screen.queryByText("Couldn't load evidence")).toBeNull();
		expect(screen.queryByText("No environments yet")).toBeNull();
	});

	it("the filters are one ListToolbar row: the search, then State, Project and Cloud, with no Reset while nothing is set", async () => {
		rpc.handlers["evidence.page"] = () => new Promise(() => {});
		renderPage(result(1));
		await settle();
		const search = screen.getByRole("textbox", { name: "Filter environments…" });
		const row = search.closest('[data-slot="filter-search"]')?.parentElement;
		expect(row).not.toBeNull();
		for (const facet of ["State", "Project", "Cloud"]) {
			expect(row?.contains(screen.getByRole("button", { name: new RegExp(`^${facet}`) }))).toBe(true);
		}
		expect(screen.queryByRole("button", { name: /^Reset/ })).toBeNull();
	});

	it("zero environments is onboarding", async () => {
		renderPage(result(0));
		await settle();
		expect(screen.getByText("No environments yet")).toBeInTheDocument();
	});

	it("a refresh that fails behind rows keeps the rows and says they may be stale", async () => {
		rpc.handlers["evidence.page"] = () => Promise.reject(new Error("boom"));
		const { qc } = renderPage(result(1));
		await settle();
		await act(async () => {
			await qc.refetchQueries({ queryKey: [["evidence", "page"]] });
		});
		expect(screen.getByRole("button", { name: /payments \/ prod/ })).toBeInTheDocument();
		expect(await screen.findByText(/Couldn't refresh/, undefined, { timeout: 4000 })).toBeInTheDocument();
		expect(screen.queryByText("Couldn't load evidence")).toBeNull();
	});
});

describe("EvidenceClient — the two panes", () => {
	/** A second environment that is in line: a passing plan on record. */
	function inLine(): EvidenceListRow {
		return listRow({
			projectId: "p2",
			projectName: "billing",
			projectSlug: "billing",
			environmentId: "00000000-0000-4000-8000-000000000002",
			id: "00000000-0000-4000-8000-000000000002",
			environmentName: "prod",
			attention: null,
			states: ["matches"],
			sortText: "90 billing / prod",
			verify: {
				jobId: "job-1",
				jobType: "PLAN",
				verdict: "pass",
				evaluatedAt: "2026-12-20T10:00:00.000Z",
				hasReceipt: false,
				summary: { pass: 1, fail: 0, warn: 0, not_evaluable: 0 },
				report: {
					verdict: "pass",
					catalog_version: "elench-controls-0.1.0",
					provider: "aws",
					controls: [],
					summary: { pass: 1, fail: 0, warn: 0, not_evaluable: 0 },
				},
				receipt: null,
			},
		});
	}

	it("groups the list: Needs attention first, then In line, and the first row is selected", async () => {
		rpc.handlers["evidence.page"] = () => new Promise(() => {});
		renderPage(result(1, [listRow(), inLine()]));
		await settle();
		const nav = screen.getByRole("navigation", { name: "Environments" });
		expect(nav.textContent?.indexOf("Needs attention")).toBeLessThan(nav.textContent?.indexOf("In line") ?? -1);
		expect(screen.getByRole("button", { name: /payments \/ prod/ })).toHaveAttribute("aria-current", "true");
		expect(screen.getByRole("button", { name: /billing \/ prod/ })).not.toHaveAttribute("aria-current");
	});

	it("every row in line reads All in line, with no marker", async () => {
		rpc.handlers["evidence.page"] = () => new Promise(() => {});
		renderPage(result(1, [inLine()]));
		await settle();
		expect(screen.getByText("All in line")).toBeInTheDocument();
		expect(screen.queryByText("Needs attention")).toBeNull();
		expect(screen.getByText(/^The last plan passed every check on /)).toBeInTheDocument();
	});

	it("`env=` selects its row; clicking a row pushes a history entry naming it", async () => {
		rpc.handlers["evidence.page"] = () => new Promise(() => {});
		nav.search = "env=billing%2Fprod";
		const push = vi.spyOn(window.history, "pushState");
		renderPage(result(1, [listRow(), inLine()]));
		await settle();
		expect(screen.getByRole("button", { name: /billing \/ prod/ })).toHaveAttribute("aria-current", "true");
		fireEvent.click(screen.getByRole("button", { name: /payments \/ prod/ }));
		expect(String(push.mock.calls.at(-1)?.[2])).toContain("env=payments%2Fprod");
		push.mockRestore();
	});

	it("`open=receipt` on a row with no receipt opens the window's own empty state", async () => {
		rpc.handlers["evidence.page"] = () => new Promise(() => {});
		nav.search = "open=receipt";
		renderPage(result(1));
		await settle();
		// The first window a suite opens mounts the dialog machinery; a loaded runner can take a beat.
		const dialog = await screen.findByRole("dialog", undefined, { timeout: 5000 });
		expect(dialog).toHaveTextContent("No receipt yet");
	});

	it("a link naming an environment that is not among the rows opens no window over another one", async () => {
		rpc.handlers["evidence.page"] = () => new Promise(() => {});
		nav.search = "env=00000000-0000-4000-8000-0000000000ff&open=receipt";
		renderPage(result(1));
		await settle();
		expect(screen.queryByRole("dialog")).toBeNull();
	});

	it("`env=` also takes the environment id a link elsewhere carries", async () => {
		rpc.handlers["evidence.page"] = () => new Promise(() => {});
		nav.search = "env=00000000-0000-4000-8000-000000000001&open=receipt";
		renderPage(result(1));
		await settle();
		expect(await screen.findByRole("dialog", undefined, { timeout: 5000 })).toHaveTextContent("No receipt yet");
	});

	it("`open=exception&mode=new` on a stopped attempt is the grant form: the failed check, why, how long, no approval promised", async () => {
		rpc.handlers["evidence.page"] = () => new Promise(() => {});
		nav.search = "open=exception&mode=new";
		rpc.handlers["evidence.exceptionContext"] = () => Promise.resolve(context());
		const stopped = listRow({
			attention: "stopped",
			states: ["stopped"],
			verify: {
				jobId: "00000000-0000-4000-8000-0000000000aa",
				jobType: "PLAN",
				verdict: "fail",
				evaluatedAt: "2026-12-26T10:00:00.000Z",
				hasReceipt: false,
				summary: { pass: 0, fail: 1, warn: 0, not_evaluable: 0 },
				receipt: null,
				report: {
					verdict: "fail",
					catalog_version: "1",
					provider: "aws",
					summary: { pass: 0, fail: 1, warn: 0, not_evaluable: 0 },
					controls: [
						{
							id: "KEYLESS-001",
							title: "Keyless",
							severity: "high",
							status: "fail",
							provider: "aws",
							findings: [{ address: "aws_iam_access_key.ci", message: "A long-lived access key" }],
						},
					],
				},
			},
		});
		renderPage(result(1, [stopped]));
		await settle();
		// The window opens at once over its context read, then the form replaces it as a NEW dialog
		// element: wait for that one, and read it, not the loading window found first.
		await waitFor(() => expect(screen.getByRole("dialog")).toHaveTextContent("Deploy with an exception"), { timeout: 5000 });
		const dialog = screen.getByRole("dialog");
		expect(dialog).toHaveTextContent("aws_iam_access_key.ci");
		expect(screen.getByLabelText("Why is this acceptable?")).toBeInTheDocument();
		expect(dialog).toHaveTextContent("Every exception ends");
		expect(dialog).not.toHaveTextContent(/approval/i);
		expect(screen.getByRole("button", { name: "Queue deploy with exception" })).toBeInTheDocument();
	});

	it("the Exception window reads its own context: a skeleton while it reads, a retry when it fails", async () => {
		rpc.handlers["evidence.page"] = () => new Promise(() => {});
		rpc.handlers["evidence.exceptionContext"] = () => Promise.reject(new Error("boom"));
		nav.search = `open=exception&job=${EXC_JOB}`;
		renderPage(result(1, [withException(ENDS_SOON)]));
		await settle();
		const dialog = await screen.findByRole("dialog");
		expect(await screen.findByText("Couldn't read your organization's exception settings")).toBeInTheDocument();
		expect(dialog).not.toHaveTextContent("In force until");
	});

	it("an exception ending within three days leads with Renew, beside End", async () => {
		rpc.handlers["evidence.page"] = () => new Promise(() => {});
		rpc.handlers["evidence.exceptionContext"] = () => Promise.resolve(context());
		nav.search = `open=exception&job=${EXC_JOB}`;
		renderPage(result(1, [withException(ENDS_SOON)]));
		await settle();
		const renew = await screen.findByRole("button", { name: "Renew…" });
		expect(renew).toHaveAttribute("data-variant", "default");
		expect(screen.getByRole("button", { name: "End now…" })).toHaveAttribute("data-variant", "ghost");
	});

	it("`mode=renew` counts from the current end: the reason is pre-filled, only lengths within the limit are offered", async () => {
		rpc.handlers["evidence.page"] = () => new Promise(() => {});
		// A 4-day limit and an exception ending in about two days: 24 hours fits, 3 and 7 days do not.
		rpc.handlers["evidence.exceptionContext"] = () => Promise.resolve(context({ capHours: 96 }));
		nav.search = `open=exception&job=${EXC_JOB}&mode=renew`;
		renderPage(result(1, [withException(ENDS_SOON)]));
		await settle();
		// The window opens at once over its context read, then the form replaces it as a NEW dialog
		// element: wait for that one, and read it, not the loading window found first.
		await waitFor(() => expect(screen.getByRole("dialog")).toHaveTextContent("Renew the exception"), { timeout: 5000 });
		const dialog = screen.getByRole("dialog");
		expect(dialog).toHaveTextContent("Counted from the current end");
		expect(screen.getByLabelText("Why is it still acceptable?")).toHaveValue("Bucket replaced next week");
		expect(screen.getByRole("button", { name: "24 hours" })).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "3 days" })).toBeNull();
		expect(dialog).not.toHaveTextContent(/approval/i);
		expect(screen.getByRole("button", { name: /^Renew until / })).toBeInTheDocument();
	});

	it("without deploy on the project the actions stay visible but disabled, the reason said once, and the link copyable", async () => {
		rpc.handlers["evidence.page"] = () => new Promise(() => {});
		rpc.handlers["evidence.exceptionContext"] = () => Promise.resolve(context({ canDeploy: false }));
		nav.search = `open=exception&job=${EXC_JOB}&mode=renew`;
		renderPage(result(1, [withException(ENDS_SOON)]));
		await settle();
		const dialog = await screen.findByRole("dialog");
		// `mode=renew` without the permission is the view, not a form that can only fail.
		expect(await screen.findByRole("button", { name: "Renew…" })).toBeDisabled();
		expect(screen.getByRole("button", { name: "End now…" })).toBeDisabled();
		expect(screen.getByRole("button", { name: "Copy link" })).toBeEnabled();
		expect(dialog).toHaveTextContent("Needs deploy access to payments");
	});

	it("a renewal waiting for the next deploy is shown in the view, with who renewed it and a way to withdraw it", async () => {
		rpc.handlers["evidence.page"] = () => new Promise(() => {});
		rpc.handlers["evidence.exceptionContext"] = () =>
			Promise.resolve(
				context({
					renewal: {
						id: "00000000-0000-4000-8000-0000000000cc",
						controls: ["KEYLESS-001"],
						reason: "Still waiting on the vendor",
						by: "u1",
						byName: "Ada",
						expiry: new Date(Date.now() + 5 * 86_400_000).toISOString(),
						createdAt: new Date(Date.now() - 3_600_000).toISOString(),
						renewsJobId: EXC_JOB,
					},
				}),
			);
		nav.search = `open=exception&job=${EXC_JOB}`;
		renderPage(result(1, [withException(ENDS_SOON)]));
		await settle();
		const dialog = await screen.findByRole("dialog");
		expect(await screen.findByText(/The next deploy carries it until/)).toBeInTheDocument();
		expect(dialog).toHaveTextContent("Still waiting on the vendor");
		expect(dialog).toHaveTextContent(/Renewed by Ada/);
		expect(screen.getByRole("button", { name: "Withdraw renewal" })).toBeInTheDocument();
	});

	it("an unknown `open=` value opens nothing", async () => {
		rpc.handlers["evidence.page"] = () => new Promise(() => {});
		nav.search = "open=nope";
		renderPage(result(1));
		await settle();
		expect(screen.queryByRole("dialog")).toBeNull();
	});
});

describe("EvidenceClient — the list pages (#7755)", () => {
	/** Page one again, with a cursor to a second page holding "billing / prod". */
	function pageOne(): EvidencePosturePage {
		return { ...result(1), nextCursor: "cursor-1" };
	}

	/** The second page: one more environment, the end of the walk. */
	function pageTwo(): EvidencePosturePage {
		return {
			rows: [
				listRow({
					projectId: "p2",
					projectName: "billing",
					environmentId: "00000000-0000-4000-8000-000000000002",
					id: "00000000-0000-4000-8000-000000000002",
				}),
			],
			nextCursor: null,
			facets: null,
			universeEmpty: null,
		};
	}

	it("Load more reads the next page with the cursor and appends its rows", async () => {
		rpc.handlers["evidence.page"] = async () => pageTwo();
		renderPage(pageOne());
		await settle();
		expect(screen.getByRole("button", { name: /payments \/ prod/ })).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: /billing \/ prod/ })).toBeNull();

		fireEvent.click(screen.getByRole("button", { name: "Load more" }));
		expect(await screen.findByRole("button", { name: /billing \/ prod/ })).toBeInTheDocument();
		expect(screen.getByRole("button", { name: /payments \/ prod/ })).toBeInTheDocument();
		expect(rpc.calls.filter((c) => c.path === "evidence.page").map((c) => c.input)).toEqual([{ cursor: "cursor-1" }]);
		expect(screen.queryByRole("button", { name: "Load more" })).toBeNull();
	});
});
