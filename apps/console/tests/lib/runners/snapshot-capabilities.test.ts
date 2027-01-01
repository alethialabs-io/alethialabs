// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// #6445 — a runner is served only the config_snapshot keys it decodes. Against the fixtures the
// runner's own contract test (apps/runner/internal/agent/snapshot_capabilities_test.go) decodes: the
// strip turns `with-byo-marker.json` into exactly `without-byo-marker.json`, which a runner built
// before the marker decodes.

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
	ENVIRONMENT_TIER_RUNNER_REFUSAL,
	IAC_ENGINE_SNAPSHOT_LIVE,
	MANAGED_RUNNER_UPDATING,
	RUNNER_CAPABILITY_ENVIRONMENT_TIER,
	RUNNER_CAPABILITY_ADDON_BYO_MARKER,
	RUNNER_CAPABILITY_BYO_ADMISSION,
	RUNNER_CAPABILITY_IAC_ENGINE_SELECT,
	RUNNER_CAPABILITY_PROJECT_RESOURCE_NAME,
	RUNNER_CAPABILITY_PLACEMENT_HOST_NAMESPACES,
	RUNNER_CAPABILITY_PREVIEW_NAMESPACE_PREFIX,
	RUNNER_CAPABILITY_SERVICE_EXPOSURE,
	environmentTierQueueRefusal,
	environmentTierSnapshot,
	iacEngineSnapshot,
	ociByoAddOnIds,
	parseRunnerCapabilities,
	refusalForRunner,
	snapshotCarriesServiceExposure,
	snapshotForRunner,
} from "@/lib/runners/snapshot-capabilities";
import type { EnvironmentTierInput } from "@/lib/runners/snapshot-capabilities";

const FIXTURES = resolve(__dirname, "../../../../../packages/core/types/testdata/snapshot-capabilities");

/** One shared fixture, as the open record a stored snapshot is. */
function fixture(name: string): Record<string, unknown> {
	return z.record(z.string(), z.unknown()).parse(JSON.parse(readFileSync(resolve(FIXTURES, name), "utf8")));
}

describe("snapshotForRunner", () => {
	it("serves a runner without the capability the snapshot an old runner decodes", () => {
		expect(snapshotForRunner(fixture("with-byo-marker.json"), parseRunnerCapabilities(null))).toEqual(
			fixture("without-byo-marker.json"),
		);
	});

	it("serves a runner with the capability the snapshot unchanged", () => {
		const snapshot = fixture("with-byo-marker.json");
		const caps = parseRunnerCapabilities(` other , ${RUNNER_CAPABILITY_ADDON_BYO_MARKER}`);
		expect(snapshotForRunner(snapshot, caps)).toBe(snapshot);
	});

	it("never mutates the stored snapshot", () => {
		const snapshot = fixture("with-byo-marker.json");
		const before = JSON.stringify(snapshot);
		snapshotForRunner(snapshot, parseRunnerCapabilities(""));
		expect(JSON.stringify(snapshot)).toBe(before);
	});

	it("leaves a snapshot with no marker — and one with no add-ons — as it is", () => {
		const without = fixture("without-byo-marker.json");
		expect(snapshotForRunner(without, parseRunnerCapabilities(null))).toBe(without);
		const runnerJob = { runner_id: "r1" };
		expect(snapshotForRunner(runnerJob, parseRunnerCapabilities(null))).toBe(runnerJob);
	});

	it("matches the runner's capability name exactly", () => {
		expect(RUNNER_CAPABILITY_ADDON_BYO_MARKER).toBe("addon-byo-marker");
		expect(parseRunnerCapabilities("addon-byo-marker-v2").has(RUNNER_CAPABILITY_ADDON_BYO_MARKER)).toBe(false);
	});
});

