// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Releasing an environment (lib/deletion/release.ts, #6927): when it is refused, that the bundle is
// rebuilt and its digest checked, that the environment moves through the guarded CAS, and that the
// Activity row carries what was handed over — inside the same transaction, so no release goes
// unrecorded. Storage, the template and the CAS are seams; the bundle itself is real.

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/storage", () => ({ storage: { get: vi.fn() } }));
vi.mock("@/lib/db/env-status", () => ({ transitionEnv: vi.fn() }));
vi.mock("@/lib/alerts/emit", () => ({ emitActionEvent: vi.fn() }));
vi.mock("@/lib/deletion/module-source", () => ({
	templateModule: vi.fn(() => ({
		module: [{ path: "module/main.tf", content: new TextEncoder().encode("# main\n") }],
		lock: { path: ".terraform.lock.hcl", content: new TextEncoder().encode("# lock\n") },
	})),
}));

import { emitActionEvent } from "@/lib/alerts/emit";
import { transitionEnv } from "@/lib/db/env-status";
import { authzActivityLog, projectEnvironments } from "@/lib/db/schema";
import {
	buildHandover,
	type ReleaseSubject,
	releaseEnvironment,
	releaseRef,
	releaseRefusal,
} from "@/lib/deletion/release";
import { storage } from "@/lib/storage";

const SUBJECT: ReleaseSubject = {
	projectId: "11111111-1111-4111-8111-111111111111",
	projectName: "shop",
	environmentId: "22222222-2222-4222-8222-222222222222",
	environmentName: "prod",
	status: "ACTIVE",
	placementMode: "dedicated",
	iacVersion: "1.4.0",
	cloudIdentityId: "ci-1",
	provider: "aws",
	accountName: "123456789012",
};
const ACTOR = { orgId: "org-1", userId: "user-1", credential: "session" as const };

/** A state with `n` managed instances, as storage returns it. */
function stateBytes(n: number): Uint8Array {
	return new TextEncoder().encode(
		JSON.stringify({ version: 4, resources: [{ mode: "managed", instances: Array.from({ length: n }, () => ({})) }] }),
	);
}

/** A transaction that records its updates and inserts. */
function fakeTx() {
	const sets: unknown[] = [];
	const inserts: { table: unknown; values: unknown }[] = [];
	const tx = {
		update: (table: unknown) => ({
			set: (v: unknown) => {
				sets.push({ table, v });
				return { where: () => Promise.resolve() };
			},
		}),
		insert: (table: unknown) => ({
			values: (values: unknown) => {
				inserts.push({ table, values });
				return Promise.resolve();
			},
		}),
	};
	return { tx: tx as never, sets, inserts };
}

beforeEach(() => {
	vi.clearAllMocks();
	vi.mocked(storage.get).mockResolvedValue(stateBytes(47));
	vi.mocked(transitionEnv).mockResolvedValue(true);
});

describe("releaseRefusal", () => {
	it("allows a settled, dedicated environment", () => {
		for (const status of ["ACTIVE", "FAILED", "DRAFT"] as const) {
			expect(releaseRefusal({ ...SUBJECT, status })).toBeNull();
		}
	});

	it("refuses one a job holds, one with nothing left, and a tenant of a shared cluster", () => {
		expect(releaseRefusal({ ...SUBJECT, status: "PROVISIONING" })).toMatch(/job is running/);
		expect(releaseRefusal({ ...SUBJECT, status: "DESTROYED" })).toMatch(/destroyed/);
		expect(releaseRefusal({ ...SUBJECT, status: "RELEASED" })).toMatch(/already released/);
		expect(releaseRefusal({ ...SUBJECT, placementMode: "namespace" })).toMatch(/owns the cluster/);
	});
});

