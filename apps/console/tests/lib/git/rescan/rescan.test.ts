// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// GIT-G12 (#6887): a re-scan's end.
//   - Only a scan whose stored key is the re-scan key of a source of its org, at the commit it scanned,
//     is recognised. Any other scan changes nothing.
//   - A scan with a digest records the commit as the source's last scanned one.
//   - The stack is inferred once, metered, and its signature recorded. The first re-scan is the
//     baseline; an unchanged stack, a project that opted out, or the Hobby plan open nothing.
//   - A gained need goes through the change-PR writer as kind `rescan`, with only the components it
//     ADDS — an existing component is never overwritten (the A3 gap).
//   - The branch head is caught up with once, when it moved past the scanned commit.

import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ getServiceDb: vi.fn(), withActorScope: vi.fn(), withScope: vi.fn() }));
vi.mock("server-only", () => ({}));

import type { Actor } from "@/lib/authz/types";
import { rescanScanStoredKey } from "@/lib/git/rescan/keys";
import { advanceAfterRescan, type RescanEndDeps, type RescanJobFields, rescanRows } from "@/lib/git/rescan/rescan";
import type { RescanSource } from "@/lib/git/rescan/store";
import type { DesignFileInputs } from "@/lib/jobs/design-file-snapshot";
import type { InferredNeed, InferredStack } from "@/lib/scanner/schema";
import type { RepoDigest } from "@/types/jsonb.types";

const ORG = "0b6c7f5e-1f4a-4c55-9a51-6f5b2c0e9d11";
const USER = "1c6c7f5e-1f4a-4c55-9a51-6f5b2c0e9d12";
const PROJECT = "5e0c7f5e-1f4a-4c55-9a51-6f5b2c0e9d13";
const SOURCE = "6e0c7f5e-1f4a-4c55-9a51-6f5b2c0e9d14";
const JOB = "7e0c7f5e-1f4a-4c55-9a51-6f5b2c0e9d15";
const ENV = "11111111-1111-4111-8111-111111111111";
const SHA = "a".repeat(40);
const URL = "https://github.com/acme/shop";
const ACTOR = { userId: "u-installer", orgId: ORG } as unknown as Actor;
const DIGEST: RepoDigest = { repo_url: URL, scanned_at: "2026-12-01T00:00:00Z", file_count: 3 };

/** One need. */
function need(kind: InferredNeed["kind"], engine: string, name: string): InferredNeed {
	return { kind, engine, name, confidence: 0.9, rationale: "seen" };
}

/** A stack with `needs`. */
function stack(needs: InferredNeed[]): InferredStack {
	return { runtime: "node", summary: "a shop", scale: "small", container: { dockerfile: false }, needs };
}

/** The source the scan re-scanned. */
function source(over: Partial<RescanSource> = {}): RescanSource {
	return {
		sourceId: SOURCE,
		projectId: PROJECT,
		orgId: ORG,
		repoUrl: URL,
		ref: null,
		scanPath: "",
		lastScannedSha: null,
		rescanOnPush: true,
		managementMode: "git",
		synced: true,
		defaultBranch: "main",
		gitInstallationId: "gi-1",
		...over,
	};
}

/** A component as the CLI wire holds it. */
function wire(kind: string, name: string, config: Record<string, unknown>) {
	return { id: `${kind}-${name}`, kind, name, status: "ACTIVE", cloud_identity_id: null, config, updated_at: null };
}

/** The stored design: one environment holding a cluster and a postgres database called `orders`. */
function inputs(): DesignFileInputs {
	const environments = [{ id: ENV, name: "prod", is_default: true }];
	return {
		project_id: PROJECT,
		configurations: [],
		project_settings: { id: PROJECT, project_name: "shop", region: "eu-central-1", iac_version: "1", cloud_identity_id: null, cloud_provider: "aws" },
		cloud_identities: [],
		component_schema: {},
		addon_catalog: {},
		provider_config_keys: {},
		environments,
		environment_reads: {
			[ENV]: {
				components: [wire("databases", "orders", { engine: "postgres", engine_version: "16" }), wire("cluster", "cluster", { node_count: 3 })],
				addons: { environment: "prod", addons: [] },
				byo_charts: { environment: "prod", charts: [] },
				iac_source: null,
			},
		},
	};
}

