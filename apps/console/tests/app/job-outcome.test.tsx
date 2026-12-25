// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The job detail page's result block (#6134): what a successful drift scan or plan FOUND, read from
// the result the runner stored on `execution_metadata`. `SUCCESS` keeps meaning "the job ran"; the
// block's first line — its heading — is the finding.
//
// FIXTURES FOLLOW THE WIRE SHAPES, not the console's types: the drift posture is the Go
// `drift.Posture` (packages/core/drift/drift.go) as the runner serialises it; the plan result is
// `{ resource_changes }` cut from OpenTofu's `plan -json` (apps/runner/internal/agent/runner.go), or
// the whole plan document when OpenTofu omitted that key; the cost breakdown carries the top-level
// fields of the Go `infracost.CostBreakdown`. The malformed cases are plain objects because that is
// what a runner can hand the page — the reader takes `unknown`, so none of them needs a cast.

import { formatMonthlyDelta, formatMonthlyRate } from "@repo/format";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { DeployWarnings, JobOutcome } from "@/app/(private)/[org]/~/jobs/[id]/job-outcome";
import { readDeployWarnings, readJobResult } from "@/app/(private)/[org]/~/jobs/[id]/job-result";

/** `n` drifted resources, alternating kinds, each naming the attribute paths that differed. */
function driftDetails(n: number) {
	return Array.from({ length: n }, (_, i) => ({
		address: `aws_security_group.sg_${i}`,
		type: "aws_security_group",
		kind: i % 2 === 0 ? "modified" : "deleted",
		...(i % 2 === 0 ? { attributes: ["ingress", "tags"] } : {}),
	}));
}

/** A drift scan that found `n` drifted resources (refresh-only: unmanaged not checked). */
function driftedPosture(n: number) {
	return {
		in_sync: false,
		drifted: n,
		details: driftDetails(n),
		normalized: 0,
		unmanaged: 0,
		unmanaged_known: false,
		scanned_at: "2026-10-20T10:00:00Z",
	};
}

const IN_SYNC = { in_sync: true, drifted: 0, normalized: 0, unmanaged: 0, unmanaged_known: false };

/** One `resource_changes` entry with the given OpenTofu actions. */
function change(address: string, actions: string[]) {
	return { address, type: "aws_instance", name: address, change: { actions, after: {}, after_unknown: {} } };
}

const PLAN_RESULT = {
	resource_changes: [
		change("aws_instance.new", ["create"]),
		change("aws_instance.tweaked", ["update"]),
		change("aws_instance.gone", ["delete"]),
		change("aws_instance.swapped", ["delete", "create"]),
		change("aws_instance.same", ["no-op"]),
	],
};

/** Renders the block for a successful job of `jobType` carrying `metadata`. */
function renderOutcome(jobType: string, metadata: unknown, status = "SUCCESS") {
	return render(<JobOutcome job={{ job_type: jobType, status, execution_metadata: metadata }} />);
}

