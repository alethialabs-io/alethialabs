// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// A person with no cloud account sees what a scanned stack would cost on each cloud, and an agent
// asking about the same scan is told the same figures. The console's read (`proposals.compare`), the
// in-app tool and the MCP tool are each called here over one stored scan.
//
// Mocked boundary: as in tests/lib/proposals/server.test.ts — the guard, the jobs visibility rule,
// the RLS transaction, the repository (in memory), the model, the meter, the verified accounts (none)
// and the live price table.

import { createRouterClient } from "@orpc/server";
import { sql } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { InferredStack } from "@/lib/scanner/schema";
import { type FakeProposalDb, resetProposalDb } from "../proposals/fake-repository";

const db = vi.hoisted((): { value: FakeProposalDb } => ({ value: { jobs: [], proposals: [], loads: [], locks: [] } }));
const who = vi.hoisted(() => ({ userId: "00000000-0000-4000-8000-0000000000a1", orgId: "00000000-0000-4000-8000-0000000000b1" }));
const spies = vi.hoisted(() => ({ inferStack: vi.fn(), identities: vi.fn(async () => []) }));

vi.mock("@/lib/authz/guard", () => ({
	authorize: async () => who,
	authorizeRead: async () => who,
	currentActor: async () => who,
	getOwnerScope: async () => who,
	requireOwner: async () => who.userId,
}));
vi.mock("@/lib/jobs/visibility", () => ({ jobVisibleTo: async () => sql.raw("job_visible_to_reader") }));
vi.mock("@/lib/db", () => ({
	getServiceDb: () => ({}),
	withActorScope: (_actor: unknown, fn: (tx: unknown) => unknown) => fn({}),
}));
vi.mock("@/lib/proposals/repository", async () => {
	const { createFakeRepository } = await import("../proposals/fake-repository");
	return createFakeRepository(db.value);
});
vi.mock("@/lib/scanner/infer", () => ({ inferStack: spies.inferStack }));
vi.mock("@/lib/billing/ai-quota", () => ({ recordAiUsage: async () => undefined, meteringFailed: () => () => undefined }));
vi.mock("@/app/server/actions/aws/identities", () => ({ getVerifiedCloudIdentities: spies.identities }));
vi.mock("@/app/server/actions/audit", () => ({ queueAudit: vi.fn() }));
vi.mock("@/app/server/actions/scanner", () => ({ scanRepo: vi.fn() }));
vi.mock("@/app/server/actions/projects", () => ({ getProjectAsFormData: vi.fn() }));
vi.mock("@/lib/pricing/region-prices", () => ({
	getRegionPrices: async () => {
		throw new Error("offline");
	},
}));

const { proposalsRouter } = await import("@/lib/rpc/procedures/proposals");
const { scannerTools } = await import("@/lib/ai/tools/scanner");
const { EXTERNAL_TOOLS } = await import("@/lib/ai/mcp/surface");

const API = "00000000-0000-4000-8000-0000000000c1";
const WEB = "00000000-0000-4000-8000-0000000000c2";
const RUNNING = "00000000-0000-4000-8000-0000000000c3";

/** The console's read router, called in process as a signed-in person. */
const console_ = createRouterClient(proposalsRouter, { context: { actor: { credential: "session", ...who } } });

/** A stack that needs each of `kinds` once. */
function stackOf(...kinds: InferredStack["needs"][number]["kind"][]): InferredStack {
	return {
		runtime: "node",
		summary: "An app.",
		scale: "small",
		container: { dockerfile: true },
		needs: kinds.map((kind) => ({ kind, confidence: 0.9, rationale: kind })),
	};
}

/** Stores a scan job under `id`, finished unless `running`. */
function scan(id: string, running = false): void {
	const repoUrl = `https://github.com/acme/${id.slice(-2)}`;
	db.value.jobs.push({
		id,
		status: running ? "PROCESSING" : "SUCCESS",
		execution_metadata: running ? null : { repo_digest: { repo_url: repoUrl, scanned_at: "", file_count: 0, services: [] } },
		config_snapshot: { repo_url: repoUrl },
	});
}

/** The in-app `compare_providers` answer for one scan. */
async function toolAnswer(jobId: string) {
	const execute = scannerTools().compare_providers.execute;
	if (!execute) throw new Error("compare_providers has no execute");
	const answer = await execute({ jobId }, { toolCallId: "t", messages: [] });
	if (Symbol.asyncIterator in answer) throw new Error("compare_providers does not stream");
	return answer;
}

beforeEach(() => {
	resetProposalDb(db.value);
	spies.inferStack.mockReset();
	spies.inferStack.mockImplementation(async (digest: { repo_url: string }) => ({
		stack: digest.repo_url.endsWith("c2") ? stackOf("cache") : stackOf("database"),
		model: "m",
		inputTokens: 1,
		outputTokens: 1,
		cachedInputTokens: 0,
	}));
});

describe("a list-price comparison without a cloud account", () => {
	it("gives the console and the agent tool the same figures for the same scan", async () => {
		scan(API);
		const read = await console_.compare({ jobIds: [API] });
		const tool = await toolAnswer(API);
		if (read.status !== "READY" || tool.costs === undefined) throw new Error("not compared");

		expect(tool.costs).toEqual(
			read.comparison.ranked.map(({ provider, region, monthly }) => ({ provider, region, monthly })),
		);
		expect(tool.not_estimated).toEqual(read.comparison.notEstimated);
		expect(tool.costs.map((c) => [c.provider, c.monthly])).toEqual([
			["hetzner", 58],
			["gcp", 186],
			["azure", 195],
			["aws", 296],
		]);
		expect(tool.not_estimated.map((c) => c.provider)).toEqual(["alibaba"]);
	});

	it("is labelled an estimate and says what it leaves out, in the shape the MCP tool declares", async () => {
		scan(API);
		const tool = await toolAnswer(API);
		expect(tool.basis).toBe("list_price_estimate");
		expect(tool.leaves_out).toContain("data transfer and requests");
		const shape = EXTERNAL_TOOLS.compare_providers.outputSchema.shape;
		expect(shape.basis.safeParse(tool.basis).success).toBe(true);
		expect(shape.not_estimated.safeParse(tool.not_estimated).success).toBe(true);
	});

	it("prices several repositories' needs together", async () => {
		scan(API);
		scan(WEB);
		const both = await console_.compare({ jobIds: [API, WEB] });
		if (both.status !== "READY") throw new Error("not compared");
		const hetzner = both.comparison.ranked.find((c) => c.provider === "hetzner");
		expect(hetzner?.items.map((i) => i.label.split(":")[0])).toEqual(expect.arrayContaining(["DB", "Cache"]));
	});

	it("does not price a scan that is running, or one the reader cannot see", async () => {
		scan(RUNNING, true);
		expect(await console_.compare({ jobIds: [RUNNING] })).toEqual({
			status: "PENDING",
			jobStatus: "PROCESSING",
		});
		expect(await console_.compare({ jobIds: [WEB] })).toEqual({ status: "NOT_FOUND" });
		expect((await toolAnswer(RUNNING)).costs).toBeUndefined();
	});
});