describe("buildHandover", () => {
	it("hands over the state, the module, the lock and a README, deterministically, with the count", async () => {
		const a = await buildHandover(SUBJECT);
		const b = await buildHandover(SUBJECT);
		expect(a.bundle.sha256).toBe(b.bundle.sha256);
		expect(a.resources).toBe(47);
		expect(a.fileName).toBe("shop-prod-handover.tar.gz");
		expect(releaseRef(SUBJECT)).toBe("shop/prod");
	});

	it("an absent state hands over an empty one", async () => {
		vi.mocked(storage.get).mockResolvedValue(null);
		expect((await buildHandover(SUBJECT)).resources).toBe(0);
	});

	it("never hands over a state nobody could read", async () => {
		vi.mocked(storage.get).mockResolvedValue(new TextEncoder().encode("{not json"));
		await expect(buildHandover(SUBJECT)).rejects.toThrow();
	});
});

describe("releaseEnvironment", () => {
	it("checks the digest, moves the environment through the CAS, stamps it and records what was handed over", async () => {
		const { bundle } = (await buildHandover(SUBJECT));
		const { tx, sets, inserts } = fakeTx();
		const result = await releaseEnvironment(
			tx,
			ACTOR,
			SUBJECT,
			{ reason: "Moving to our own pipeline", bundleSha256: bundle.sha256, approvalId: null },
			"user-1",
		);
		expect(result).toEqual({ resources: 47 });
		expect(transitionEnv).toHaveBeenCalledWith(tx, SUBJECT.environmentId, "release", null, {
			orgId: "org-1",
			projectId: SUBJECT.projectId,
		});
		expect(sets).toEqual([
			{ table: projectEnvironments, v: expect.objectContaining({ released_by: "user-1", released_at: expect.any(Date) }) },
		]);
		expect(inserts).toEqual([
			{
				table: authzActivityLog,
				values: expect.objectContaining({
					action: "release",
					resource_type: "project",
					resource_name: "shop/prod",
					details: {
						kind: "release",
						reason: "Moving to our own pipeline",
						resources: 47,
						cloud_identity_id: "ci-1",
						bundle_sha256: bundle.sha256,
						approval_id: null,
					},
				}),
			},
		]);
		expect(emitActionEvent).toHaveBeenCalledWith(ACTOR, "release", { type: "project", id: SUBJECT.projectId }, true);
	});

	it("refuses a bundle whose state moved since it was downloaded, and writes nothing", async () => {
		const { bundle } = await buildHandover(SUBJECT);
		vi.mocked(storage.get).mockResolvedValue(stateBytes(48));
		const { tx, sets, inserts } = fakeTx();
		await expect(
			releaseEnvironment(tx, ACTOR, SUBJECT, { reason: "r", bundleSha256: bundle.sha256, approvalId: null }, "user-1"),
		).rejects.toMatchObject({ code: "stale_bundle" });
		expect(transitionEnv).not.toHaveBeenCalled();
		expect(sets).toEqual([]);
		expect(inserts).toEqual([]);
	});

	it("refuses when the CAS loses: nothing is stamped or recorded", async () => {
		const { bundle } = await buildHandover(SUBJECT);
		vi.mocked(transitionEnv).mockResolvedValue(false);
		const { tx, sets, inserts } = fakeTx();
		await expect(
			releaseEnvironment(tx, ACTOR, SUBJECT, { reason: "r", bundleSha256: bundle.sha256, approvalId: null }, "user-1"),
		).rejects.toMatchObject({ code: "conflict" });
		expect(sets).toEqual([]);
		expect(inserts).toEqual([]);
	});

	it("refuses an environment a job holds before building anything", async () => {
		const { tx } = fakeTx();
		await expect(
			releaseEnvironment(tx, ACTOR, { ...SUBJECT, status: "QUEUED" }, { reason: "r", bundleSha256: "0".repeat(64), approvalId: null }, "user-1"),
		).rejects.toMatchObject({ code: "conflict" });
		expect(storage.get).not.toHaveBeenCalled();
	});
});