describe("JobOutcome — a drift scan", () => {
	it("states the drifted count first and lists the first five resources", () => {
		renderOutcome("DETECT_DRIFT", { drift_posture: driftedPosture(7) });

		expect(screen.getByRole("heading", { level: 2 })).toHaveTextContent("7 resources drifted");
		const list = screen.getByRole("list", { name: "Drifted resources" });
		expect(within(list).getAllByRole("listitem")).toHaveLength(5);
		expect(within(list).getByText("aws_security_group.sg_0")).toBeInTheDocument();
		expect(within(list).queryByText("aws_security_group.sg_5")).not.toBeInTheDocument();
		expect(screen.getByText("… 2 more")).toBeInTheDocument();
	});

	it("shows each resource's kind and the attribute paths that differed", () => {
		renderOutcome("DETECT_DRIFT", { drift_posture: driftedPosture(2) });

		const [modified, deleted] = within(screen.getByRole("list", { name: "Drifted resources" })).getAllByRole(
			"listitem",
		);
		expect(modified).toHaveTextContent("Modified");
		expect(modified).toHaveTextContent("ingress, tags");
		expect(deleted).toHaveTextContent("Deleted");
		// Fewer than six: nothing to disclose.
		expect(screen.queryByRole("button", { name: /show all/i })).not.toBeInTheDocument();
	});

	it("discloses every resource behind 'Show all N', and folds them back", async () => {
		const user = userEvent.setup();
		renderOutcome("DETECT_DRIFT", { drift_posture: driftedPosture(21) });

		const toggle = screen.getByRole("button", { name: "Show all 21" });
		expect(toggle).toHaveAttribute("aria-expanded", "false");
		await user.click(toggle);

		const list = screen.getByRole("list", { name: "Drifted resources" });
		expect(within(list).getAllByRole("listitem")).toHaveLength(21);
		expect(screen.getByRole("button", { name: "Show fewer" })).toHaveAttribute("aria-expanded", "true");
		expect(screen.queryByText(/more$/)).not.toBeInTheDocument();

		await user.click(screen.getByRole("button", { name: "Show fewer" }));
		expect(within(list).getAllByRole("listitem")).toHaveLength(5);
	});

	it("says 'in sync' when nothing drifted, and lists nothing", () => {
		renderOutcome("DETECT_DRIFT", { drift_posture: IN_SYNC });

		expect(screen.getByRole("heading", { level: 2 })).toHaveTextContent(
			"In sync — no managed resource has drifted.",
		);
		expect(screen.queryByRole("list")).not.toBeInTheDocument();
	});

	it("never lets the count read as 'everything': a refresh-only scan says what it did not check", () => {
		renderOutcome("DETECT_DRIFT", { drift_posture: IN_SYNC });
		expect(screen.getByText("Unmanaged resources: not checked by a refresh-only scan")).toBeInTheDocument();
	});

	it("drops the caveat when unmanaged detection ran, and counts what it found", () => {
		renderOutcome("DETECT_DRIFT", { drift_posture: { ...IN_SYNC, unmanaged_known: true, unmanaged: 3 } });

		expect(screen.queryByText(/not checked by a refresh-only scan/)).not.toBeInTheDocument();
		expect(screen.getByText("3 unmanaged resources found")).toBeInTheDocument();
	});

	it("names the differences it dismissed as representational", () => {
		renderOutcome("DETECT_DRIFT", { drift_posture: { ...IN_SYNC, normalized: 9 } });
		expect(screen.getByText("9 differences dismissed as representational")).toBeInTheDocument();
	});

	it("reads a kind a newer runner invented as 'Other' rather than refusing the whole posture", () => {
		const posture = {
			...driftedPosture(1),
			details: [{ address: "aws_s3_bucket.logs", type: "aws_s3_bucket", kind: "recreated" }],
		};
		renderOutcome("DETECT_DRIFT", { drift_posture: posture });

		expect(screen.getByRole("heading", { level: 2 })).toHaveTextContent("1 resource drifted");
		expect(screen.getByRole("listitem")).toHaveTextContent("Other");
	});
});

