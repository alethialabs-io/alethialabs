// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// #10669: the version shown is the version running. The fixture is written by the Go reader
// (packages/core/upgrade/readback/readback_test.go TestWireFixture), one Result per cloud, so these
// tests also lock the wire shape across the two languages.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	clusterVersionFields,
	clusterVersionView,
	daysUntil,
	parseVersionReadback,
	pickReadbacks,
	readbackFromProbeDetail,
	supportWarning,
	type VersionReadback,
} from "@/lib/clusters/version-readback";

const FIXTURE = join(__dirname, "../../../../../packages/core/upgrade/readback/testdata/results.json");
const raw: unknown = JSON.parse(readFileSync(FIXTURE, "utf8"));
const NOW = new Date("2026-12-31T12:00:00Z");

/** One fixture entry, parsed with the console schema; fails the test if the schema refuses it. */
function fixture(key: string): VersionReadback {
	if (typeof raw !== "object" || raw === null || !(key in raw)) throw new Error(`no fixture ${key}`);
	const entry: unknown = Object.entries(raw).find(([k]) => k === key)?.[1];
	const rb = parseVersionReadback(entry);
	if (!rb) throw new Error(`console schema refused the Go fixture ${key}`);
	return rb;
}

/** A view of one read-back as the latest (and, when read, last successful) one. */
function viewOf(rb: VersionReadback, designed: string | null) {
	return clusterVersionView({
		designedVersion: designed,
		readbacks: { latest: rb, lastRead: rb.state === "read" ? rb : null },
		now: NOW,
	});
}

describe("the Go fixture parses with the console schema", () => {
	it.each(["aws_drift_ahead", "azure_patch_drift_table", "gcp_support_unknown", "hetzner_not_read", "hetzner_read"])(
		"%s",
		(key) => {
			expect(fixture(key).provider).toBe(key.split("_")[0]);
		},
	);
});

describe("per cloud", () => {
	it("aws: a version AWS moved itself is drift, and the running version is shown, not the designed one", () => {
		const v = viewOf(fixture("aws_drift_ahead"), "1.32");
		expect(v.state).toBe("read");
		if (v.state !== "read") return;
		expect(v.running).toBe("1.33");
		expect(v.designed).toBe("1.32");
		expect(v.drift).toEqual({ status: "ahead", level: "minor" });
		expect(v.nodePools).toEqual([{ name: "batch", version: "1.32" }]);
		expect(v.support?.source).toBe("provider_api");
		expect(v.support?.end).toBe("2027-02-15");
		expect(v.support?.daysLeft).toBe(46);
		expect(v.support?.warning).toBe("within_60_days");
	});

	it("azure: a patch the patch channel applied is drift, and the dated table's as-of is surfaced", () => {
		const v = viewOf(fixture("azure_patch_drift_table"), "1.35.1");
		if (v.state !== "read") throw new Error("expected read");
		expect(v.running).toBe("1.35.4");
		expect(v.drift).toEqual({ status: "ahead", level: "patch" });
		expect(v.support?.source).toBe("dated_table");
		expect(v.support?.asOf).toBe("2026-12-31");
		expect(v.support?.sourceUrl).toContain("learn.microsoft.com");
		const f = clusterVersionFields(v);
		expect(f.support_as_of).toBe("2026-12-31");
		expect(f.version_drift).toBe("ahead");
	});

	it("gcp: a support date the cloud did not give is absent with a reason, never invented", () => {
		const v = viewOf(fixture("gcp_support_unknown"), "1.34");
		if (v.state !== "read") throw new Error("expected read");
		expect(v.running).toBe("1.34.2-gke.1");
		expect(v.drift.status).toBe("none");
		expect(v.support).toBeNull();
		expect(v.supportUnknown).toContain("403");
		const f = clusterVersionFields(v);
		expect(f.support_end).toBeNull();
		expect(f.version_note).toContain("403");
	});

	it("hetzner: read from the cluster's own API, Talos version carried, upstream end of life", () => {
		const v = viewOf(fixture("hetzner_read"), "1.35.6");
		if (v.state !== "read") throw new Error("expected read");
		expect(v.running).toBe("1.35.6");
		expect(v.platformVersion).toBe("v1.13.6");
		expect(v.support?.plan).toBe("upstream");
		expect(v.nodePools).toEqual([{ name: "w-2", version: "1.34.9" }]);
	});

	it("hetzner unreachable: not read, with when it was last read — never the designed version as running", () => {
		const failed = fixture("hetzner_not_read");
		const earlier = { ...fixture("hetzner_read"), readAt: "2026-12-30T08:00:00Z" };
		const v = clusterVersionView({ designedVersion: "1.35.6", readbacks: { latest: failed, lastRead: earlier }, now: NOW });
		expect(v.state).toBe("not_read");
		if (v.state !== "not_read") return;
		expect(v.lastReadAt).toBe("2026-12-30T08:00:00Z");
		expect(v.attemptedAt).toBe("2026-12-31T12:00:00Z");
		expect(v.reason).toContain("timeout");
		const f = clusterVersionFields(v);
		expect(f.version_running).toBeNull();
		expect(f.version_designed).toBe("1.35.6");
		expect(f.version_drift).toBe("unknown");
	});
});

describe("never read", () => {
	it("no read-back at all is not_read with no last-read time, and the designed version stays designed", () => {
		const v = clusterVersionView({ designedVersion: "1.34", readbacks: { latest: null, lastRead: null }, now: NOW });
		expect(v).toMatchObject({ state: "not_read", designed: "1.34", lastReadAt: null, attemptedAt: null });
		expect(clusterVersionFields(v).version_running).toBeNull();
	});

	it("a malformed or empty read-back is treated as never read", () => {
		expect(parseVersionReadback({ state: "read", provider: "aws", readAt: "x", drift: { status: "none" } })).toBeNull();
		expect(parseVersionReadback("1.33")).toBeNull();
		expect(parseVersionReadback(null)).toBeNull();
	});
});

describe("probe details", () => {
	it("reads versionReadback off a probe detail, and picks the latest plus the last successful", () => {
		const read = fixture("hetzner_read");
		const failed = fixture("hetzner_not_read");
		expect(readbackFromProbeDetail({ serverVersion: "v1.35.6" })).toBeNull();
		expect(readbackFromProbeDetail({ versionReadback: read })?.state).toBe("read");
		const pair = pickReadbacks([{ versionReadback: failed }, { serverVersion: "x" }, { versionReadback: read }]);
		expect(pair.latest?.state).toBe("not_read");
		expect(pair.lastRead?.state).toBe("read");
		expect(pickReadbacks([])).toEqual({ latest: null, lastRead: null });
	});
});

describe("support warnings", () => {
	it("warns at 60 and 30 days, and says when support has ended", () => {
		expect(supportWarning(61)).toBe("none");
		expect(supportWarning(60)).toBe("within_60_days");
		expect(supportWarning(31)).toBe("within_60_days");
		expect(supportWarning(30)).toBe("within_30_days");
		expect(supportWarning(0)).toBe("within_30_days");
		expect(supportWarning(-1)).toBe("ended");
	});

	it("counts calendar days in UTC and refuses a non-date", () => {
		expect(daysUntil("2027-01-01", NOW)).toBe(1);
		expect(daysUntil("2026-12-31", NOW)).toBe(0);
		expect(daysUntil("soon", NOW)).toBeNull();
	});
});