describe("snapshotForRunner — preview_namespace_prefix (#6494)", () => {
	it("strips the key for a runner without the capability: the snapshot an old runner decodes", () => {
		for (const header of [null, "", RUNNER_CAPABILITY_ADDON_BYO_MARKER]) {
			expect(snapshotForRunner(fixture("with-preview-namespace-prefix.json"), parseRunnerCapabilities(header))).toEqual(
				fixture("without-preview-namespace-prefix.json"),
			);
		}
	});

	it("serves it to a runner with the capability unchanged", () => {
		const snapshot = fixture("with-preview-namespace-prefix.json");
		expect(snapshotForRunner(snapshot, parseRunnerCapabilities(RUNNER_CAPABILITY_PREVIEW_NAMESPACE_PREFIX))).toBe(snapshot);
	});

	it("gates each key on its own capability", () => {
		const both = { ...fixture("with-byo-marker.json"), preview_namespace_prefix: "pr" };
		const prefixOnly = snapshotForRunner(both, parseRunnerCapabilities(RUNNER_CAPABILITY_PREVIEW_NAMESPACE_PREFIX));
		expect(prefixOnly).toEqual({ ...fixture("without-byo-marker.json"), preview_namespace_prefix: "pr" });
		const markerOnly = snapshotForRunner(both, parseRunnerCapabilities(RUNNER_CAPABILITY_ADDON_BYO_MARKER));
		expect(markerOnly).toEqual(fixture("with-byo-marker.json"));
		expect(both.preview_namespace_prefix).toBe("pr");
	});

	it("matches the runner's capability name exactly", () => {
		expect(RUNNER_CAPABILITY_PREVIEW_NAMESPACE_PREFIX).toBe("preview-namespace-prefix");
	});
});

describe("snapshotForRunner — placement_host_namespaces (#6551)", () => {
	it("strips the key for a runner without the capability: the snapshot an old runner decodes", () => {
		for (const header of [null, "", `${RUNNER_CAPABILITY_ADDON_BYO_MARKER},${RUNNER_CAPABILITY_PREVIEW_NAMESPACE_PREFIX}`]) {
			expect(snapshotForRunner(fixture("with-placement-host-namespaces.json"), parseRunnerCapabilities(header))).toEqual(
				fixture("without-placement-host-namespaces.json"),
			);
		}
	});

	it("serves it to a runner with the capability unchanged — an EMPTY list included", () => {
		const capable = parseRunnerCapabilities(RUNNER_CAPABILITY_PLACEMENT_HOST_NAMESPACES);
		const snapshot = fixture("with-placement-host-namespaces.json");
		expect(snapshotForRunner(snapshot, capable)).toBe(snapshot);
		const empty = { ...fixture("without-placement-host-namespaces.json"), placement_host_namespaces: [] };
		expect(snapshotForRunner(empty, capable)).toEqual(empty);
	});

	it("matches the runner's capability name exactly", () => {
		expect(RUNNER_CAPABILITY_PLACEMENT_HOST_NAMESPACES).toBe("placement-host-namespaces");
	});
});

describe("snapshotForRunner — byo_admission (#6541)", () => {
	// The marker capability is named in every header here, so `addons[].byo` stays and only the
	// key under test can differ.
	const others = `${RUNNER_CAPABILITY_ADDON_BYO_MARKER},${RUNNER_CAPABILITY_PREVIEW_NAMESPACE_PREFIX},${RUNNER_CAPABILITY_PLACEMENT_HOST_NAMESPACES}`;

	it("strips the key for a runner without the capability: the snapshot an old runner decodes", () => {
		expect(snapshotForRunner(fixture("with-byo-admission.json"), parseRunnerCapabilities(others))).toEqual(
			fixture("without-byo-admission.json"),
		);
	});

	it("serves it to a runner with the capability unchanged", () => {
		const snapshot = fixture("with-byo-admission.json");
		expect(snapshotForRunner(snapshot, parseRunnerCapabilities(`${others},${RUNNER_CAPABILITY_BYO_ADMISSION}`))).toBe(snapshot);
	});

	it("is gated on its own capability, not on the marker's", () => {
		const served = snapshotForRunner(fixture("with-byo-admission.json"), parseRunnerCapabilities(RUNNER_CAPABILITY_BYO_ADMISSION));
		expect(served.byo_admission).toEqual({ enforce: true, deployed_charts: ["api"] });
	});

	it("matches the runner's capability name exactly", () => {
		expect(RUNNER_CAPABILITY_BYO_ADMISSION).toBe("byo-admission");
	});
});

