// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// What the board's guide says once the environment holds something (beta run 2026-12-21). A
// cluster-only project draws no card — the cluster is the environment's substrate — so the board
// read "Nothing designed yet" both over a cluster whose deploy created 96 resources before it was
// cancelled, and over one deployed in full. The guide now says which, and names the cluster.

import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import {
	BoardGuideView,
	type BoardStanding,
	boardStanding,
	type ClusterFacts,
	clusterFacts,
} from "@/components/design-project/canvas/empty/board-guide-view";
import { EMPTY_ENVIRONMENT_STATUS } from "@/lib/canvas/component-status";
import { EN_MESSAGES } from "@/i18n/messages";

const GUIDE = EN_MESSAGES.design.boardGuide;
const EKS: ClusterFacts = { service: "EKS", version: "1.35", region: "eu-west-1" };

/** The guide over an AWS project, standing as given. */
function renderGuide(standing: BoardStanding, cluster: ClusterFacts | null = EKS, onOpenCluster = vi.fn()) {
	render(
		<BoardGuideView
			projectCloud="aws"
			cloudChoices={{ status: "ready", clouds: ["aws"] }}
			onTemplate={vi.fn()}
			onAdd={vi.fn()}
			onOpenCluster={onOpenCluster}
			standing={standing}
			cluster={cluster}
		/>,
	);
	return onOpenCluster;
}

describe("boardStanding", () => {
	it("reads a partial deploy first, then a finished one, and nothing else as none", () => {
		expect(boardStanding({ ...EMPTY_ENVIRONMENT_STATUS, partialDeploy: { jobId: "j", outcome: "cancelled" } })).toEqual({
			kind: "partial",
			outcome: "cancelled",
		});
		expect(boardStanding({ ...EMPTY_ENVIRONMENT_STATUS, deployState: "in-sync" })).toEqual({ kind: "deployed" });
		expect(boardStanding({ ...EMPTY_ENVIRONMENT_STATUS, deployState: "ahead" })).toEqual({ kind: "deployed" });
		expect(boardStanding(EMPTY_ENVIRONMENT_STATUS)).toEqual({ kind: "none" });
		// The environment's own jobs outrank a fingerprint: torn down is never "deployed" (beta-r3).
		expect(boardStanding({ ...EMPTY_ENVIRONMENT_STATUS, deployState: "in-sync", destroyed: true })).toEqual({
			kind: "destroyed",
		});
		// A deploy in flight comes first: it is neither partial nor destroyed until it ends (beta-az).
		expect(
			boardStanding({
				...EMPTY_ENVIRONMENT_STATUS,
				activeJob: { id: "j", type: "DEPLOY", status: "PROCESSING" },
				partialDeploy: { jobId: "old", outcome: "failed" },
			}),
		).toEqual({ kind: "deploying" });
		// A plan in flight is not a deploy.
		expect(
			boardStanding({ ...EMPTY_ENVIRONMENT_STATUS, activeJob: { id: "p", type: "PLAN", status: "PROCESSING" } }),
		).toEqual({ kind: "none" });
		// A status not read yet is not a deployment.
		expect(boardStanding({})).toEqual({ kind: "none" });
	});
});

describe("clusterFacts", () => {
	it("names the cloud's cluster service, and the cluster's region before the project's", () => {
		expect(clusterFacts({ provider: "aws", version: "1.35", clusterRegion: null, projectRegion: "eu-west-1" })).toEqual(EKS);
		expect(clusterFacts({ provider: "aws", version: "", clusterRegion: "us-east-1", projectRegion: "eu-west-1" })).toEqual({
			service: "EKS",
			version: null,
			region: "us-east-1",
		});
		expect(clusterFacts({ provider: null, version: null, clusterRegion: null, projectRegion: null }).service).toBeNull();
	});
});

describe("BoardGuideView standing", () => {
	it("never deployed: the empty board's words, and no cluster line", () => {
		renderGuide({ kind: "none" });
		expect(screen.getByText(GUIDE.title)).toBeInTheDocument();
		expect(screen.queryByTestId("board-guide-cluster")).toBeNull();
	});

	it("deployed: names the cluster as the environment's content, not 'Nothing designed yet'", async () => {
		const onOpenCluster = renderGuide({ kind: "deployed" });
		expect(screen.queryByText(GUIDE.title)).toBeNull();
		expect(screen.getByText(GUIDE.deployed.title)).toBeInTheDocument();
		expect(screen.getByTestId("board-guide-cluster")).toHaveTextContent("EKS · Kubernetes 1.35 · eu-west-1");
		await userEvent.setup().click(screen.getAllByRole("button", { name: GUIDE.openCluster })[0]!);
		expect(onOpenCluster).toHaveBeenCalled();
	});

	it("partially deployed: says how the last deploy ended and that the plan finishes it", () => {
		renderGuide({ kind: "partial", outcome: "cancelled" });
		expect(screen.queryByText(GUIDE.title)).toBeNull();
		expect(screen.getByText(GUIDE.partial.title)).toBeInTheDocument();
		expect(screen.getByText(/^The last deploy was cancelled part-way, so some of this environment already exists/)).toBeInTheDocument();
		expect(screen.getByTestId("board-guide-cluster")).toHaveTextContent("EKS · Kubernetes 1.35 · eu-west-1");
	});

	it("deploying: says a deploy is running, and names the cluster it is creating", () => {
		renderGuide({ kind: "deploying" });
		expect(screen.getByText(GUIDE.deploying.title)).toBeInTheDocument();
		expect(screen.queryByText(GUIDE.partial.title)).toBeNull();
		expect(screen.getByTestId("board-guide-cluster")).toHaveTextContent("EKS · Kubernetes 1.35 · eu-west-1");
	});

	it("destroyed: says so, and the cluster summary is gone", () => {
		renderGuide({ kind: "destroyed" });
		expect(screen.getByText(GUIDE.destroyed.title)).toBeInTheDocument();
		expect(screen.queryByText(GUIDE.deployed.title)).toBeNull();
		expect(screen.queryByTestId("board-guide-cluster")).toBeNull();
	});

	it("a failed partial deploy says it failed", () => {
		renderGuide({ kind: "partial", outcome: "failed" });
		expect(screen.getByText(/^The last deploy failed part-way/)).toBeInTheDocument();
	});
});
