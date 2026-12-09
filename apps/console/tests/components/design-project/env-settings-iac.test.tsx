// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// A BYO-IaC module in replace mode OWNS the substrate: the cluster's Kubernetes version and the
// VPC come from the module, and a deploy ignores anything staged for them here.
//
// The regression these pin: the guard used to be the toolbar BUTTON, because the button and the
// sheet were one component, so hiding the button unmounted the surface with it. Moving the surface
// onto the rail split them, and the card stayed reachable by two other routes — the Secrets vault's
// "Store · …" row, and the `?card=env-settings` deep link — with the substrate fields editable and
// the deploy quietly discarding them.
//
// The gate is on the SECTIONS rather than on the card, deliberately. Refusing the whole card would
// make that readout do nothing at all, which tells the operator less than showing the settings the
// console still owns and naming who owns the rest.

import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DestroyEnvironmentControl } from "@/components/design-project/canvas/cards/destroy-tree-view";
import { EnvSettingsCard } from "@/components/design-project/canvas/cards/env-settings-card";
import { NODE_REGISTRY } from "@/components/design-project/canvas/graph/node-registry";
import type { CanvasNode } from "@/components/design-project/canvas/graph/types";
import {
	EMPTY_ENVIRONMENT_STATUS,
	RELEASED_REFUSAL,
	type IacEnvironment,
} from "@/lib/canvas/component-status";
import { EnvironmentStatusProvider } from "@/lib/canvas/environment-status-context";
import { PROJECT_NODE_ID } from "@/lib/canvas/store/types";
import { board } from "@/lib/canvas/store/board";
import { setBoardNodes } from "@/tests/fixtures/canvas/board";
import { queryWrapper } from "@/tests/helpers/query-wrapper";

vi.mock("next/navigation", () => ({ useParams: () => ({ org: "acme" }) }));

const GOVERNED: IacEnvironment = {
	source: {
		repoUrl: "https://github.com/acme/infra",
		ref: "main",
		path: "envs/prod",
		commitSha: "abc123",
		deployedCommitSha: "abc123",
		scanStatus: "done",
		scanOk: true,
		status: "ACTIVE",
		statusMessage: null,
	},
	groups: [],
	costByAddress: {},
	outputs: [],
};

function node(kind: "project" | "cluster" | "network"): CanvasNode {
	return {
		id: kind === "project" ? PROJECT_NODE_ID : kind,
		type: kind,
		position: { x: 0, y: 0 },
		data: {
			kind,
			config: NODE_REGISTRY[kind].defaultData("aws"),
			cloud_identity_id: null,
			provider: "aws",
		},
	} as CanvasNode;
}

/** Renders the Environment settings card over a project/cluster/network board under `iac`. */
function renderCard(iac: IacEnvironment | null, destroyEnvironment?: DestroyEnvironmentControl) {
	setBoardNodes([node("project"), node("cluster"), node("network")]);
	board.document.getState().replaceBaseline([]);
	board.document.setState({ collectionPositions: {} });
	board.view.getState().openCard({ kind: "env-settings" });
	return render(
		<EnvironmentStatusProvider value={{ ...EMPTY_ENVIRONMENT_STATUS, iac }}>
			<EnvSettingsCard destroyEnvironment={destroyEnvironment} />
		</EnvironmentStatusProvider>,
		{ wrapper: queryWrapper() },
	);
}

beforeEach(() => {
	board.reset();
});

describe("environment settings under a BYO-IaC source", () => {
	it("shows the cluster and network sections on a template environment", () => {
		renderCard(null);
		expect(screen.getByText("Cluster")).toBeInTheDocument();
		expect(screen.getByText("Network (VPC)")).toBeInTheDocument();
	});

	it("hides both substrate sections, and says who owns them instead", () => {
		renderCard(GOVERNED);
		expect(screen.queryByText("Cluster")).not.toBeInTheDocument();
		expect(screen.queryByText("Network (VPC)")).not.toBeInTheDocument();
		expect(screen.getByText(/defined by its infrastructure source/i)).toBeInTheDocument();
	});

	it("still opens, so the control that asked the question is not left dead", () => {
		renderCard(GOVERNED);
		expect(screen.getByText("Environment settings")).toBeInTheDocument();
	});
});

