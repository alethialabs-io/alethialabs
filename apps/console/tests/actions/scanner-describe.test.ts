// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// "Describe it" → Fill in, the server action (`proposeCreate`, app/server/actions/scanner.ts):
//   · the caller must hold `create` on projects, before anything is metered or read;
//   · an organization out of AI usage gets the typed `out_of_ai` outcome with its reset time, and no
//     model call is made;
//   · the model call is metered as an assistant turn: the hold is settled to its real cost, and
//     released when the call throws;
//   · one question at most: asked without an answer, never asked once an answer is given;
//   · a description the model cannot read as a project is `unclear`, and stores nothing;
//   · a filled answer is stored as a proposal and returned with the name and the area.
// The model, the guard, the meter and the proposal server are mocked.

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DescribedProject } from "@/lib/scanner/describe";

const spies = vi.hoisted(() => ({
	authorize: vi.fn(),
	assertAiAllowed: vi.fn(),
	releaseAiHold: vi.fn(async () => undefined),
	recordAiUsage: vi.fn(async () => () => undefined),
	describeProject: vi.fn(),
	storeDescribedProposal: vi.fn(),
}));

vi.mock("@/lib/i18n/request-sentences", () => ({
	requestLocale: async () => "en",
	localizeForRequest: async (message: string) => message,
}));
vi.mock("@/lib/authz/guard", () => ({ authorize: spies.authorize, currentActor: vi.fn() }));
vi.mock("@/lib/billing/ai-guard", () => ({
	assertAiAllowed: spies.assertAiAllowed,
	releaseAiHold: spies.releaseAiHold,
	AiBudgetError: class AiBudgetError extends Error {
		constructor(
			message: string,
			readonly reason: string,
			readonly resetAt: string | null,
			readonly upgradable: boolean,
		) {
			super(message);
		}
	},
}));
vi.mock("@/lib/billing/ai-quota", () => ({ recordAiUsage: spies.recordAiUsage, meteringFailed: () => () => undefined }));
vi.mock("@/lib/billing/job-quota", () => ({ assertJobQuotaAllowed: vi.fn() }));
vi.mock("@/lib/db", () => ({ withActorScope: vi.fn() }));
vi.mock("@/lib/scaler", () => ({ notifyScaler: vi.fn() }));
vi.mock("@/lib/db/signed-job", () => ({ signedJob: (values: unknown) => values }));
vi.mock("@/lib/scanner/repo-url", () => ({ assertScannableRepoUrl: vi.fn(), RepoUrlRefusedError: class extends Error {} }));
vi.mock("@/lib/scanner/scan-limits", () => ({
	assertScanQuotaAllowed: vi.fn(),
	assertRepositorySizeAllowed: vi.fn(),
	RepositoryTooLargeError: class extends Error {},
}));
vi.mock("@/lib/proposals/server", () => ({
	readLegacyScanProposal: vi.fn(),
	storeDescribedProposal: spies.storeDescribedProposal,
}));
vi.mock("@/lib/scanner/describe", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@/lib/scanner/describe")>();
	return { ...actual, describeProject: spies.describeProject };
});

const { proposeCreate } = await import("@/app/server/actions/scanner");
const { AiBudgetError } = await import("@/lib/billing/ai-guard");
const { ForbiddenError } = await import("@/lib/authz/types");

const WHO = { userId: "user-1", orgId: "org-1" };
const PROPOSAL = "00000000-0000-4000-8000-0000000000ee";
const HOLD = { source: "included", settle: true, holdId: "hold-1" };

/** A model answer: a project with one database, in Europe, asking nothing unless told. */
function project(over: Partial<DescribedProject> = {}): DescribedProject {
	return {
		describes_a_project: true,
		name: "checkout",
		runtime: "node",
		framework: null,
		scale: "small",
		port: null,
		needs: [
			{
				kind: "database",
				engine: "postgresql",
				size_hint: null,
				name: "checkout-db",
				confidence: 0.9,
				rationale: "stores orders",
				quote: "a Postgres database",
			},
		],
		area: "Europe",
		area_quote: "EU customers only",
		question: null,
		...over,
	};
}

/** The model answering `answer`, with its usage. */
function modelAnswers(answer: DescribedProject) {
	spies.describeProject.mockResolvedValue({ project: answer, model: "anthropic/test-model", inputTokens: 90, outputTokens: 20 });
}

const TEXT = "An API with a Postgres database. EU customers only.";

beforeEach(() => {
	vi.clearAllMocks();
	spies.authorize.mockResolvedValue(WHO);
	spies.assertAiAllowed.mockResolvedValue(HOLD);
	spies.storeDescribedProposal.mockResolvedValue({
		proposalId: PROPOSAL,
		checked: true,
		changeset: { proposal_id: PROPOSAL, revision: 1, base_design_revision: null, placement: null, changes: [] },
	});
});

