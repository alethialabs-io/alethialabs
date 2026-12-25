// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Releasing a runner Alethia deployed (lib/deletion/runner-release.ts, #9932): when it is refused,
// that the bundle is the runner's state and a README, rebuilt and digest-checked on release, that the
// runner moves from `deployed` to `registered` through a compare-and-set, and that the Activity row
// carries what was handed over — in the same transaction. Storage is a seam; the bundle is real.

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/storage", () => ({ storage: { get: vi.fn() } }));
vi.mock("@/lib/alerts/emit", () => ({ emitActionEvent: vi.fn() }));

import { emitActionEvent } from "@/lib/alerts/emit";
import { authzActivityLog, runners } from "@/lib/db/schema";
import {
	buildRunnerHandover,
	releaseRunner,
	type RunnerReleaseSubject,
	runnerReleaseRefusal,
} from "@/lib/deletion/runner-release";
import { storage } from "@/lib/storage";

const SUBJECT: RunnerReleaseSubject = {
	runnerId: "44444444-4444-4444-8444-444444444444",
	runnerName: "eu-runner",
	provisioning: "deployed",
	cloudIdentityId: "ci-1",
	provider: "aws",
	accountName: "123456789012",
	lifecycleBusy: false,
};
const ACTOR = { orgId: "org-1", userId: "user-1", credential: "session" as const };

/** A state with `n` managed instances, as storage returns it. */
function stateBytes(n: number): Uint8Array {
	return new TextEncoder().encode(
		JSON.stringify({ version: 4, resources: [{ mode: "managed", instances: Array.from({ length: n }, () => ({})) }] }),
	);
}

/** A transaction that records its updates and inserts; the CAS answers `moved` rows. */
function fakeTx(moved: number) {
	const sets: unknown[] = [];
	const inserts: { table: unknown; values: unknown }[] = [];
	const tx = {
		select: () => ({ from: () => ({ where: () => ({}) }) }),
		update: (table: unknown) => ({
			set: (v: unknown) => {
				sets.push({ table, v });
				return { where: () => ({ returning: () => Promise.resolve(Array.from({ length: moved }, () => ({ id: SUBJECT.runnerId }))) }) };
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
	vi.mocked(storage.get).mockResolvedValue(stateBytes(3));
});

describe("runnerReleaseRefusal", () => {
	it("allows a deployed runner no lifecycle job holds", () => {
		expect(runnerReleaseRefusal(SUBJECT)).toBeNull();
	});

	it("refuses a runner Alethia does not manage, and one a lifecycle job holds", () => {
		expect(runnerReleaseRefusal({ ...SUBJECT, provisioning: "registered" })).toMatch(/nothing to release/);
		expect(runnerReleaseRefusal({ ...SUBJECT, provisioning: null })).toMatch(/nothing to release/);
		expect(runnerReleaseRefusal({ ...SUBJECT, lifecycleBusy: true })).toMatch(/Wait for it to finish/);
	});
});

describe("buildRunnerHandover", () => {
	it("hands over the runner's state and a README, deterministically, with the count", async () => {
		const a = await buildRunnerHandover(SUBJECT);
		const b = await buildRunnerHandover(SUBJECT);
		expect(a.bundle.sha256).toBe(b.bundle.sha256);
		expect(a.resources).toBe(3);
		expect(a.fileName).toBe("eu-runner-runner-handover.tar.gz");
		expect(storage.get).toHaveBeenCalledWith(expect.any(String), `runners/${SUBJECT.runnerId}/tofu.tfstate`);
	});

	it("an absent state hands over an empty one; an unreadable one is never handed over", async () => {
		vi.mocked(storage.get).mockResolvedValue(null);
		expect((await buildRunnerHandover(SUBJECT)).resources).toBe(0);
		vi.mocked(storage.get).mockResolvedValue(new TextEncoder().encode("{not json"));
		await expect(buildRunnerHandover(SUBJECT)).rejects.toThrow();
	});
});

describe("releaseRunner", () => {
	it("checks the digest, moves the runner to registered and records what was handed over", async () => {
		const { bundle } = await buildRunnerHandover(SUBJECT);
		const { tx, sets, inserts } = fakeTx(1);
		const result = await releaseRunner(tx, ACTOR, SUBJECT, {
			reason: "Moving the runner to our own Terraform",
			bundleSha256: bundle.sha256,
			approvalId: null,
		});
		expect(result).toEqual({ resources: 3 });
		expect(sets).toEqual([{ table: runners, v: { provisioning: "registered" } }]);
		expect(inserts).toEqual([
			{
				table: authzActivityLog,
				values: expect.objectContaining({
					org_id: "org-1",
					actor_id: "user-1",
					action: "release",
					resource_type: "runner",
					resource_id: SUBJECT.runnerId,
					resource_name: "eu-runner",
					details: {
						kind: "release",
						reason: "Moving the runner to our own Terraform",
						resources: 3,
						cloud_identity_id: "ci-1",
						bundle_sha256: bundle.sha256,
						approval_id: null,
					},
				}),
			},
		]);
		expect(emitActionEvent).toHaveBeenCalledWith(ACTOR, "release", { type: "runner", id: SUBJECT.runnerId }, true);
	});

	it("refuses a bundle whose state moved since it was downloaded, and writes nothing", async () => {
		const { bundle } = await buildRunnerHandover(SUBJECT);
		vi.mocked(storage.get).mockResolvedValue(stateBytes(4));
		const { tx, sets, inserts } = fakeTx(1);
		await expect(
			releaseRunner(tx, ACTOR, SUBJECT, { reason: "r", bundleSha256: bundle.sha256, approvalId: null }),
		).rejects.toMatchObject({ code: "stale_bundle" });
		expect(sets).toEqual([]);
		expect(inserts).toEqual([]);
	});

	it("refuses when the compare-and-set loses (released, destroyed or a job queued since): nothing is recorded", async () => {
		const { bundle } = await buildRunnerHandover(SUBJECT);
		const { tx, inserts } = fakeTx(0);
		await expect(
			releaseRunner(tx, ACTOR, SUBJECT, { reason: "r", bundleSha256: bundle.sha256, approvalId: null }),
		).rejects.toMatchObject({ code: "conflict" });
		expect(inserts).toEqual([]);
		expect(emitActionEvent).not.toHaveBeenCalled();
	});

	it("refuses a runner Alethia does not manage before reading anything", async () => {
		const { tx } = fakeTx(1);
		await expect(
			releaseRunner(tx, ACTOR, { ...SUBJECT, provisioning: "registered" }, { reason: "r", bundleSha256: "0".repeat(64), approvalId: null }),
		).rejects.toMatchObject({ code: "conflict" });
		expect(storage.get).not.toHaveBeenCalled();
	});
});