describe("JobOutcome — a plan", () => {
	it("states the change total first, then create / update / destroy / replace", () => {
		renderOutcome("PLAN", { plan_result: PLAN_RESULT });

		expect(screen.getByRole("heading", { level: 2 })).toHaveTextContent("4 changes planned");
		expect(
			screen.getByText("+1 to create · ~1 to update · −1 to destroy · ±1 to replace"),
		).toBeInTheDocument();
	});

	it("shows the monthly cost change and the total after it", () => {
		const cost = { currency: "USD", totalMonthlyCost: "142.5", diffTotalMonthlyCost: "-12.25" };
		renderOutcome("PLAN", { plan_result: PLAN_RESULT, cost_breakdown: cost });

		// A CHANGE keeps its sign (formatMonthlyDelta); the total is a level (formatMonthlyRate).
		expect(screen.getByText(formatMonthlyDelta(-12.25, "estimate", "USD"))).toBeInTheDocument();
		expect(screen.getByText(formatMonthlyRate(142.5, "estimate", "USD"))).toBeInTheDocument();
		expect(screen.getByText(/Monthly cost change/)).toBeInTheDocument();
	});

	it("has no cost line when the plan carries no breakdown", () => {
		renderOutcome("PLAN", { plan_result: PLAN_RESULT });
		expect(screen.queryByText(/Monthly cost change|Estimated total/)).not.toBeInTheDocument();
	});

	// One plan read "not priced because…" on the board and nothing on its job page (2026-12-23).
	it("says why an unpriced plan has no cost, as the board does", () => {
		renderOutcome("PLAN", { plan_result: PLAN_RESULT, cost_estimate: { status: "unpriced", reason: "estimate_failed" } });
		expect(screen.getByTestId("plan-unpriced")).toHaveTextContent(
			/^Cost after this plan: not priced\. The cost estimate for this plan failed/,
		);
	});

	it("names the pricing key only when the org's own runner ran the plan", () => {
		const job = {
			job_type: "PLAN",
			status: "SUCCESS",
			execution_metadata: { plan_result: PLAN_RESULT, cost_estimate: { status: "unpriced", reason: "no_pricing_key" } },
		};
		const { unmount } = render(<JobOutcome job={job} selfHostedRunner />);
		expect(screen.getByTestId("plan-unpriced")).toHaveTextContent(/INFRACOST_API_KEY/);
		unmount();
		render(<JobOutcome job={job} />);
		expect(screen.getByTestId("plan-unpriced")).toHaveTextContent(/Pricing is unavailable for this plan/);
		expect(screen.getByTestId("plan-unpriced")).not.toHaveTextContent(/INFRACOST_API_KEY/);
	});

	it("a plan with no recorded reason says only that it has no estimate", () => {
		renderOutcome("PLAN", { plan_result: PLAN_RESULT });
		expect(screen.getByTestId("plan-unpriced")).toHaveTextContent("This plan has no cost estimate.");
	});

	it("a priced plan has no unpriced line", () => {
		renderOutcome("PLAN", { plan_result: PLAN_RESULT, cost_breakdown: { currency: "USD", totalMonthlyCost: "10" } });
		expect(screen.queryByTestId("plan-unpriced")).toBeNull();
	});

	it("falls back to dollars for a currency code Intl would throw on", () => {
		const result = readJobResult({
			job_type: "PLAN",
			status: "SUCCESS",
			execution_metadata: { plan_result: PLAN_RESULT, cost_breakdown: { currency: "us dollars", totalMonthlyCost: "10" } },
		});
		expect(result).toEqual(
			expect.objectContaining({ kind: "plan", cost: { delta: null, total: formatMonthlyRate(10, "estimate", "USD") } }),
		);
	});

	it("reads a plan document with no `resource_changes` as no changes, not as unreadable", () => {
		// OpenTofu omits the key when it is empty, and the runner then stores the whole document.
		renderOutcome("PLAN", { plan_result: { format_version: "1.2", planned_values: {} } });
		expect(screen.getByRole("heading", { level: 2 })).toHaveTextContent(
			"No changes — the infrastructure matches the configuration.",
		);
	});
});

describe("JobOutcome — no structured result", () => {
	it.each([
		["no metadata at all", "DETECT_DRIFT", null],
		["a drift job from before the posture existed", "DETECT_DRIFT", { cluster_ready: true }],
		["a plan job with no stored plan", "PLAN", { plan_completed: true }],
		["a job type that has no result block", "BUILD", { drift_posture: IN_SYNC, plan_result: PLAN_RESULT }],
		["metadata that is not an object", "PLAN", "not-an-object"],
	])("keeps the plain sentence for %s", (_, jobType, metadata) => {
		renderOutcome(jobType, metadata);

		expect(screen.getByText("Job completed successfully.")).toBeInTheDocument();
		expect(screen.queryByRole("heading")).not.toBeInTheDocument();
		expect(screen.queryByText(/summary unavailable/)).not.toBeInTheDocument();
	});

	it("has no result for a job that did not succeed — a failure keeps its own panel", () => {
		expect(
			readJobResult({ job_type: "DETECT_DRIFT", status: "FAILED", execution_metadata: { drift_posture: IN_SYNC } }),
		).toBeNull();
	});
});