describe("proposeCreate", () => {
	it("needs create on projects before anything is metered", async () => {
		spies.authorize.mockRejectedValue(new ForbiddenError("create", { type: "project" }));
		const result = await proposeCreate({ prompt: TEXT });
		expect(result.ok).toBe(false);
		expect(spies.authorize).toHaveBeenCalledWith("create", { type: "project" });
		expect(spies.assertAiAllowed).not.toHaveBeenCalled();
		expect(spies.describeProject).not.toHaveBeenCalled();
	});

	it("refuses an empty description without asking anything", async () => {
		const result = await proposeCreate({ prompt: "   " });
		expect(result).toMatchObject({ ok: false, error: { kind: "validation" } });
		expect(spies.authorize).not.toHaveBeenCalled();
	});

	it("answers out_of_ai with the reset time when the budget is spent, and calls no model", async () => {
		spies.assertAiAllowed.mockRejectedValue(new AiBudgetError("out", "weekly", "2027-01-01T00:00:00.000Z", true));
		expect(await proposeCreate({ prompt: TEXT })).toEqual({
			ok: true,
			data: { kind: "out_of_ai", reason: "used", resetAt: "2027-01-01T00:00:00.000Z" },
		});
		expect(spies.assertAiAllowed).toHaveBeenCalledWith("org-1", "agent", "user-1");
		expect(spies.describeProject).not.toHaveBeenCalled();
	});

	it("tells AI that is not turned on, and AI that is paused, apart from usage that is spent", async () => {
		spies.assertAiAllowed.mockRejectedValueOnce(new AiBudgetError("off", "not_enabled", null, true));
		expect(await proposeCreate({ prompt: TEXT })).toEqual({
			ok: true,
			data: { kind: "out_of_ai", reason: "not_enabled", resetAt: null },
		});
		spies.assertAiAllowed.mockRejectedValueOnce(new AiBudgetError("paused", "paused", "2027-01-01T06:00:00.000Z", false));
		expect(await proposeCreate({ prompt: TEXT })).toEqual({
			ok: true,
			data: { kind: "out_of_ai", reason: "paused", resetAt: "2027-01-01T06:00:00.000Z" },
		});
		expect(spies.describeProject).not.toHaveBeenCalled();
	});

	it("settles the hold to the call's real cost", async () => {
		modelAnswers(project());
		await proposeCreate({ prompt: TEXT });
		expect(spies.recordAiUsage).toHaveBeenCalledWith(
			expect.objectContaining({
				orgId: "org-1",
				userId: "user-1",
				kind: "agent",
				source: "included",
				holdId: "hold-1",
				model: "anthropic/test-model",
				inputTokens: 90,
				outputTokens: 20,
			}),
		);
		expect(spies.releaseAiHold).not.toHaveBeenCalled();
	});

	it("releases the hold when the model call throws", async () => {
		spies.describeProject.mockRejectedValue(new Error("provider down"));
		const result = await proposeCreate({ prompt: TEXT });
		expect(result).toMatchObject({ ok: false, error: { kind: "unexpected" } });
		expect(spies.releaseAiHold).toHaveBeenCalledWith(HOLD, { orgId: "org-1", userId: "user-1", kind: "agent" });
		expect(spies.recordAiUsage).not.toHaveBeenCalled();
	});

	it("asks the model's one question, and stores nothing yet", async () => {
		const question = { text: "One instance or Aurora?", choices: [{ label: "One", answer: "one" }, { label: "Aurora", answer: "aurora" }] };
		modelAnswers(project({ question }));
		expect(await proposeCreate({ prompt: TEXT })).toEqual({ ok: true, data: { kind: "question", question } });
		expect(spies.storeDescribedProposal).not.toHaveBeenCalled();
	});

	it("never asks again once an answer is given, and reads the answer as the person's words", async () => {
		const question = { text: "Again?", choices: [{ label: "A", answer: "a" }, { label: "B", answer: "b" }] };
		const [need] = project().needs;
		if (!need) throw new Error("expected a need");
		modelAnswers(project({ question, needs: [{ ...need, quote: "Aurora with a reader" }] }));
		const result = await proposeCreate({ prompt: TEXT, answer: "Aurora with a reader" });
		expect(result).toMatchObject({ ok: true, data: { kind: "filled" } });
		expect(spies.describeProject).toHaveBeenCalledWith(TEXT, "Aurora with a reader");
		const [, described] = spies.storeDescribedProposal.mock.calls[0] ?? [];
		expect(described.evidence).toEqual([{ repo_url: "", path: "", signal: "Aurora with a reader", verified: true }]);
	});

	it("says unclear for a text that is not a project, and stores nothing", async () => {
		modelAnswers(project({ describes_a_project: false }));
		expect(await proposeCreate({ prompt: "hello there" })).toEqual({ ok: true, data: { kind: "unclear" } });
		expect(spies.storeDescribedProposal).not.toHaveBeenCalled();
	});

	it("stores a filled answer and returns the proposal, the name and the area", async () => {
		modelAnswers(project());
		const result = await proposeCreate({ prompt: TEXT });
		expect(result).toEqual({
			ok: true,
			data: {
				kind: "filled",
				proposalId: PROPOSAL,
				name: "checkout",
				area: "Europe",
				areaQuote: "EU customers only",
				checked: true,
				changeset: { proposal_id: PROPOSAL, revision: 1, base_design_revision: null, placement: null, changes: [] },
			},
		});
		const [actor, described, usage] = spies.storeDescribedProposal.mock.calls[0] ?? [];
		expect(actor).toEqual(WHO);
		expect(described.inference.repo_url).toBe("");
		expect(usage).toEqual({ model: "anthropic/test-model", inputTokens: 90, outputTokens: 20, cachedInputTokens: undefined });
	});
});
