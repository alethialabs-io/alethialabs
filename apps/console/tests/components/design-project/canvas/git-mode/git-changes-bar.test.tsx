// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// GIT-G7b (#6937): a git-managed board draws the git bar and the banner; its way forward is a pull
// request. The board stages its draft, then starts the change pull request; a refusal is a notice
// above the bar in the canvas's words. A UI-managed board keeps today's bar.

import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import { EMPTY_ENVIRONMENT_STATUS } from "@/lib/canvas/component-status";
import { EnvironmentStatusProvider } from "@/lib/canvas/environment-status-context";
import { board } from "@/lib/canvas/store/board";
import type { GitBoardState, GitPlanLine } from "@/lib/rpc/procedures/canvas";
import type { FakeCall, FakeHandler } from "@/tests/helpers/fake-orpc";
import { queryWrapper } from "@/tests/helpers/query-wrapper";

const h = vi.hoisted(() => {
	const handlers: Record<string, FakeHandler> = {};
	const calls: FakeCall[] = [];
	return {
		handlers,
		calls,
		stageDesignAction: vi.fn(),
		openChangePullRequest: vi.fn(),
		retrySync: vi.fn(),
	};
});
vi.mock("@/lib/rpc/client", async () => {
	const { fakeOrpc } = await import("@/tests/helpers/fake-orpc");
	return { orpc: fakeOrpc(h.handlers, h.calls).orpc };
});
vi.mock("next/navigation", () => ({ useParams: () => ({ org: "acme" }) }));
vi.mock("@/app/server/actions/canvas-writes", () => ({
	saveDesignAction: vi.fn(),
	planEnvironmentAction: vi.fn(),
	stageDesignAction: h.stageDesignAction,
}));
vi.mock("@/app/server/actions/git/change-pr", () => ({ openChangePullRequest: h.openChangePullRequest }));
vi.mock("@/app/server/actions/git/management-mode", () => ({ retrySync: h.retrySync }));
vi.mock("@/app/server/actions/jobs", () => ({ applyPlan: vi.fn() }));
// The graph → form step and the save schema are their own tests' subjects; here a draft stages.
const DESIGN = { project: { project_name: "shop" } };
vi.mock("@/lib/validations/project-form.schema", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/validations/project-form.schema")>()),
	designSaveSchema: { safeParse: () => ({ success: true, data: DESIGN }) },
}));
vi.mock("@/components/design-project/canvas/graph/graph-to-form", () => ({ graphToForm: () => ({}) }));
vi.mock("@/components/design-project/canvas/inspector-shell/apply-staged-operations", () => ({
	useApplyStagedOperations: () => ({ submit: vi.fn(), isPending: false }),
}));

const { PendingChangesBar } = await import("@/components/design-project/canvas/pending-changes-bar");
const { GitBanner } = await import("@/components/design-project/canvas/git-mode/git-banner");

const PROJECT = "5f0c1f3a-2b1e-4c6d-9a8b-7c6d5e4f3a2b";
const ENVIRONMENT = "6a1d2e4b-3c2f-4d7e-8b9c-8d7e6f5a4b3c";
const SYNCED = "3f9c2e1aa0b1c2d3e4f5";

/** A git-managed project synced at 3f9c2e1, with `change` as its latest change pull request. */
function gitState(overrides: Partial<GitBoardState> = {}): GitBoardState {
	return {
		management: {
			project_id: PROJECT,
			mode: "git",
			repository: "acme/shop-infra",
			branch: "main",
			path: "alethia.yaml",
			last_synced_sha: SYNCED,
			switch: null,
			last_sync: { status: "synced", merge_sha: SYNCED, pull_request_number: 41 },
		},
		change: { phase: "none" },
		open: null,
		lastMerge: null,
		pullRequests: [],
		...overrides,
	};
}

/** `children` inside the query client and an environment status for `production`. */
function tree(children: ReactNode) {
	const Wrapper = queryWrapper();
	return (
		<Wrapper>
			<EnvironmentStatusProvider
				value={{
					...EMPTY_ENVIRONMENT_STATUS,
					environment: { id: ENVIRONMENT, name: "production", stage: "production", status: "ACTIVE" },
				}}
			>
				{children}
			</EnvironmentStatusProvider>
		</Wrapper>
	);
}

/** The git bar, once the git state has answered. */
async function gitBar() {
	return screen.findByRole("group", { name: "Changes and pull request" });
}

