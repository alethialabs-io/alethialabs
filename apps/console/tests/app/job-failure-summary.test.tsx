// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The job page's failure summary (beta run 2026-12-21): a failed or cancelled apply says its first
// actionable cause as a sentence, lists one line per cause with a count, and keeps the raw error one
// click away. The grouping itself is tests/lib/jobs/failure-summary.test.ts's subject; this is what the
// page draws from it, and which sentence wins when the runner classified the failure itself.

import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import { JobFailureSummary } from "@/app/(private)/[org]/~/jobs/[id]/job-failure-summary";
import type { JobLogEntry } from "@/hooks/use-job-log-stream";
import { orpc } from "@/lib/rpc/client";

/** One refused IAM policy create, as tofu prints it without colour. */
function denied(n: number): string {
	return `Error: creating IAM Policy (alethia-p${n}): operation error IAM: CreatePolicy, https response error StatusCode: 403, RequestID: ${n}, api error AccessDenied: User: arn:aws:sts::000000000000:assumed-role/AlethiaDeploy/alethia is not authorized to perform: iam:TagPolicy on resource: policy alethia-p${n}\n\n  with module.eks[0].aws_iam_policy.p${n},\n`;
}

/** The log as the page holds it: one entry per line. */
function logOf(text: string): JobLogEntry[] {
	return text.split("\n").map((line, i) => ({
		id: i + 1,
		log_chunk: line,
		stream_type: "stderr",
		created_at: "2026-12-21T09:00:00.000Z",
	}));
}

describe("JobFailureSummary", () => {
	it("says the missing permission first, counts the resources, and hides the raw wall", async () => {
		const wall = Array.from({ length: 5 }, (_, i) => denied(i + 1)).join("\n");
		render(<JobFailureSummary logs={logOf(wall)} errorMessage={`tofu apply failed: ${wall}`} executionMetadata={{}} />);

		expect(screen.getByTestId("failure-advice")).toHaveTextContent(
			"The connected role is missing iam:TagPolicy. Re-run the connection setup so it has the permission, then deploy again.",
		);
		const causes = screen.getByRole("list", { name: "Errors by cause" });
		const rows = within(causes).getAllByRole("listitem");
		expect(rows).toHaveLength(1);
		expect(rows[0]).toHaveTextContent("5× Missing permission iam:TagPolicy");
		expect(rows[0]).toHaveTextContent("module.eks[0].aws_iam_policy.p1, module.eks[0].aws_iam_policy.p2, module.eks[0].aws_iam_policy.p3 and 2 more");

		// The raw error is not on screen until asked for.
		expect(screen.queryByText(/tofu apply failed:/)).toBeNull();
		await userEvent.setup().click(screen.getByRole("button", { name: "Show the raw error" }));
		expect(screen.getByText(/tofu apply failed:/)).toBeInTheDocument();
	});

	it("the runner's own classification wins over what the page reads", () => {
		render(
			<JobFailureSummary
				logs={logOf(denied(1))}
				errorMessage={null}
				executionMetadata={{
					failure_class: "cloud_permission",
					failure_hint: "the connected role is missing iam:TagPolicy; re-run the connection setup so it has the permission, then deploy again (aws AccessDenied on module.eks[0].aws_iam_policy.p1)",
				}}
			/>,
		);
		expect(screen.getByTestId("failure-advice")).toHaveTextContent(
			/^The connected role is missing iam:TagPolicy; re-run the connection setup .*\)\.$/,
		);
	});

	it("reads the error message when the log holds no Error: block", () => {
		render(<JobFailureSummary logs={logOf("Planning…\nApplying…")} errorMessage={denied(1)} executionMetadata={null} />);
		expect(within(screen.getByRole("list", { name: "Errors by cause" })).getByRole("listitem")).toHaveTextContent(
			"1× Missing permission iam:TagPolicy",
		);
	});

	it("a failure with nothing to read shows the raw error as before", () => {
		render(<JobFailureSummary logs={[]} errorMessage="runner lost its connection" executionMetadata={undefined} />);
		expect(screen.getByText("runner lost its connection")).toBeInTheDocument();
		expect(screen.queryByRole("list", { name: "Errors by cause" })).toBeNull();
		expect(screen.queryByTestId("failure-advice")).toBeNull();
	});
});

// Beta run 12-22: a deploy failed with AKSCapacityHeavyUsage in swedencentral, on a subscription that
// cannot use westeurope. The page suggests regions the ACCOUNT can use, never the failed one or one
// its subscription refuses.
describe("JobFailureSummary — a region with no capacity", () => {
	const AZ = "33333333-3333-4333-8333-333333333333";
	const aks =
		'Error: creating Kubernetes Cluster: performing CreateOrUpdate: unexpected status 400 (400 Bad Request) with response: {\n  "code": "AKSCapacityHeavyUsage",\n  "message": "Creating a new cluster is unavailable at this time in region swedencentral."\n }\n\n  with module.aks[0].azurerm_kubernetes_cluster.this,\n';

	it("names regions the account can use instead, nearest first", () => {
		const client = new QueryClient({ defaultOptions: { queries: { staleTime: Number.POSITIVE_INFINITY, retry: false } } });
		client.setQueryData(orpc.connectors.regionAvailability.queryKey({ input: { identityId: AZ } }), {
			identityId: AZ,
			provider: "azure",
			homeRegion: "swedencentral",
			unavailable: ["westeurope"],
		});
		render(
			<QueryClientProvider client={client}>
				<JobFailureSummary
					logs={logOf(aks)}
					errorMessage={`tofu apply failed: ${aks}`}
					executionMetadata={{}}
					cloudIdentityId={AZ}
					configSnapshot={{ region: "swedencentral" }}
				/>
			</QueryClientProvider>,
		);
		const line = screen.getByTestId("failure-alternatives");
		expect(line).toHaveTextContent(/^Regions this account can use instead: [a-z0-9]+(, [a-z0-9]+)*\.$/);
		expect(line.textContent).not.toMatch(/swedencentral|westeurope/);
		// No project to open, so no move is offered.
		expect(screen.queryByTestId("failure-move-region")).toBeNull();
	});

	it("offers one Move to <region> link per alternative, which opens the board's review and moves nothing", () => {
		const client = new QueryClient({ defaultOptions: { queries: { staleTime: Number.POSITIVE_INFINITY, retry: false } } });
		client.setQueryData(orpc.connectors.regionAvailability.queryKey({ input: { identityId: AZ } }), {
			identityId: AZ,
			provider: "azure",
			homeRegion: "swedencentral",
			unavailable: ["westeurope"],
		});
		const env = "44444444-4444-4444-8444-444444444444";
		render(
			<QueryClientProvider client={client}>
				<JobFailureSummary
					logs={logOf(aks)}
					errorMessage={`tofu apply failed: ${aks}`}
					executionMetadata={{}}
					cloudIdentityId={AZ}
					configSnapshot={{ region: "swedencentral" }}
					moveTarget={{ org: "beta-r3", projectSlug: "beta-az", environmentId: env }}
				/>
			</QueryClientProvider>,
		);
		const links = within(screen.getByTestId("failure-move-region")).getAllByRole("link");
		const suggested = screen.getByTestId("failure-alternatives").textContent?.match(/: (.*)\.$/)?.[1]?.split(", ") ?? [];
		expect(links).toHaveLength(suggested.length);
		links.forEach((link, i) => {
			expect(link).toHaveTextContent(`Move to ${suggested[i]}`);
			expect(link).toHaveAttribute(
				"href",
				`/beta-r3/beta-az/architecture?environment_id=${env}&move_region=${suggested[i]}`,
			);
		});
	});
});
