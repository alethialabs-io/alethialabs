// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// #10665 (A-65, STD-07 E1/E3): the event catalogue. It parses; every PDP permission is catalogued (read
// from the real registry, not the census's parse of it); the legacy naming rule and the fold rule hold;
// the closed sets agree across the TypeScript, the census and the migration; and the census itself
// passes on this tree and fails on planted defects.

import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { catalogueEntry, EVENT_CATALOGUE, eventIdOf, isFoldable, legacyEventId } from "@/lib/events/catalogue";
import { ACTOR_KINDS, EVENT_VIA } from "@/lib/events/kinds";
import { PERMISSIONS } from "@/lib/authz/registry";
import * as census from "../../../../../scripts/beta-checks/event-catalogue.mjs";

const ROOT = join(__dirname, "../../../../..");
const READ_ONLY = ["view", "view_activity", "view_alerts"];

describe("the catalogue", () => {
	it("parses, and is not empty", () => {
		expect(EVENT_CATALOGUE.size).toBeGreaterThan(100);
	});

	it("lists every PDP permission, a read as denied-only", () => {
		const missing = PERMISSIONS.filter((p) => !catalogueEntry(legacyEventId(p.action, p.resource))).map((p) => p.key);
		const wrongDenied = PERMISSIONS.filter(
			(p) => (catalogueEntry(legacyEventId(p.action, p.resource))?.denied_only === true) !== READ_ONLY.includes(p.action),
		).map((p) => p.key);
		expect(missing).toEqual([]);
		expect(wrongDenied).toEqual([]);
	});

	it("names the contract's events (A-34) with an environment", () => {
		const named = ["deploy.requested", "deploy.succeeded", "drift.checked", "environment.created", "approval.approved", "plan.queued"];
		expect(named.filter((id) => !catalogueEntry(id))).toEqual([]);
		expect(catalogueEntry("deploy.requested")?.environment).toBe("required");
	});

	it("points each legacy name at a catalogued replacement", () => {
		const dangling = [...EVENT_CATALOGUE].filter(([, e]) => e.replaced_by !== undefined && !catalogueEntry(e.replaced_by)).map(([id]) => id);
		expect(dangling).toEqual([]);
	});
});

describe("eventIdOf", () => {
	it("prefers the event column, else names the action on its resource, else the dotted action itself", () => {
		expect(eventIdOf({ event: "deploy.requested", action: "deploy", resource_type: "project" })).toBe("deploy.requested");
		expect(eventIdOf({ event: null, action: "deploy", resource_type: "project" })).toBe("project.deploy");
		expect(eventIdOf({ event: null, action: "verify_exception.created", resource_type: "job" })).toBe("verify_exception.created");
	});
});

describe("isFoldable (R-36 Q4)", () => {
	it("folds a routine check, never a refusal, never an event that is not routine", () => {
		expect(isFoldable({ event: "drift.checked", action: "x", resource_type: "y", decision: true })).toBe(true);
		expect(isFoldable({ event: "drift.checked", action: "x", resource_type: "y", decision: false })).toBe(false);
		expect(isFoldable({ event: "drift.found", action: "x", resource_type: "y", decision: true })).toBe(false);
		expect(isFoldable({ event: "no.such_event", action: "x", resource_type: "y", decision: true })).toBe(false);
	});
});

describe("the closed sets agree everywhere they are written", () => {
	it("the census holds the same kinds and surfaces", () => {
		expect(census.ACTOR_KINDS).toEqual([...ACTOR_KINDS]);
		expect(census.EVENT_VIA).toEqual([...EVENT_VIA]);
	});

	it("the migration's CHECK constraints hold the same kinds and surfaces", () => {
		const dir = join(ROOT, "apps/console/lib/db/migrations");
		const sql = readdirSync(dir)
			.filter((f) => f.endsWith(".sql"))
			.map((f) => readFileSync(join(dir, f), "utf8"))
			.join("\n");
		const list = (name: string): string[] => {
			const m = new RegExp(`"${name}" CHECK \\([^)]*IN \\(([^)]*)\\)`).exec(sql);
			if (!m?.[1]) throw new Error(`no CHECK ${name}`);
			return [...m[1].matchAll(/'([a-z_]+)'/g)].map((x) => x[1] ?? "");
		};
		expect(list("authz_activity_actor_kind")).toEqual([...ACTOR_KINDS]);
		expect(list("authz_activity_via")).toEqual([...EVENT_VIA]);
	});
});

describe("the census (scripts/beta-checks/event-catalogue.mjs)", () => {
	it("passes on this tree", () => {
		const out = census.runCensus(ROOT);
		expect(out.findings).toEqual([]);
		expect(out.sites).toBeGreaterThanOrEqual(60);
	});

	it("can fail in each direction (its own self-test)", () => {
		expect(census.selfTest()).toBe(0);
	});
});