beforeEach(() => {
	board.reset();
	h.calls.length = 0;
	vi.clearAllMocks();
	h.handlers["canvas.gitBoard"] = async () => gitState();
	h.handlers["canvas.reviewPlan"] = async () => {
		throw new Error("a git-managed board reads no console plan");
	};
});

describe("the bar of a git-managed board", () => {
	it("nothing staged: matches the file, with no Save, no Review plan and no Discard", async () => {
		render(tree(<PendingChangesBar projectId={PROJECT} onSave={vi.fn()} />));
		const bar = await gitBar();
		expect(bar).toHaveAttribute("data-state", "idle");
		expect(within(bar).getByText("Matches alethia.yaml")).toBeInTheDocument();
		expect(within(bar).getByRole("button", { name: "Open pull request" })).toBeDisabled();
		expect(within(bar).queryByRole("button", { name: "Save" })).toBeNull();
		expect(within(bar).queryByRole("button", { name: "Review plan" })).toBeNull();
		expect(within(bar).queryByRole("button", { name: "Discard" })).toBeNull();
	});

	it("a UI-managed project keeps today's bar", async () => {
		h.handlers["canvas.gitBoard"] = async () => ({ ...gitState(), management: { ...gitState().management, mode: "ui" }, change: null });
		h.handlers["canvas.reviewPlan"] = async () => ({
			environmentId: ENVIRONMENT,
			planJobId: null,
			status: null,
			createdAt: null,
			summary: null,
			cost: null,
			designRevision: null,
			savedRevision: "0",
			digest: null,
			current: false,
			staleReason: "no-plan",
		});
		render(tree(<PendingChangesBar projectId={PROJECT} />));
		await waitFor(() => expect(h.calls.some((c) => c.path === "canvas.gitBoard")).toBe(true));
		expect(screen.getByRole("group", { name: "Changes and deploy" })).toBeInTheDocument();
		expect(screen.queryByRole("group", { name: "Changes and pull request" })).toBeNull();
	});

	it("a pull request that is open: shows its number, its plan check per environment, and links to it", async () => {
		h.handlers["canvas.gitBoard"] = async () =>
			gitState({
				open: {
					number: 42,
					url: "https://github.com/acme/shop-infra/pull/42",
					conflict: "none",
					names: [],
					plan: [
						{ environment: "production", status: "succeeded", counts: { create: 1, update: 0, delete: 0, replace: 0 }, verdict: "pass" },
						{ environment: "staging", status: "running", counts: null, verdict: null },
					],
				},
			});
		render(tree(<PendingChangesBar projectId={PROJECT} />));
		const bar = await gitBar();
		expect(within(bar).getByText("#42")).toBeInTheDocument();
		expect(within(bar).getByRole("link", { name: "View on GitHub" })).toHaveAttribute(
			"href",
			"https://github.com/acme/shop-infra/pull/42",
		);
		const chip = within(bar).getByTestId("git-plan-chip");
		expect(chip).toHaveAttribute("data-check", "planning");
		await userEvent.setup().click(chip);
		const lines = await screen.findByRole("list", { name: "Plan by environment" });
		expect(lines).toHaveTextContent("production");
		expect(lines).toHaveTextContent("1 to add · 0 to change · 0 to destroy · verified");
		expect(lines).toHaveTextContent("staging");
	});

	it("a component conflict: names each component, and Show on board is offered only for a drawn one", async () => {
		h.handlers["canvas.gitBoard"] = async () =>
			gitState({
				open: {
					number: 42,
					url: "https://github.com/acme/shop-infra/pull/42",
					conflict: "component_conflict",
					names: ["production/databases/orders", "staging/cluster"],
					plan: [],
				},
			});
		render(tree(<PendingChangesBar projectId={PROJECT} />));
		const bar = await gitBar();
		expect(bar).toHaveAttribute("data-state", "conflict");
		expect(within(bar).getByText("#42 · 2 conflicts")).toBeInTheDocument();
		const notice = await screen.findByTestId("git-refusal-notice");
		expect(notice).toHaveAttribute("data-reason", "component_conflict");
		expect(notice).toHaveTextContent("production / databases / orders");
		expect(notice).toHaveTextContent("staging / cluster");
		// Nothing named here is drawn on this (empty) board, so nothing offers to show it.
		expect(within(notice).queryByRole("button", { name: /on the board/ })).toBeNull();
	});

	it("the file being written: the button is pending with its own verb, and the job is linked", async () => {
		h.handlers["canvas.gitBoard"] = async () => gitState({ change: { phase: "rendering", jobId: "job-7" } });
		render(tree(<PendingChangesBar projectId={PROJECT} />));
		const bar = await gitBar();
		expect(bar).toHaveAttribute("data-state", "rendering");
		expect(within(bar).getByText("Writing alethia.yaml")).toBeInTheDocument();
		expect(within(bar).getByRole("link", { name: "View job" })).toHaveAttribute("href", "/acme/~/jobs?job=job-7");
	});

	it("a refused render is a notice above the bar, in the canvas's words", async () => {
		h.handlers["canvas.gitBoard"] = async () =>
			gitState({ change: { phase: "done", jobId: "job-3", status: "refused", reason: "github_unavailable", conflict: "none" } });
		render(tree(<PendingChangesBar projectId={PROJECT} />));
		const notice = await screen.findByTestId("git-refusal-notice");
		expect(notice).toHaveTextContent("GitHub didn't accept the commit or couldn't be reached. Nothing was pushed.");
		await userEvent.setup().click(within(notice).getByRole("button", { name: "Dismiss" }));
		expect(screen.queryByTestId("git-refusal-notice")).toBeNull();
	});
});