/** The ended re-scan job. */
function job(over: Partial<RescanJobFields> = {}): RescanJobFields {
	return {
		id: JOB,
		job_type: "ANALYZE_REPO",
		org_id: ORG,
		user_id: USER,
		idempotency_key: rescanScanStoredKey(ORG, USER, PROJECT, SOURCE, SHA),
		config_snapshot: { repo_url: URL, ref: SHA },
		execution_metadata: { repo_digest: DIGEST },
		...over,
	};
}

/** Deps over a project that opts in, a previous signature of `previous`, and a new stack of `next`. */
function deps(previous: string[] | null, next: InferredStack, over: Partial<RescanEndDeps> = {}): RescanEndDeps {
	return {
		findSourcesByUrl: vi.fn(async () => [source({ sourceId: "other" }), source()]),
		recordScannedSha: vi.fn(async () => {}),
		recordRescan: vi.fn(async () => {}),
		planAllowsRescan: vi.fn(async () => true),
		readProject: vi.fn(async () => ({ rescanOnPush: true, placement: null })),
		inferStack: vi.fn(async () => ({ stack: next, model: "m", inputTokens: 10, outputTokens: 2 })),
		meter: vi.fn(),
		previousSignature: vi.fn(async () => previous),
		actorFor: vi.fn(async () => ACTOR),
		readInputs: vi.fn(async () => inputs()),
		startRescan: vi.fn(async () => ({ ok: true as const, jobId: "render-1", branch: "alethia/rescan-5e0c7f5e", created: true })),
		readHead: vi.fn(async () => SHA),
		hasOutstandingRescan: vi.fn(async () => false),
		queueRescan: vi.fn(async () => {}),
		...over,
	};
}

const POSTGRES = need("database", "postgresql", "orders");
const REDIS = need("cache", "redis", "sessions");

describe("advanceAfterRescan — recognising a re-scan", () => {
	it("ignores a scan that is not a re-scan, and one of another job type", async () => {
		const d = deps(["database:postgresql"], stack([POSTGRES]));
		expect(await advanceAfterRescan(job({ idempotency_key: "f".repeat(64) }), "SUCCESS", d)).toBeNull();
		expect(await advanceAfterRescan(job({ idempotency_key: null }), "SUCCESS", d)).toBeNull();
		expect(await advanceAfterRescan(job({ job_type: "PLAN" }), "SUCCESS", d)).toBeNull();
		expect(await advanceAfterRescan(job({ config_snapshot: { repo_url: URL, ref: "main" } }), "SUCCESS", d)).toBeNull();
		expect(d.recordScannedSha).not.toHaveBeenCalled();
		expect(d.recordRescan).not.toHaveBeenCalled();
	});

	it("matches the key against the scan's own org and person", async () => {
		const d = deps(["database:postgresql"], stack([POSTGRES]));
		expect(await advanceAfterRescan(job({ user_id: "someone-else" }), "SUCCESS", d)).toBeNull();
		expect(d.findSourcesByUrl).toHaveBeenCalledWith(ORG, URL);
	});
});