// Destroying the environment lives on this card (#4775). It used to sit on the project node's
// inspector, and the project node is never rendered on the board, so the control was unreachable.
describe("destroying the environment from its settings card", () => {
	it("offers Destroy in edit mode, and the confirmation is what destroys — not the button", () => {
		const onDestroy = vi.fn(async () => {});
		renderCard(null, { projectName: "shop", loadTree: async () => [], destroy: onDestroy });
		fireEvent.click(screen.getByRole("button", { name: "Destroy" }));
		expect(screen.getByText("Destroy this environment?")).toBeInTheDocument();
		expect(onDestroy).not.toHaveBeenCalled();
	});

	it("is not gated on a BYO-IaC source — a governed environment can still be torn down", () => {
		renderCard(GOVERNED, { projectName: "shop", loadTree: async () => [], destroy: vi.fn(async () => {}) });
		expect(screen.getByRole("button", { name: "Destroy" })).toBeInTheDocument();
	});

	it("stays on a released environment, disabled, and says why (#6927)", () => {
		const onDestroy = vi.fn(async () => {});
		setBoardNodes([node("project"), node("cluster"), node("network")]);
		board.view.getState().openCard({ kind: "env-settings" });
		render(
			<EnvironmentStatusProvider
				value={{
					...EMPTY_ENVIRONMENT_STATUS,
					deployRefusal: RELEASED_REFUSAL,
					environment: { id: "e-1", name: "prod", stage: "production", status: "RELEASED" },
				}}
			>
				<EnvSettingsCard destroyEnvironment={{ projectName: "shop", loadTree: async () => [], destroy: onDestroy }} />
			</EnvironmentStatusProvider>,
			{ wrapper: queryWrapper() },
		);
		const button = screen.getByRole("button", { name: "Destroy" });
		expect(button).toBeDisabled();
		fireEvent.click(button);
		expect(screen.queryByText("Destroy this environment?")).not.toBeInTheDocument();
		expect(onDestroy).not.toHaveBeenCalled();
		// The reason is the danger zone's line and the card's status line: the same sentence.
		expect(screen.getAllByText(RELEASED_REFUSAL.message).length).toBeGreaterThan(0);
	});

	it("is absent in the create flow, where there is no environment to destroy", () => {
		renderCard(null);
		expect(screen.queryByText("Destroy environment")).not.toBeInTheDocument();
	});
});

// #7290: a first deploy that was cancelled mid-apply (or failed) leaves the environment FAILED with
// no deployed design — and possibly real cloud resources. "Not deployed yet" told the operator there
// was nothing to clean up.
describe("the status line after a deploy that did not finish", () => {
	/** Renders the card for an environment in `status` that has never recorded a deployed design. */
	function renderWithEnv(status: "FAILED" | "DRAFT") {
		setBoardNodes([node("project"), node("cluster"), node("network")]);
		board.view.getState().openCard({ kind: "env-settings" });
		return render(
			<EnvironmentStatusProvider
				value={{
					...EMPTY_ENVIRONMENT_STATUS,
					deployState: "never",
					environment: { id: "e-1", name: "dev", stage: "development", status },
				}}
			>
				<EnvSettingsCard />
			</EnvironmentStatusProvider>,
			{ wrapper: queryWrapper() },
		);
	}

	it("says resources may exist when a never-deployed environment is FAILED", () => {
		renderWithEnv("FAILED");
		expect(screen.getByText(/Cloud resources it created may still exist/)).toBeInTheDocument();
		expect(screen.queryByText("This environment has not been deployed yet.")).not.toBeInTheDocument();
	});

	it("still says 'not deployed yet' for an environment that never started a deploy", () => {
		renderWithEnv("DRAFT");
		expect(screen.getByText("This environment has not been deployed yet.")).toBeInTheDocument();
	});
});