describe("refusalForRunner", () => {
	const none = parseRunnerCapabilities(null);
	const capable = parseRunnerCapabilities(RUNNER_CAPABILITY_ADDON_BYO_MARKER);

	it("finds exactly the OCI BYO charts: marked, not git", () => {
		expect(ociByoAddOnIds(fixture("with-byo-marker.json"))).toEqual(["payments"]);
		expect(ociByoAddOnIds(fixture("without-byo-marker.json"))).toEqual([]);
	});

	it("refuses a DEPLOY with an OCI BYO chart to a runner without the capability, naming the chart and the fix", () => {
		expect(refusalForRunner("DEPLOY", fixture("with-byo-marker.json"), none)).toMatch(
			/OCI chart \(“payments”\), which needs a runner newer than runner-v0\.8\.0.*Update the runner/,
		);
	});

	it("serves it to a capable runner, and serves other job types and git-only snapshots to any runner", () => {
		expect(refusalForRunner("DEPLOY", fixture("with-byo-marker.json"), capable)).toBeNull();
		expect(refusalForRunner("PLAN", fixture("with-byo-marker.json"), none)).toBeNull();
		expect(refusalForRunner("DESTROY", fixture("with-byo-marker.json"), none)).toBeNull();
		const gitOnly = {
			addons: [{ id: "api", source: "git", byo: true }, { id: "reloader" }],
		};
		expect(refusalForRunner("DEPLOY", gitOnly, none)).toBeNull();
	});
});

describe("iac_engine (IAC-P2c, #9062)", () => {
	const none = parseRunnerCapabilities(null);
	const capable = parseRunnerCapabilities(RUNNER_CAPABILITY_IAC_ENGINE_SELECT);
	const withEngine = { project_name: "acme", iac_engine: { pin: null, last_applied: "1.13.11" } };

	it("is live since runner 0.20.0 (#9207): the default writes the key", () => {
		expect(IAC_ENGINE_SNAPSHOT_LIVE).toBe(true);
		expect(iacEngineSnapshot({ engine_pin: "1.12.13", engine_last_applied: "1.13.11" })).toEqual({
			pin: "1.12.13",
			last_applied: "1.13.11",
		});
	});

	it("leaves the key off when a caller turns it off", () => {
		expect(iacEngineSnapshot({ engine_pin: "1.12.13", engine_last_applied: "1.13.11" }, false)).toBeNull();
	});

	it("carries the pin and the ratchet, and leaves the key off an environment with neither", () => {
		expect(iacEngineSnapshot({ engine_pin: "1.12.13", engine_last_applied: "1.13.11" }, true)).toEqual({
			pin: "1.12.13",
			last_applied: "1.13.11",
		});
		expect(iacEngineSnapshot({ engine_pin: null, engine_last_applied: "1.9.0" }, true)).toEqual({
			pin: null,
			last_applied: "1.9.0",
		});
		expect(iacEngineSnapshot({ engine_pin: "1.13.11", engine_last_applied: null }, true)).toEqual({
			pin: "1.13.11",
			last_applied: null,
		});
		expect(iacEngineSnapshot({ engine_pin: null, engine_last_applied: null }, true)).toBeNull();
	});

	/**
	 * The snapshot a job freezes for `environment`, built the way the snapshot builder in
	 * app/server/actions/projects.ts builds it: the default `iacEngineSnapshot`, spread on only when set.
	 */
	function frozenSnapshot(environment: { engine_pin: string | null; engine_last_applied: string | null }) {
		const iacEngine = iacEngineSnapshot(environment);
		return { project_name: "acme", ...(iacEngine ? { iac_engine: iacEngine } : {}) };
	}

	it("live, end to end: a ratcheted environment's job is refused to an older runner and served to a 0.20.0 one", () => {
		const snapshot = frozenSnapshot({ engine_pin: null, engine_last_applied: "1.13.11" });
		expect(snapshot).toEqual({ project_name: "acme", iac_engine: { pin: null, last_applied: "1.13.11" } });

		// A runner older than 0.20.0 sends no `iac-engine-select`, or no capability header at all.
		for (const header of [null, `${RUNNER_CAPABILITY_ADDON_BYO_MARKER},${RUNNER_CAPABILITY_BYO_ADMISSION}`]) {
			const old = parseRunnerCapabilities(header);
			for (const jobType of ["PLAN", "DEPLOY", "DESTROY"]) {
				const reason = refusalForRunner(jobType, snapshot, old);
				expect(reason).toContain("Update the runner, then run the job again.");
				expect(reason).toContain(RUNNER_CAPABILITY_IAC_ENGINE_SELECT);
			}
		}

		// A 0.20.0 runner names the capability among the others and is served the key as stored.
		const current = parseRunnerCapabilities(
			`${RUNNER_CAPABILITY_ADDON_BYO_MARKER}, ${RUNNER_CAPABILITY_IAC_ENGINE_SELECT}`,
		);
		expect(refusalForRunner("PLAN", snapshot, current)).toBeNull();
		expect(snapshotForRunner(snapshot, current)).toEqual(snapshot);
	});

	it("live, end to end: a pinned environment that never applied is refused to an older runner too", () => {
		const snapshot = frozenSnapshot({ engine_pin: "1.12.13", engine_last_applied: null });
		expect(snapshot.iac_engine).toEqual({ pin: "1.12.13", last_applied: null });
		expect(refusalForRunner("PLAN", snapshot, parseRunnerCapabilities(null))).toContain("Update the runner");
	});

	it("live, end to end: an environment with neither a pin nor a ratchet freezes no key, so any runner takes it", () => {
		const snapshot = frozenSnapshot({ engine_pin: null, engine_last_applied: null });
		expect(snapshot).toEqual({ project_name: "acme" });
		expect(refusalForRunner("PLAN", snapshot, parseRunnerCapabilities(null))).toBeNull();
	});

	it("refuses, for every job type, a snapshot carrying it to a runner that cannot choose its engine", () => {
		for (const jobType of ["PLAN", "DEPLOY", "DESTROY", "DETECT_DRIFT", "STATE_SURGERY"]) {
			const reason = refusalForRunner(jobType, withEngine, none);
			expect(reason).toContain(RUNNER_CAPABILITY_IAC_ENGINE_SELECT);
			expect(reason).toContain("Update the runner");
			expect(refusalForRunner(jobType, withEngine, capable)).toBeNull();
		}
	});

	it("is never stripped: a capable or incapable runner is served the key as stored", () => {
		expect(snapshotForRunner(withEngine, capable)).toBe(withEngine);
		expect(snapshotForRunner(withEngine, none)).toEqual(withEngine);
	});

	it("does not stand in for the BYO marker: a capable engine runner is still refused an OCI BYO DEPLOY", () => {
		const both = {
			...withEngine,
			addons: [{ id: "payments", source: "helm", byo: true }],
		};
		expect(refusalForRunner("DEPLOY", both, capable)).toContain(RUNNER_CAPABILITY_ADDON_BYO_MARKER);
		expect(
			refusalForRunner("DEPLOY", both, new Set([RUNNER_CAPABILITY_IAC_ENGINE_SELECT, RUNNER_CAPABILITY_ADDON_BYO_MARKER])),
		).toBeNull();
	});
});