describe("advanceAfterRescan — the stack", () => {
	it("records the commit, meters the inference at 0 credits' call site, and is the baseline the first time", async () => {
		const d = deps(null, stack([POSTGRES]));
		const record = await advanceAfterRescan(job(), "SUCCESS", d);
		expect(d.recordScannedSha).toHaveBeenCalledWith(expect.objectContaining({ sourceId: SOURCE }), SHA);
		expect(d.meter).toHaveBeenCalledWith(ORG, USER, JOB, expect.objectContaining({ model: "m" }));
		expect(record).toEqual({ project_id: PROJECT, source_id: SOURCE, sha: SHA, outcome: "baseline", signature: ["database:postgresql"] });
		expect(d.recordRescan).toHaveBeenCalledWith(JOB, record);
		expect(d.startRescan).not.toHaveBeenCalled();
	});

	it("opens nothing when no need was gained", async () => {
		const d = deps(["cache:redis", "database:postgresql"], stack([POSTGRES]));
		expect(await advanceAfterRescan(job(), "SUCCESS", d)).toMatchObject({ outcome: "unchanged" });
		expect(d.startRescan).not.toHaveBeenCalled();
	});

	it("proposes a gained need through the writer as a re-scan, with only the component it adds", async () => {
		const d = deps(["database:postgresql"], stack([{ ...POSTGRES, name: "renamed" }, REDIS]));
		const record = await advanceAfterRescan(job(), "SUCCESS", d);
		expect(record).toMatchObject({ outcome: "proposed", render_job_id: "render-1", signature: ["cache:redis", "database:postgresql"] });
		const [actor, projectId, rows] = vi.mocked(d.startRescan).mock.calls[0] ?? [];
		expect(actor).toBe(ACTOR);
		expect(projectId).toBe(PROJECT);
		// The renamed database is NOT proposed again: only the need the previous stack lacked.
		expect(rows?.map((r) => r.component_type)).toEqual(["cache"]);
		expect(rows?.every((r) => r.op === "CREATE")).toBe(true);
	});

	it("records the writer's refusal", async () => {
		const d = deps(["database:postgresql"], stack([POSTGRES, REDIS]), {
			startRescan: vi.fn(async () => ({ ok: false as const, reason: "base_moved" as const })),
		});
		expect(await advanceAfterRescan(job(), "SUCCESS", d)).toMatchObject({ outcome: "refused", reason: "base_moved" });
	});

	it.each([
		["the project opted out", { readProject: vi.fn(async () => ({ rescanOnPush: false, placement: null })) }, "disabled"],
		["the org is on Hobby", { planAllowsRescan: vi.fn(async () => false) }, "plan_refused"],
		["the installer no longer acts", { actorFor: vi.fn(async () => null) }, "no_actor"],
	] as const)("opens nothing when %s", async (_label, over, outcome) => {
		const d = deps(["database:postgresql"], stack([POSTGRES, REDIS]), over);
		expect(await advanceAfterRescan(job(), "SUCCESS", d)).toMatchObject({ outcome });
		expect(d.startRescan).not.toHaveBeenCalled();
	});

	it("a failed scan records nothing scanned and infers nothing", async () => {
		const d = deps(["database:postgresql"], stack([POSTGRES, REDIS]));
		expect(await advanceAfterRescan(job({ execution_metadata: null }), "FAILED", d)).toMatchObject({ outcome: "scan_failed" });
		expect(d.recordScannedSha).not.toHaveBeenCalled();
		expect(d.inferStack).not.toHaveBeenCalled();
	});

	it("never throws", async () => {
		const d = deps(null, stack([]), { findSourcesByUrl: vi.fn(async () => Promise.reject(new Error("db down"))) });
		expect(await advanceAfterRescan(job(), "SUCCESS", d)).toBeNull();
	});
});

describe("advanceAfterRescan — catching up with the branch", () => {
	it("queues one re-scan of the head when the branch moved while the scan ran", async () => {
		const head = "c".repeat(40);
		const d = deps(["database:postgresql"], stack([POSTGRES]), { readHead: vi.fn(async () => head) });
		await advanceAfterRescan(job(), "SUCCESS", d);
		expect(d.queueRescan).toHaveBeenCalledWith(ACTOR, expect.objectContaining({ sourceId: SOURCE }), head);
	});

	it("queues nothing when the head is the scanned commit, one is outstanding, or the project opted out", async () => {
		const same = deps(["database:postgresql"], stack([POSTGRES]));
		await advanceAfterRescan(job(), "SUCCESS", same);
		expect(same.queueRescan).not.toHaveBeenCalled();

		const head = vi.fn(async () => "c".repeat(40));
		const busy = deps(["database:postgresql"], stack([POSTGRES]), { readHead: head, hasOutstandingRescan: vi.fn(async () => true) });
		await advanceAfterRescan(job(), "SUCCESS", busy);
		expect(busy.queueRescan).not.toHaveBeenCalled();

		const off = deps(["database:postgresql"], stack([POSTGRES]), { readHead: head, readProject: vi.fn(async () => ({ rescanOnPush: false, placement: null })) });
		await advanceAfterRescan(job(), "FAILED", off);
		expect(off.queueRescan).not.toHaveBeenCalled();
	});
});

describe("rescanRows", () => {
	it("keeps only components the stored design does not have, in sections the file has", () => {
		const rows = rescanRows(inputs(), source(), JOB, stack([POSTGRES, REDIS]), null);
		const kinds = rows.map((r) => `${r.component_type}:${String(r.payload?.name ?? "")}`);
		// `orders` exists, and the base the changeset also carries (network, DNS, registries) is not a
		// need, so it is never proposed; the cache is new.
		expect(kinds).toEqual(["cache:sessions"]);
		expect(rows.every((r) => r.op === "CREATE" && r.environment_id === null)).toBe(true);
	});
});