describe("after the merge", () => {
	it("the idle bar keeps the last merge's result, and its popover says each environment's road", async () => {
		h.handlers["canvas.gitBoard"] = async () =>
			gitState({
				lastMerge: {
					number: 42,
					mergeSha: SYNCED,
					outcome: "synced",
					failure: null,
					environments: [
						{
							environment: "production",
							route: "awaiting_approval",
							text: "awaiting approval in the console",
							blockers: ["the merger has no linked Alethia account"],
						},
					],
					checkUrl: null,
					syncedAt: "2026-12-04T10:00:00.000Z",
				},
			});
		render(tree(<PendingChangesBar projectId={PROJECT} />));
		const chip = await screen.findByTestId("git-merge-chip");
		expect(chip).toHaveTextContent("#42 merged · Awaiting approval");
		await userEvent.setup().click(chip);
		const lines = await screen.findByRole("list", { name: "After the merge, by environment" });
		expect(lines).toHaveTextContent("awaiting approval in the console (the merger has no linked Alethia account)");
		expect(screen.getByRole("link", { name: "Review and approve" })).toHaveAttribute("href", "/acme/~/approvals");
	});
});

describe("opening the pull request", () => {
	it("stages the draft for the board's environment, then starts the change pull request", async () => {
		h.stageDesignAction.mockResolvedValue({ ok: true, data: { environmentId: ENVIRONMENT, staged: 1 } });
		h.openChangePullRequest.mockResolvedValue({ ok: true, jobId: "job-5", branch: "alethia/change", created: true });
		board.document.getState().addNode("database");
		render(tree(<PendingChangesBar projectId={PROJECT} />));
		const bar = await gitBar();
		expect(bar).toHaveAttribute("data-state", "staged");
		expect(within(bar).getByText("1 staged change")).toBeInTheDocument();
		await userEvent.setup().click(within(bar).getByRole("button", { name: "Open pull request" }));
		await waitFor(() => expect(h.openChangePullRequest).toHaveBeenCalledWith(PROJECT));
		expect(h.stageDesignAction).toHaveBeenCalledWith({ projectId: PROJECT, environmentId: ENVIRONMENT, design: DESIGN });
	});

	it("a start the server refused is a notice naming what it refused, and nothing else is sent", async () => {
		h.stageDesignAction.mockResolvedValue({ ok: true, data: { environmentId: ENVIRONMENT, staged: 1 } });
		h.openChangePullRequest.mockResolvedValue({ ok: false, reason: "unsupported_component", kinds: ["production/observability"] });
		board.document.getState().addNode("database");
		render(tree(<PendingChangesBar projectId={PROJECT} />));
		await userEvent.setup().click(within(await gitBar()).getByRole("button", { name: "Open pull request" }));
		const notice = await screen.findByTestId("git-refusal-notice");
		expect(notice).toHaveAttribute("data-reason", "unsupported_component");
		expect(notice).toHaveTextContent("alethia.yaml has no section for one of your staged changes:");
		expect(notice).toHaveTextContent("production / observability");
	});
});

