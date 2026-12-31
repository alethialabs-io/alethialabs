// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The Jobs page's Details tab (design §3.4): the run, time with its phases, versions, inputs, related
// jobs with re-run lineage, evidence and the ids — each from what the job actually recorded.

import { render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { DetailsTab, traceIdOf } from "@/components/jobs/workspace/details-tab";
import type { LogSection } from "@/lib/jobs/log-phases";
import type { JobRelated } from "@/lib/jobs/related";
import type { JobDetail } from "@/lib/rpc/procedures/jobs";

const JOB = "e5b71f04-1111-4111-8111-111111111111";
const PLAN = "c61a7f35-1111-4111-8111-111111111111";
const DIGEST = "ab".repeat(32);

/** A succeeded deploy through Claude Code, with a signed receipt. */
function deploy(): JobDetail {
	const job = {
		id: JOB,
		user_id: "maya",
		org_id: "org",
		project_id: "p",
		environment_id: "e",
		job_type: "DEPLOY",
		initiated_by: "user",
		status: "SUCCESS",
		provider: "aws",
		runner_id: "r",
		runner: { name: "eu-runner-1", operator: "self" },
		attempts: 1,
		max_attempts: 5,
		created_at: "2026-11-20T10:00:00.000Z",
		claimed_at: "2026-11-20T10:00:20.000Z",
		started_at: "2026-11-20T10:00:30.000Z",
		completed_at: "2026-11-20T10:11:30.000Z",
		configuration_hash: "cfg123",
		config_snapshot: { region: "eu-west-1" },
		traceparent: "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01",
		requested_via: "mcp:claude-code",
		destroy_plan: false,
		plan_job_id: PLAN,
		execution_metadata: {
			verify_receipt: {
				algorithm: "ed25519",
				key_id: "k-2026",
				rekor: { log_index: 4242 },
				receipt: { plan_sha256: DIGEST, catalog_version: "2026.12", provider_versions: { "hashicorp/aws": "5.80.0" } },
			},
		},
		project_name: "checkout-api",
		project_slug: "checkout-api",
		environment_name: "production",
		environment_stage: "production",
		cluster_id: null,
		approval: null,
		can: { cancel: false, rerun: true, deploy: true, plan: true },
		held_by_incident: false,
	};
	// The fixture carries only what the tab reads; the rest of the row is irrelevant here.
	return JSON.parse(JSON.stringify(job));
}

const SECTIONS: LogSection[] = [
	{ phase: null, start: 0, end: 2, startedAt: null, endedAt: null },
	{ phase: "plan", start: 2, end: 10, startedAt: "2026-11-20T10:00:30.000Z", endedAt: "2026-11-20T10:02:30.000Z" },
	{ phase: "apply", start: 10, end: 40, startedAt: "2026-11-20T10:02:30.000Z", endedAt: "2026-11-20T10:11:30.000Z" },
];

const RELATED: JobRelated = {
	typical_seconds: 600,
	typical_runs: 8,
	rerun_of: null,
	rerun_as: null,
	chain: [
		{ id: PLAN, job_type: "PLAN", status: "SUCCESS", destroy_plan: false, created_at: "2026-11-20T09:50:00.000Z" },
		{ id: JOB, job_type: "DEPLOY", status: "SUCCESS", destroy_plan: false, created_at: "2026-11-20T10:00:00.000Z" },
	],
	design_since: null,
};

/** Draws the tab for the deploy. */
function draw(related: JobRelated | null = RELATED) {
	return render(
		<DetailsTab job={deploy()} org="acme" sections={SECTIONS} related={related} authorLabel={() => "Maya Chen"} onJson={vi.fn()} />,
	);
}

describe("the Details tab", () => {
	it("says who started it, through which agent, on which runner, and which attempt", () => {
		draw();
		expect(screen.getByText("Maya Chen")).toBeInTheDocument();
		expect(screen.getByText(/a connected agent/)).toBeInTheDocument();
		expect(screen.getByText("eu-runner-1")).toBeInTheDocument();
		expect(screen.getByText("1 of 5")).toBeInTheDocument();
	});

	it("times the wait, the run against the usual, and each phase", () => {
		draw();
		expect(screen.getByText(/median of the last 8/)).toBeInTheDocument();
		const phases = screen.getByRole("table", { name: "Time in each phase" });
		const rows = within(phases).getAllByRole("row").slice(1);
		expect(rows.map((r) => r.textContent)).toEqual([expect.stringContaining("Planning"), expect.stringContaining("Applying")]);
	});

	it("lists the plan → deploy chain with this job marked, and links the others", () => {
		draw();
		const chain = screen.getByRole("list", { name: "Related jobs" });
		expect(within(chain).getByRole("link", { name: PLAN.slice(0, 8) })).toBeInTheDocument();
		expect(within(chain).getByText("this job").closest("li")).toHaveAttribute("aria-current", "true");
	});

	it("shows re-run lineage both ways", () => {
		draw({ ...RELATED, rerun_of: "3aa1d5e9-0000-4000-8000-000000000000", rerun_as: "9f9f9f9f-0000-4000-8000-000000000000" });
		expect(screen.getByRole("link", { name: "3aa1d5e9" })).toBeInTheDocument();
		expect(screen.getByRole("link", { name: "9f9f9f9f" })).toBeInTheDocument();
	});

	it("names the receipt's signature and Rekor entry, and the ids with the applied digest and trace", () => {
		draw();
		expect(screen.getByText("Rekor entry 4242")).toBeInTheDocument();
		expect(screen.getByText(DIGEST)).toBeInTheDocument();
		expect(screen.getByText("0af7651916cd43dd8448eb211c80319c")).toBeInTheDocument();
		expect(screen.getByText("5.80.0")).toBeInTheDocument();
	});

	it("leaves out Related jobs when there is nothing to relate", () => {
		draw({ ...RELATED, chain: [] });
		expect(screen.queryByRole("list", { name: "Related jobs" })).toBeNull();
	});
});

describe("traceIdOf", () => {
	it("reads the trace id out of a traceparent, and leaves anything else as written", () => {
		expect(traceIdOf("00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01")).toBe("0af7651916cd43dd8448eb211c80319c");
		expect(traceIdOf("not-a-traceparent")).toBe("not-a-traceparent");
	});
});
