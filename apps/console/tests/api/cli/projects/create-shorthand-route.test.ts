// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// POST /api/cli/projects — the shorthand (`alethia project create --template` / `--from-scan`). Pins
// the route's half: what it refuses before creating, that a template or scans create the design the
// Create project page builds, that the scans' proposal is attached once, and that a repeat with the
// same Idempotency-Key is answered from the first create without reading the account or the scans
// again. The planner itself is lib/projects/create-shorthand.ts; the create is lib/projects/create.ts.

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { createProjectFromRequest as CreateFn, replayCreate as ReplayFn } from "@/lib/projects/create";

const IDENTITY = "11111111-1111-4111-8111-111111111111";
const SCAN = "33333333-3333-4333-8333-333333333333";
const PROJECT_ID = "22222222-2222-4222-8222-222222222222";

vi.mock("@/lib/authz/guard", async (importOriginal) => ({
	userIdIsTheCaller: (await importOriginal<typeof import("@/lib/authz/guard")>()).userIdIsTheCaller,
	authorizeCli: vi.fn(async () => ({ actor: { userId: "user-1", orgId: "org-1" }, credential: "session" })),
}));
vi.mock("@/lib/db", () => ({
	getServiceDb: () => ({
		select: () => ({
			from: () => ({ where: () => ({ limit: async () => [{ id: IDENTITY, provider: "aws" }] }) }),
		}),
	}),
	withScope: async (_scope: unknown, fn: (tx: unknown) => unknown) => fn({}),
}));

const outcome = (kind: "created" | "replayed") => ({
	kind,
	defaultEnv: { id: "env-1", stage: "production" },
	project: {
		id: PROJECT_ID,
		project_name: "shop",
		slug: "shop",
		region: "ca-central-1",
		iac_version: "1.11.4",
		cloud_identity_id: IDENTITY,
		estimated_monthly_cost: null,
		created_at: new Date("2026-01-01T00:00:00.000Z"),
		updated_at: new Date("2026-01-01T00:00:00.000Z"),
	},
});

const spies = vi.hoisted(() => ({
	create: vi.fn(),
	replay: vi.fn(),
	provider: vi.fn(),
	proposal: vi.fn(),
	attach: vi.fn(),
}));

vi.mock("@/lib/projects/create", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/projects/create")>()),
	createProjectFromRequest: (...args: Parameters<typeof CreateFn>) => spies.create(...args),
	replayCreate: (...args: Parameters<typeof ReplayFn>) => spies.replay(...args),
}));
vi.mock("@/lib/projects/create-shorthand-deps", () => ({
	shorthandDeps: {
		cloudAccountProvider: (id: string) => spies.provider(id),
		scansProposal: (ids: readonly string[]) => spies.proposal(ids),
	},
	attachShorthandScans: (input: unknown) => spies.attach(input),
}));

import { POST } from "@/app/api/cli/projects/route";

/** Calls the route as the CLI would, with an Idempotency-Key when `key` is given. */
function post(body: Record<string, unknown>, key?: string) {
	return POST(
		new Request("https://console.local/api/cli/projects", {
			method: "POST",
			headers: key ? { "idempotency-key": key } : {},
			body: JSON.stringify({ project_name: "shop", region: "ca-central-1", cloud_identity_id: IDENTITY, stage: "production", ...body }),
		}),
	);
}

beforeEach(() => {
	vi.clearAllMocks();
	spies.create.mockResolvedValue(outcome("created"));
	spies.replay.mockResolvedValue(null);
	spies.provider.mockResolvedValue("aws");
	spies.proposal.mockResolvedValue({ state: "ready", proposalId: "p-1" });
	spies.attach.mockResolvedValue(undefined);
});

describe("POST /api/cli/projects — the shorthand", () => {
	it("creates a template's design in ca-central-1, a region the AWS template plans", async () => {
		const res = await post({ template: "standard" });
		expect(res.status).toBe(201);
		const [, request] = spies.create.mock.calls[0] ?? [];
		expect(request).toMatchObject({ surface: "cli", design: { project: { region: "ca-central-1" } } });
		expect(spies.attach).not.toHaveBeenCalled();
	});

	it("refuses a template without stage production, and next to an environment matrix, before creating", async () => {
		expect((await post({ template: "standard", stage: "development" })).status).toBe(400);
		expect((await post({ template: "standard", placement_mode: "namespace" })).status).toBe(400);
		expect(spies.create).not.toHaveBeenCalled();
	});

	it("refuses a region the account's cloud cannot plan at its own field", async () => {
		const res = await post({ template: "standard", region: "europe-west1" });
		expect(res.status).toBe(400);
		expect(await res.json()).toMatchObject({ code: "region_unknown", field: "region" });
		expect(spies.create).not.toHaveBeenCalled();
	});

	it("attaches the scans' proposal once, after the create", async () => {
		const res = await post({ from_scans: [SCAN] });
		expect(res.status).toBe(201);
		expect(spies.attach).toHaveBeenCalledTimes(1);
		expect(spies.attach.mock.calls[0]?.[0]).toMatchObject({ projectId: PROJECT_ID, jobIds: [SCAN] });
	});

	it("refuses a scan that is not the caller's to use as not found", async () => {
		spies.proposal.mockResolvedValue(null);
		const res = await post({ from_scans: [SCAN] }, "key-12345678");
		expect(res.status).toBe(400);
		expect(await res.json()).toMatchObject({ code: "scan_not_found", field: "from_scans" });
		expect(spies.create).not.toHaveBeenCalled();
	});

	it("answers a repeat with the same key from the first create, reading and attaching nothing", async () => {
		spies.replay.mockResolvedValue(outcome("replayed"));
		const res = await post({ from_scans: [SCAN] }, "key-12345678");
		expect(res.status).toBe(200);
		expect(spies.provider).not.toHaveBeenCalled();
		expect(spies.proposal).not.toHaveBeenCalled();
		expect(spies.create).not.toHaveBeenCalled();
		expect(spies.attach).not.toHaveBeenCalled();
	});
});
