// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The Changes tab (Jobs final design §3.1) drawn from the model the server builds
// (lib/jobs/changes.ts, tested on its own): the group order and the "read these first" note, the
// attribute table's three non-values, the kind filter in the link, the apply sentence, the drift
// "put it back" box, and the folded passes.

import { fireEvent, render, screen, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ChangesTab } from "@/components/jobs/workspace/changes-tab";
import type { ApplyChanges, ChangeResource, DriftChanges, JobChanges, PlanChanges } from "@/lib/jobs/changes";
import { orpc } from "@/lib/rpc/client";

const nav = vi.hoisted(() => ({ replace: vi.fn(), push: vi.fn(), search: "" }));
vi.mock("next/navigation", () => ({
	useRouter: () => ({ replace: nav.replace, push: nav.push }),
	usePathname: () => "/acme/~/jobs",
	useSearchParams: () => new URLSearchParams(nav.search),
}));

const JOB = "22222222-2222-4222-8222-222222222222";

/** A resource with `fields` over a plain created VPC. */
function res(fields: Partial<ChangeResource>): ChangeResource {
	return {
		address: "aws_vpc.main",
		type: "aws_vpc",
		kind: "create",
		monthlyCost: null,
		replacedBy: [],
		attributes: [],
		attributesTruncated: false,
		apply: null,
		...fields,
	};
}

/** A plan with `fields` over an empty, unpriced, unverified one. */
function plan(fields: Partial<PlanChanges>): PlanChanges {
	return { kind: "plan", destroyPlan: false, resources: [], beforeKnown: false, cost: null, unpriced: null, verification: null, appliedBy: null, ...fields };
}

/** Renders the tab over a cache already holding `changes`. */
function renderTab(changes: JobChanges, props: { onReplan?: () => void } = {}) {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
	client.setQueryData(orpc.jobs.changes.queryKey({ input: { id: JOB } }), changes);
	return render(
		<QueryClientProvider client={client}>
			<ChangesTab jobId={JOB} jobHref={(id) => `/acme/~/jobs?job=${id}`} selfHostedRunner={false} {...props} />
		</QueryClientProvider>,
	);
}

beforeEach(() => {
	nav.replace.mockClear();
	nav.search = "";
});

describe("ChangesTab — a plan", () => {
	const resources = [
		res({ address: "aws_db_instance.old", kind: "delete" }),
		res({ address: "hcloud_server.w", kind: "replace", replacedBy: ["image"] }),
		res({
			address: "aws_vpc.main",
			kind: "create",
			attributes: [
				{ path: "cidr_block", before: null, after: { state: "value", text: "10.0.0.0/16" }, changed: false },
				{ path: "id", before: null, after: { state: "unknown" }, changed: true },
				{ path: "password", before: null, after: { state: "sensitive" }, changed: false },
			],
		}),
		res({ address: "aws_s3_bucket.a", kind: "update" }),
	];

	it("draws Destroy first and says to read it first, then Replace, Create and Update", () => {
		const { container } = renderTab(plan({ resources }));
		const groups = [...container.querySelectorAll('[data-slot="job-changes-group"]')].map((g) => g.getAttribute("data-kind"));
		expect(groups).toEqual(["delete", "replace", "create", "update"]);
		expect(screen.getByText(/read these first/)).toBeInTheDocument();
		expect(screen.getByText("image forces replacement")).toBeInTheDocument();
	});

	it("opens a row to its attribute table, with known-after-apply and hidden-sensitive cells", () => {
		renderTab(plan({ resources }));
		fireEvent.click(screen.getByRole("button", { name: /aws_vpc\.main/ }));
		const table = screen.getByRole("table");
		expect(within(table).getByText("10.0.0.0/16")).toBeInTheDocument();
		expect(within(table).getByText("known after apply")).toBeInTheDocument();
		expect(within(table).getByText("hidden · sensitive")).toBeInTheDocument();
		// A created resource has one value column.
		expect(within(table).getByRole("columnheader", { name: "Value" })).toBeInTheDocument();
		expect(screen.getByText(/Sensitive values never leave the runner/)).toBeInTheDocument();
	});

	it("narrows to one kind through the link", () => {
		renderTab(plan({ resources }));
		fireEvent.click(screen.getByRole("button", { name: /1 destroy/ }));
		expect(nav.replace).toHaveBeenCalledWith("/acme/~/jobs?show=delete", { scroll: false });
	});

	it("draws only the kind the link asks for", () => {
		nav.search = "show=update";
		const { container } = renderTab(plan({ resources }));
		const groups = [...container.querySelectorAll('[data-slot="job-changes-group"]')].map((g) => g.getAttribute("data-kind"));
		expect(groups).toEqual(["update"]);
	});

	it("says a destroy plan records identity only, with no facts strip", () => {
		const { container } = renderTab(plan({ destroyPlan: true, resources: [res({ kind: "delete" })] }));
		expect(screen.getByText(/A destroy plan records which resources, not their values/)).toBeInTheDocument();
		expect(container.querySelector('[data-slot="job-changes-facts"]')).toBeNull();
	});

	it("lists the notable controls and folds the passes", () => {
		renderTab(
			plan({
				resources,
				verification: {
					phase: "plan",
					catalogVersion: "2026.12",
					controls: [
						{ id: "F", title: "No public buckets", status: "fail", note: "aws_s3_bucket.a is public" },
						{ id: "P1", title: "Encrypted volumes", status: "pass", note: null },
						{ id: "P2", title: "No static keys", status: "pass", note: null },
					],
					counts: { fail: 1, warn: 0, notEvaluable: 0, pass: 2 },
				},
			}),
		);
		expect(screen.getByText("No public buckets")).toBeInTheDocument();
		expect(screen.queryByText("Encrypted volumes")).toBeNull();
		fireEvent.click(screen.getByRole("button", { name: /2 passed — show them/ }));
		expect(screen.getByText("Encrypted volumes")).toBeInTheDocument();
	});
});