describe("resource_name: required of a runner, never stripped", () => {
	const fresh = fixture("with-project-resource-name.json");
	const older = fixture("without-project-resource-name.json");
	const capable = parseRunnerCapabilities(RUNNER_CAPABILITY_PROJECT_RESOURCE_NAME);

	it("refuses a new project's job, of every type, to a runner without the capability, saying to update it", () => {
		for (const header of [null, `${RUNNER_CAPABILITY_ADDON_BYO_MARKER},${RUNNER_CAPABILITY_IAC_ENGINE_SELECT}`]) {
			for (const jobType of ["PLAN", "DEPLOY", "DESTROY", "DETECT_DRIFT"]) {
				const reason = refusalForRunner(jobType, fresh, parseRunnerCapabilities(header));
				expect(reason).toContain(RUNNER_CAPABILITY_PROJECT_RESOURCE_NAME);
				expect(reason).toContain("Update the runner, then run the job again.");
			}
		}
	});

	it("serves it as stored to a runner with the capability, and never strips it for one without", () => {
		expect(refusalForRunner("DEPLOY", fresh, capable)).toBeNull();
		expect(snapshotForRunner(fresh, capable)).toBe(fresh);
		expect(snapshotForRunner(fresh, parseRunnerCapabilities(null))).toEqual(fresh);
	});

	it("serves an older project's job, which carries no key, to any runner", () => {
		expect("resource_name" in older).toBe(false);
		expect(refusalForRunner("DEPLOY", older, parseRunnerCapabilities(null))).toBeNull();
	});

	// On Alethia's managed pool the person cannot update the runner, so they are not told to.
	it("tells a managed-pool customer to run the job again, never to update a runner", () => {
		const reason = refusalForRunner("DEPLOY", fresh, parseRunnerCapabilities(null), "managed");
		expect(reason).toBe(MANAGED_RUNNER_UPDATING);
		expect(reason).not.toContain("Update the runner");
		expect(refusalForRunner("DEPLOY", fresh, parseRunnerCapabilities(null), "self")).toContain("Update the runner");
		expect(refusalForRunner("DEPLOY", fresh, capable, "managed")).toBeNull();
	});
});