// A successful deploy's page said only "Job completed successfully." (2026-12-23): nothing on it led
// to the cluster it built, the receipt that proves it, or the board it was deployed from.
describe("JobOutcome — a deploy", () => {
	const TARGET = { org: "acme", projectSlug: "payments", environmentId: "env-1", clusterId: "cluster-1" };

	it("is a deploy result whatever its metadata holds, including none", () => {
		for (const metadata of [null, {}, { gitops_status: { manifest_warnings: ["x"] } }]) {
			expect(readJobResult({ job_type: "DEPLOY", status: "SUCCESS", execution_metadata: metadata })).toEqual({ kind: "deploy" });
		}
	});

	it("has no result for a deploy that did not succeed", () => {
		expect(readJobResult({ job_type: "DEPLOY", status: "FAILED", execution_metadata: null })).toBeNull();
	});

	it("says it deployed, and links the cluster, the Evidence receipt and the project's board", () => {
		render(<JobOutcome job={{ job_type: "DEPLOY", status: "SUCCESS", execution_metadata: null }} target={TARGET} />);

		expect(screen.getByRole("heading", { level: 2 })).toHaveTextContent("Deployed");
		expect(screen.queryByText("Job completed successfully.")).not.toBeInTheDocument();
		expect(screen.getByRole("link", { name: "Open the cluster" })).toHaveAttribute("href", "/acme/~/clusters?selected=cluster-1");
		expect(screen.getByRole("link", { name: "See the Evidence receipt" })).toHaveAttribute(
			"href",
			"/acme/~/evidence?selected=env-1&tab=receipt",
		);
		expect(screen.getByRole("link", { name: "Open the project's board" })).toHaveAttribute(
			"href",
			"/acme/payments/architecture?environment_id=env-1",
		);
	});

	it("leaves out a link it has no target for, rather than pointing somewhere general", () => {
		render(
			<JobOutcome
				job={{ job_type: "DEPLOY", status: "SUCCESS", execution_metadata: null }}
				target={{ ...TARGET, clusterId: null, projectSlug: null }}
			/>,
		);
		expect(screen.queryByRole("link", { name: "Open the cluster" })).not.toBeInTheDocument();
		expect(screen.queryByRole("link", { name: "Open the project's board" })).not.toBeInTheDocument();
		expect(screen.getByRole("link", { name: "See the Evidence receipt" })).toBeInTheDocument();
	});

	it("shows no links at all without a target", () => {
		renderOutcome("DEPLOY", null);
		expect(screen.getByRole("heading", { level: 2 })).toHaveTextContent("Deployed");
		expect(screen.queryByRole("link")).not.toBeInTheDocument();
	});
});

describe("JobOutcome — a stored result that cannot be read", () => {
	it.each([
		["a drift count that is not a number", "DETECT_DRIFT", { drift_posture: { ...IN_SYNC, drifted: "21" } }, "Drift"],
		["a posture missing its verdict", "DETECT_DRIFT", { drift_posture: { drifted: 2 } }, "Drift"],
		["a posture that is a string", "DETECT_DRIFT", { drift_posture: "drifted" }, "Drift"],
		// The Plan tab's parser degrades all three of these to "no changes"; the block must not.
		["resource_changes that is not a list", "PLAN", { plan_result: { resource_changes: "garbage" } }, "Plan"],
		["a change with no actions", "PLAN", { plan_result: { resource_changes: [{ address: "a.b" }] } }, "Plan"],
		["a plan that is neither changes nor a plan document", "PLAN", { plan_result: { hello: "world" } }, "Plan"],
	])("says the summary is unavailable for %s, and does not throw", (_, jobType, metadata, subject) => {
		renderOutcome(jobType, metadata);

		expect(screen.getByRole("heading", { level: 2 })).toHaveTextContent(`${subject} summary unavailable`);
		expect(screen.getByText(/raw output is in the log below/)).toBeInTheDocument();
		expect(screen.queryByText(/No changes|In sync/)).not.toBeInTheDocument();
	});
});