describe("the banner", () => {
	it("says where the design lives and the commit the board shows, and links the file", async () => {
		render(tree(<GitBanner projectId={PROJECT} />));
		expect(await screen.findByText("Managed in git")).toBeInTheDocument();
		expect(screen.getByText("acme/shop-infra@main")).toBeInTheDocument();
		expect(screen.getByText("Synced 3f9c2e1")).toBeInTheDocument();
		expect(screen.getByRole("link", { name: "View file" })).toHaveAttribute(
			"href",
			`https://github.com/acme/shop-infra/blob/${SYNCED}/alethia.yaml`,
		);
	});

	it("a failed sync offers Retry sync, which retries this project's sync", async () => {
		h.handlers["canvas.gitBoard"] = async () =>
			gitState({
				management: {
					...gitState().management,
					last_sync: { status: "failed", merge_sha: "8d41b07ff0", pull_request_number: 42 },
				},
			});
		h.retrySync.mockResolvedValue({ ok: true, data: { ok: true } });
		render(tree(<GitBanner projectId={PROJECT} />));
		expect(await screen.findByText("Sync failed at 8d41b07")).toBeInTheDocument();
		await userEvent.setup().click(screen.getByRole("button", { name: "Retry sync" }));
		expect(h.retrySync).toHaveBeenCalledWith({ projectId: PROJECT });
	});

	it("a failed sync says why in the check's words, and links the check it recorded", async () => {
		h.handlers["canvas.gitBoard"] = async () =>
			gitState({
				management: { ...gitState().management, last_sync: { status: "failed", merge_sha: "8d41b07ff0", pull_request_number: 42 } },
				lastMerge: {
					number: 42,
					mergeSha: "8d41b07ff0",
					outcome: "failed",
					failure: { reason: "write_refused", text: "A component in the merged file could not be written as declared." },
					environments: [],
					checkUrl: "https://github.com/acme/shop-infra/runs/991",
					syncedAt: null,
				},
			});
		render(tree(<GitBanner projectId={PROJECT} />));
		expect(await screen.findByText(/A component in the merged file could not be written as declared\./)).toBeInTheDocument();
		expect(screen.getByRole("link", { name: "View check" })).toHaveAttribute("href", "https://github.com/acme/shop-infra/runs/991");
	});

	it("Pull requests lists every open pull request on the file: origin, author, plan check", async () => {
		const plan: GitPlanLine[] = [{ environment: "production", status: "succeeded", counts: null, verdict: "pass" }];
		h.handlers["canvas.gitBoard"] = async () =>
			gitState({
				pullRequests: [
					{
						number: 43,
						url: "https://github.com/acme/shop-infra/pull/43",
						kind: "external",
						attribution: { openedVia: "push", source: "push", agent: null, actedForUserId: null, advisoryAgent: { clientId: "claude-code", name: "Claude Code", known: true } },
						author: { login: "boris-gh", memberName: "Boris Borisov" },
						openedForName: null,
						plan,
					},
					{
						number: 45,
						url: "https://github.com/acme/shop-infra/pull/45",
						kind: "external",
						attribution: { openedVia: "push", source: "push", agent: null, actedForUserId: null, advisoryAgent: null },
						author: { login: "deploy-helper[bot]", memberName: null },
						openedForName: null,
						plan: [],
					},
				],
			});
		render(tree(<GitBanner projectId={PROJECT} />));
		await userEvent.setup().click(await screen.findByTestId("git-pull-requests"));
		const list = await screen.findByRole("list", { name: "Open pull requests on alethia.yaml" });
		expect(list).toHaveTextContent("#43");
		expect(list).toHaveTextContent("Plan passed");
		expect(list).toHaveTextContent("pushed to a branch");
		expect(list).toHaveTextContent("@boris-gh (Boris Borisov) · says it was written by Claude Code (not verified)");
		expect(list).toHaveTextContent("@deploy-helper[bot] · a bot");
		expect(list).toHaveTextContent("Merging this needs a console approval: its author isn't an Alethia member.");
		expect(within(list).getAllByRole("listitem").filter((li) => li.hasAttribute("data-list-item"))).toHaveLength(2);
	});

	it("draws nothing for a UI-managed project", async () => {
		h.handlers["canvas.gitBoard"] = async () => ({ ...gitState(), management: { ...gitState().management, mode: "ui" }, change: null });
		const { container } = render(tree(<GitBanner projectId={PROJECT} />));
		await waitFor(() => expect(h.calls.some((c) => c.path === "canvas.gitBoard")).toBe(true));
		expect(container.querySelector('[data-slot="git-banner"]')).toBeNull();
	});
});