describe("ChangesTab — a deploy", () => {
	const base: ApplyChanges = {
		kind: "apply",
		operation: "deploy",
		outcome: "failed",
		plan: { id: "33333333-3333-4333-8333-333333333333", status: "SUCCESS", created_at: null },
		resources: [
			res({ address: "a.one", apply: { state: "applied", error: null } }),
			res({ address: "a.two", apply: { state: "failed", error: "quota exceeded" } }),
			res({ address: "a.three", apply: { state: "not_reached", error: null } }),
		],
		beforeKnown: false,
		applied: 1,
		cost: null,
		unpriced: null,
		verification: null,
	};

	it("says how much of the plan was applied before the error, and where it failed", () => {
		renderTab(base);
		expect(screen.getByText(/1 of 3 planned changes were applied before the error/)).toBeInTheDocument();
		expect(screen.getByText("Failed here")).toBeInTheDocument();
		expect(screen.getByText("quota exceeded")).toBeInTheDocument();
		expect(screen.getByRole("link", { name: "33333333" })).toHaveAttribute("href", "/acme/~/jobs?job=33333333-3333-4333-8333-333333333333");
	});

	it("says every change was applied when it succeeded", () => {
		renderTab({ ...base, outcome: "succeeded", applied: 3, resources: base.resources.map((r) => ({ ...r, apply: { state: "applied", error: null } })) });
		expect(screen.getByText(/All 3 planned changes were applied. Nothing else changed./)).toBeInTheDocument();
	});

	it("never guesses a count when the runner recorded no progress", () => {
		renderTab({ ...base, applied: null, resources: base.resources.map((r) => ({ ...r, apply: null })) });
		expect(screen.getByText(/did not record which of the planned changes were made/)).toBeInTheDocument();
		expect(screen.getByText("Not recorded")).toBeInTheDocument();
	});
});

describe("ChangesTab — a drift check", () => {
	const drift: DriftChanges = {
		kind: "drift",
		drifted: [
			{ address: "aws_sg.web", type: "aws_sg", kind: "modified", attributes: ["ingress[0].cidr_blocks"] },
			{ address: "aws_s3_bucket.logs", type: "aws_s3_bucket", kind: "deleted", attributes: [] },
		],
		dismissed: [{ address: "aws_eks_node_group.ng", attributes: ["scaling_config"], reason: "kubernetes_owned" }],
		unmanagedKnown: false,
		baseline: { id: "44444444-4444-4444-8444-444444444444", status: "SUCCESS", created_at: null },
	};

	it("lists what drifted by path, offers the re-plan, and folds the dismissed differences", () => {
		const onReplan = vi.fn();
		renderTab(drift, { onReplan });
		expect(screen.getByText("ingress[0].cidr_blocks")).toBeInTheDocument();
		expect(screen.getByText("Deleted outside OpenTofu")).toBeInTheDocument();
		fireEvent.click(screen.getByRole("button", { name: /Re-plan/ }));
		expect(onReplan).toHaveBeenCalledOnce();
		expect(screen.queryByText(/A real change, owned by Kubernetes/)).toBeNull();
		fireEvent.click(screen.getByRole("button", { name: /dismissed as representational/ }));
		expect(screen.getByText(/A real change, owned by Kubernetes/)).toBeInTheDocument();
		expect(screen.getByText(/Not checked: resources created in the cloud outside OpenTofu/)).toBeInTheDocument();
	});

	it("offers no re-plan to a reader who may not plan", () => {
		renderTab(drift);
		expect(screen.queryByRole("button", { name: /Re-plan/ })).toBeNull();
	});
});

describe("ChangesTab — nothing to show", () => {
	it("says so", () => {
		renderTab(null);
		expect(screen.getByText("No changes recorded")).toBeInTheDocument();
	});
});

describe("ChangesTab — an unpriced plan's monthly cost", () => {
	// The measuring lane read "Not priced. not priced. This plan has no cost estimate.": the value and
	// the sentence each said it. The sentence alone answers, once.
	it("says it is not priced once, in one sentence", () => {
		const { container } = renderTab(plan({ cost: null, unpriced: null }));
		const cell = container.querySelector('[data-slot="cost-unpriced"]');
		expect(cell?.textContent).toBe("not priced. This plan has no cost estimate.");
		expect(cell?.className).toContain("first-letter:uppercase");
		expect(container.textContent?.match(/not priced/gi)).toHaveLength(1);
	});

	it("names why when the runner said why", () => {
		const { container } = renderTab(plan({ cost: null, unpriced: "estimate_failed" }));
		expect(container.querySelector('[data-slot="cost-unpriced"]')?.textContent).toBe(
			"not priced. The cost estimate for this plan failed; the plan log says why. Check the cloud's prices before you deploy.",
		);
	});
});