describe("services[].public / hostname (#10685): required of a runner, never stripped", () => {
	const fresh = fixture("with-service-exposure.json");
	const older = fixture("without-service-exposure.json");
	const capable = parseRunnerCapabilities(RUNNER_CAPABILITY_SERVICE_EXPOSURE);

	it("refuses, for every job type, a snapshot carrying either key to a runner without the capability", () => {
		for (const header of [null, `${RUNNER_CAPABILITY_IAC_ENGINE_SELECT},${RUNNER_CAPABILITY_PROJECT_RESOURCE_NAME}`]) {
			for (const jobType of ["PLAN", "DEPLOY", "DESTROY", "DETECT_DRIFT"]) {
				const reason = refusalForRunner(jobType, fresh, parseRunnerCapabilities(header));
				expect(reason).toContain(RUNNER_CAPABILITY_SERVICE_EXPOSURE);
				expect(reason).toContain("Update the runner, then run the job again.");
			}
		}
	});

	it("reads each key on its own, an explicit false included", () => {
		expect(snapshotCarriesServiceExposure({ services: [{ name: "a", public: false }] })).toBe(true);
		expect(snapshotCarriesServiceExposure({ services: [{ name: "a", hostname: "x" }] })).toBe(true);
		expect(snapshotCarriesServiceExposure({ services: [{ name: "a" }, null, 3, ["public"]] })).toBe(false);
		expect(snapshotCarriesServiceExposure({ services: { public: true } })).toBe(false);
		expect(snapshotCarriesServiceExposure({})).toBe(false);
	});

	it("never strips: a snapshot is served as stored, and only a capable runner may take it", () => {
		expect(refusalForRunner("DEPLOY", fresh, capable)).toBeNull();
		expect(snapshotForRunner(fresh, capable)).toBe(fresh);
		expect(snapshotForRunner(fresh, parseRunnerCapabilities(null))).toEqual(fresh);
	});

	it("serves a snapshot without the keys — an unchanged design — to any runner", () => {
		expect(snapshotCarriesServiceExposure(older)).toBe(false);
		expect(refusalForRunner("DEPLOY", older, parseRunnerCapabilities(null))).toBeNull();
	});

	it("tells a managed-pool customer to run the job again, never to update a runner", () => {
		expect(refusalForRunner("DEPLOY", fresh, parseRunnerCapabilities(null), "managed")).toBe(MANAGED_RUNNER_UPDATING);
	});
});

