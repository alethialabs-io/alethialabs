// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// #8143: after a gift or an Enterprise contract ends, which job types the org may ALWAYS claim is one
// SQL function, programmables.sql `lapse_exempt_job_type`. This file is the decision table for every
// job type the schema declares: a type added to `provision_job_type` fails here until someone writes
// down whether a lapsed org may always run it. The behaviour against a real database is
// tests/integration/claim-lapsed-org.test.ts; this pins the classification and the shape of the rule,
// which no Postgres-free test can execute.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { type ProvisionJobType, provisionJobType } from "@/lib/db/schema/enums";

const SQL = readFileSync(fileURLToPath(new URL("../../../lib/db/programmables.sql", import.meta.url)), "utf8");
const ROUTE = readFileSync(fileURLToPath(new URL("../../../app/api/jobs/claim/route.ts", import.meta.url)), "utf8");

/** The body of `CREATE OR REPLACE FUNCTION public.<name>(`, up to its closing `$$;`. */
function functionBody(name: string): string {
	const start = SQL.indexOf(`CREATE OR REPLACE FUNCTION public.${name}(`);
	expect(start, `${name} is defined`).toBeGreaterThanOrEqual(0);
	const open = SQL.indexOf("$$", start);
	const close = SQL.indexOf("$$;", open + 2);
	return SQL.slice(open + 2, close);
}

/**
 * The decision for every job type:
 * - `teardown` = teardown or state repair: always claimable and never waits, not even for a cap;
 * - `readonly` = only reads or reports: always claimable past the plan cap, held to its own cap (#8153);
 * - `hobby` = it changes or builds infrastructure, so it follows Hobby's limits.
 */
const DECISION: Record<ProvisionJobType, "teardown" | "readonly" | "hobby"> = {
	DESTROY: "teardown",
	DESTROY_RUNNER: "teardown",
	STATE_SURGERY: "teardown",
	PLAN: "readonly",
	DETECT_DRIFT: "readonly",
	AUDIT: "readonly",
	PROBE_CLUSTER: "readonly",
	MINT_KUBECONFIG: "readonly",
	IAC_SCAN: "readonly",
	DEPLOY: "hobby",
	BUILD: "hobby",
	DEPLOY_RUNNER: "hobby",
	UPDATE_RUNNER: "hobby",
	ANALYZE_REPO: "hobby",
	CHART_SCAN: "hobby",
	DESIGN_FILE: "hobby",
};

/** The job types a SQL classifier function names. */
function namedIn(fn: string): Set<string> {
	return new Set([...functionBody(fn).matchAll(/'([A-Z_]+)'/g)].map((m) => m[1]));
}

describe("lapse_exempt_job_type — one decision per job type", () => {
	const exempt = namedIn("lapse_exempt_job_type");
	const teardown = namedIn("lapse_teardown_job_type");

	it("covers every job type the schema declares, and nothing else", () => {
		expect(Object.keys(DECISION).sort()).toEqual([...provisionJobType.enumValues].sort());
		for (const name of exempt) expect(provisionJobType.enumValues).toContain(name);
		// Teardown is a subset of the exempt types.
		for (const name of teardown) expect(exempt.has(name)).toBe(true);
	});

	for (const type of provisionJobType.enumValues) {
		const decision = DECISION[type];
		it(`${type}: ${decision}`, () => {
			expect(exempt.has(type)).toBe(decision !== "hobby");
			expect(teardown.has(type)).toBe(decision === "teardown");
		});
	}
});

describe("the lapsed-org rule lives in claim_next_job alone", () => {
	it("gives the org's own runners a 14-day wind-down", () => {
		expect(functionBody("lapse_wind_down")).toMatch(/interval '14 days'/);
	});

	it("caps a lapsed org's read-only jobs at 4 in flight, named once", () => {
		expect(functionBody("lapse_readonly_concurrency").trim()).toBe("SELECT 4;");
	});

	it("holds non-exempt work to Hobby's concurrency and refuses it on own runners only past the wind-down", () => {
		const verdict = functionBody("lapsed_claim_verdict");
		// Teardown is decided before any lookup, and never waits.
		expect(verdict.indexOf("lapse_teardown_job_type")).toBeLessThan(verdict.indexOf("org_lapsed_since"));
		// Read-only exempt jobs are held to their own cap.
		expect(verdict).toMatch(/>= public\.lapse_readonly_concurrency\(\) THEN\s+RETURN 'wait'/);
		expect(verdict).toMatch(/p_operator = 'self' AND now\(\) >= v_since \+ public\.lapse_wind_down\(\) THEN RETURN 'refuse'/);
		expect(verdict).toMatch(/org_inflight\(p_org_id\) >= public\.plan_max_concurrency\('community'::public\.billing_plan\)/);
	});

	it("re-decides a capped claim under the per-org advisory lock", () => {
		const claim = functionBody("claim_next_job");
		// Every lapsed-org claim but teardown goes through the lock, read-only ones included.
		expect(claim).toMatch(/NOT public\.lapse_teardown_job_type\(v_type\) AND public\.org_gift_lapsed\(v_org\)/);
		const lock = claim.indexOf("PERFORM public.claim_admission_lock(v_org)");
		expect(lock).toBeGreaterThan(0);
		expect(claim.indexOf("v_verdict := public.lapsed_claim_verdict(v_org, v_type, v_operator)")).toBeGreaterThan(lock);
		expect(functionBody("claim_admission_lock")).toMatch(/pg_advisory_xact_lock/);
	});

	it("lets the managed pool's cap through for a lapsed org's exempt job", () => {
		expect(functionBody("managed_cap_admits")).toMatch(
			/public\.lapse_exempt_job_type\(p_type\) AND public\.org_gift_lapsed\(p_org_id\)/,
		);
	});

	it("drops the old cap and the route's own block", () => {
		expect(SQL).not.toMatch(/CREATE OR REPLACE FUNCTION public\.org_over_lapsed_cap/);
		expect(SQL).toMatch(/DROP FUNCTION IF EXISTS public\.org_over_lapsed_cap\(uuid\)/);
		expect(ROUTE).not.toMatch(/isGiftLapsedOrg/);
	});
});