// #6818 — a deploy's manifest warnings (`execution_metadata.gitops_status.manifest_warnings`): what
// the runner went on without. They were stored on the job and shown nowhere on it, so a deploy that
// skipped a service read exactly like one that deployed everything.
describe("a deploy's warnings", () => {
	/** A deploy's metadata carrying `warnings` as the runner writes them. */
	const deploy = (warnings: unknown, job_type = "DEPLOY") => ({
		job_type,
		execution_metadata: { gitops_status: { mode: "gitops", manifest_warnings: warnings } },
	});

	describe("readDeployWarnings", () => {
		it("reads them in the runner's order", () => {
			expect(readDeployWarnings(deploy(["b skipped", "a unresolved"]))).toEqual(["b skipped", "a unresolved"]);
		});

		it("drops blank entries: there is nothing to show for one", () => {
			expect(readDeployWarnings(deploy(["  ", "a unresolved", ""]))).toEqual(["a unresolved"]);
		});

		it.each([
			["no metadata", { job_type: "DEPLOY", execution_metadata: null }],
			["metadata with no gitops status", { job_type: "DEPLOY", execution_metadata: { tofu_version: "1.8.0" } }],
			["a gitops status with no warnings", { job_type: "DEPLOY", execution_metadata: { gitops_status: { mode: "direct" } } }],
			["an empty list", deploy([])],
			["warnings that are not a list of strings", deploy({ first: "x" })],
			["a list holding something that is not a string", deploy(["ok", 7])],
		])("is empty for %s", (_name, job) => {
			expect(readDeployWarnings(job)).toEqual([]);
		});

		it("is empty for a job that is not a deploy, whatever its metadata holds", () => {
			expect(readDeployWarnings(deploy(["x"], "PLAN"))).toEqual([]);
			expect(readDeployWarnings(deploy(["x"], "DESTROY"))).toEqual([]);
		});
	});

	describe("the block", () => {
		it("renders nothing for a deploy without warnings", () => {
			const { container } = render(<DeployWarnings job={deploy([])} />);
			expect(container).toBeEmptyDOMElement();
		});

		it("heads the block with the count and lists each warning as the runner wrote it", () => {
			render(<DeployWarnings job={deploy(["service api skipped: no image"])} />);
			const block = screen.getByRole("region", { name: "Deploy warnings" });
			expect(within(block).getByRole("heading", { level: 2 })).toHaveTextContent("1 deploy warning");
			expect(within(block).getAllByRole("listitem").map((li) => li.textContent)).toEqual([
				"service api skipped: no image",
			]);
		});

		it("shows the first three and discloses the rest", async () => {
			const user = userEvent.setup();
			const warnings = ["one", "two", "three", "four", "five"];
			render(<DeployWarnings job={deploy(warnings)} />);
			const block = screen.getByRole("region", { name: "Deploy warnings" });
			expect(within(block).getByRole("heading", { level: 2 })).toHaveTextContent("5 deploy warnings");
			expect(within(block).getAllByRole("listitem")).toHaveLength(3);
			expect(block).toHaveTextContent("… 2 more");

			await user.click(within(block).getByRole("button", { name: "Show all 5" }));
			expect(within(block).getAllByRole("listitem").map((li) => li.textContent)).toEqual(warnings);
			expect(within(block).getByRole("button", { name: "Show fewer" })).toHaveAttribute("aria-expanded", "true");
		});

		it("renders a warning as text: markup in it is not interpreted", () => {
			render(<DeployWarnings job={deploy(["<img src=x onerror=alert(1)> skipped"])} />);
			const block = screen.getByRole("region", { name: "Deploy warnings" });
			expect(block.querySelector("img")).toBeNull();
			expect(block).toHaveTextContent("<img src=x onerror=alert(1)> skipped");
		});
	});
});