// #10725: a NEW Hetzner production environment gets three control-plane nodes, which needs a runner that
// reads `environment_tier`. Nothing that works today may stop working: an existing cluster's jobs carry
// no key, and a new production cluster is refused, with a sentence, before it is queued.
describe("environment_tier: only for a new Hetzner production environment, required of a runner", () => {
	const fresh = fixture("with-environment-tier.json");
	const existing = fixture("without-environment-tier.json");
	const oldRunner = parseRunnerCapabilities(
		`${RUNNER_CAPABILITY_ADDON_BYO_MARKER},${RUNNER_CAPABILITY_IAC_ENGINE_SELECT},${RUNNER_CAPABILITY_PROJECT_RESOURCE_NAME}`,
	);
	const newRunner = parseRunnerCapabilities(`${RUNNER_CAPABILITY_PROJECT_RESOURCE_NAME},${RUNNER_CAPABILITY_ENVIRONMENT_TIER}`);
	const base: EnvironmentTierInput = { provider: "hetzner", stage: "production", status: "DRAFT", lastDeployedAt: null, jobKind: "deploy" };

	const JOB_KINDS: EnvironmentTierInput["jobKind"][] = ["plan", "deploy", "destroy", "drift"];
	/** The snapshot buildConfigSnapshot freezes: the key spread in only when there is a tier, as there. */
	const frozen = (tier: "production" | null) => ({ ...existing, ...(tier ? { environment_tier: tier } : {}) });

	// Proof 1: old runner + existing cluster = the same snapshot bytes as before the key existed.
	it("leaves the key off every existing cluster's job, so an old runner is served the same bytes as before", () => {
		const deployed = new Date("2026-12-01T00:00:00.000Z");
		for (const status of ["ACTIVE", "FAILED", "PROVISIONING", "QUEUED", "DESTROYING"]) {
			for (const jobKind of JOB_KINDS) {
				const tier = environmentTierSnapshot({ ...base, status, lastDeployedAt: deployed, jobKind });
				expect(tier).toBeNull();
				expect(JSON.stringify(frozen(tier))).toBe(JSON.stringify(existing));
			}
		}
		expect("environment_tier" in existing).toBe(false);
		expect(refusalForRunner("DEPLOY", existing, parseRunnerCapabilities(null))).toBeNull();
		expect(snapshotForRunner(existing, parseRunnerCapabilities(null))).toBe(existing);
	});

	it("leaves the key off every other cloud and tier, and off a destroy or a drift scan", () => {
		expect(environmentTierSnapshot({ ...base, provider: "aws" })).toBeNull();
		for (const stage of ["development", "staging"]) expect(environmentTierSnapshot({ ...base, stage })).toBeNull();
		expect(environmentTierSnapshot({ ...base, jobKind: "destroy" })).toBeNull();
		expect(environmentTierSnapshot({ ...base, jobKind: "drift" })).toBeNull();
	});

	it("sets it for a plan or deploy of a Hetzner production environment with no cluster to keep", () => {
		expect(environmentTierSnapshot(base)).toBe("production");
		expect(environmentTierSnapshot({ ...base, jobKind: "plan" })).toBe("production");
		expect(environmentTierSnapshot({ ...base, status: "DESTROYED", lastDeployedAt: "2026-11-01T00:00:00.000Z" })).toBe(
			"production",
		);
		expect(JSON.stringify(frozen("production"))).toBe(JSON.stringify(fresh));
	});

	// Proof 2: old runner + new production cluster = refused with the sentence, before anything is queued.
	it("refuses to queue a new production cluster when every live runner is old, naming the runner update", () => {
		const none = { selfCapable: 0, selfIncapable: 0, managedCapable: 0, managedIncapable: 0 };
		expect(environmentTierQueueRefusal({ ...none, selfIncapable: 2 })).toBe(ENVIRONMENT_TIER_RUNNER_REFUSAL);
		expect(ENVIRONMENT_TIER_RUNNER_REFUSAL).toContain("Update the runner, then run the job again.");
		expect(ENVIRONMENT_TIER_RUNNER_REFUSAL).toContain(RUNNER_CAPABILITY_ENVIRONMENT_TIER);
		expect(environmentTierQueueRefusal({ ...none, managedIncapable: 1 })).toBe(MANAGED_RUNNER_UPDATING);
		// A capable runner anywhere in the pool takes it (claim_next_job skips it for the old ones).
		expect(environmentTierQueueRefusal({ ...none, selfIncapable: 1, managedCapable: 1 })).toBeNull();
		// No live runner at all: it queues and waits like any job; the claim refuses an old runner.
		expect(environmentTierQueueRefusal(none)).toBeNull();
		// At claim, the same rule: never served, never stripped.
		expect(refusalForRunner("DEPLOY", fresh, oldRunner)).toBe(ENVIRONMENT_TIER_RUNNER_REFUSAL);
		expect(refusalForRunner("PLAN", fresh, oldRunner, "managed")).toBe(MANAGED_RUNNER_UPDATING);
		expect(snapshotForRunner(fresh, oldRunner)).toEqual(fresh);
	});

	// Proof 3 (console half): new runner + new production cluster = queued and served with the key, which
	// the runner reads as three control-plane nodes (Go: TestSnapshotContract_ThisRunnerReadsTheEnvironmentTier,
	// TestHetznerControlPlane_DefaultsByTier).
	it("queues and serves a new production cluster to a runner that reads the tier", () => {
		expect(environmentTierQueueRefusal({ selfCapable: 1, selfIncapable: 0, managedCapable: 0, managedIncapable: 0 })).toBeNull();
		expect(refusalForRunner("DEPLOY", fresh, newRunner)).toBeNull();
		expect(snapshotForRunner(fresh, newRunner)).toBe(fresh);
	});
});
