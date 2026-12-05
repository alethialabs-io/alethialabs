// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Every alert event and activity action the identity features write has an alert-catalog entry
// (lib/alerts/catalog.ts) and an activity-feed label (components/settings/activity/humanize-event.ts),
// so no rule is left unable to select one and no feed row reads as a raw action (EDN-S4e, #8740).
//
// The names are enumerated by ./identity-catalog-census.ts over the source, not listed here; its header
// states what it reads and what it cannot see. The instrument is tested first, on fixtures, so a census
// that finds nothing cannot pass as a census that found everything labelled.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { describe, expect, it } from "vitest";
import { describeEvent, hasFeedLabel } from "@/components/settings/activity/humanize-event";
import { ALL_EVENTS } from "@/lib/alerts/catalog";
import {
	BOUNDARY_DIRS,
	BOUNDARY_FILES,
	gapsOf,
	type SourceLoader,
	takeIdentityEmitCensus,
} from "./identity-catalog-census";

/** The repository root (this file is apps/console/tests/lib/alerts/…). */
const REPO = resolve(__dirname, "../../../../..");

/** Reads a repo-relative path from disk, or null. */
const diskLoader: SourceLoader = (path) => {
	try {
		return readFileSync(join(REPO, path), "utf8");
	} catch {
		return null;
	}
};

/** Every `.ts`/`.tsx` module under the absolute directory `dir`, as repo-relative paths. */
function modulesUnder(dir: string): string[] {
	const out: string[] = [];
	for (const name of readdirSync(dir)) {
		const path = join(dir, name);
		if (statSync(path).isDirectory()) out.push(...modulesUnder(path));
		else if (/\.tsx?$/.test(name) && !name.endsWith(".d.ts")) out.push(relative(REPO, path).split(sep).join("/"));
	}
	return out;
}

/** The boundary, expanded to module paths. */
function boundaryModules(): string[] {
	return [...BOUNDARY_DIRS.flatMap((dir) => modulesUnder(resolve(REPO, dir))), ...BOUNDARY_FILES];
}

const CATALOG_KEYS: ReadonlySet<string> = new Set(ALL_EVENTS.map((e) => e.key));

/** An in-memory loader over fixture modules. */
function fixtures(files: Record<string, string>): SourceLoader {
	return (path) => (Object.hasOwn(files, path) ? files[path] : null);
}

describe("the identity emit census (the instrument)", () => {
	const files = {
		"ee/src/x/consts.ts": `export const BYPASS = "sso_owner_bypass";\nexport const EVENT = "system.sso.owner_bypass";`,
		"ee/src/x/a.ts": [
			`import { BYPASS, EVENT } from "./consts";`,
			`const ACTIONS = { on: "sso_enforcement_on", off: "sso_enforcement_off" } as const;`,
			`const RESOURCE = "org";`,
			`export function f(deps: Deps, which: "on" | "off", flag: boolean) {`,
			`  deps.recordActivity(a, BYPASS, { type: "session", id });`,
			`  deps.emitAlertEvent(org, EVENT, {});`,
			`  recordActivity(a, ACTIONS[which], { type: RESOURCE, id });`,
			`  emitAlertEventSafe(org, flag ? "system.sso.enforcement_on" : "system.sso.enforcement_off", {});`,
			`  recordStreamEvent(db, { action: "audit_stream.gap", orgId }, sys);`,
			`}`,
			`export const fwd = (actor, action, resource) => ctx.core.recordActivity(actor, action, resource);`,
		].join("\n"),
	};

	it("names every emit through literals, imported and local consts, object members and both arms of ?:", () => {
		const c = takeIdentityEmitCensus(["ee/src/x/a.ts"], fixtures(files));
		expect(c.alerts.map((a) => a.key).sort()).toEqual([
			"system.sso.enforcement_off",
			"system.sso.enforcement_on",
			"system.sso.owner_bypass",
		]);
		expect(c.activity.map((w) => `${w.action}@${w.resourceType}`).sort()).toEqual([
			"audit_stream.gap@audit_stream_destination",
			"sso_enforcement_off@org",
			"sso_enforcement_on@org",
			"sso_owner_bypass@session",
		]);
		expect(c.forwarders).toEqual(["ee/src/x/a.ts:11"]);
		expect(c.unresolved).toEqual([]);
		expect(c.rawWrites).toEqual([]);
	});

	it("reports an argument it cannot name instead of skipping it", () => {
		const c = takeIdentityEmitCensus(
			["m.ts"],
			fixtures({ "m.ts": "emitAlertEvent(org, `system.sso.${kind}`, {});\nrecordActivity(a, pick(), { type: 'org' });" }),
		);
		expect(c.unresolved.map((u) => u.site)).toEqual(["m.ts:1", "m.ts:2"]);
	});

	it("reports an activity-log write that goes around the recorders", () => {
		const c = takeIdentityEmitCensus(
			["m.ts"],
			fixtures({
				"m.ts": [
					"export async function recordStreamEvent(db) { await db.execute(sql`insert into authz_activity_log (a) values (${1})`); }",
					"export async function sneak(db) { await db.execute(sql`INSERT INTO authz_activity_log (a) values (${1})`); }",
					"export async function sneak2(db) { await db.insert(authzActivityLog).values({}); }",
				].join("\n"),
			}),
		);
		expect(c.rawWrites).toEqual(["m.ts:2", "m.ts:3"]);
	});

	it("does not read test modules", () => {
		const c = takeIdentityEmitCensus(["m.test.ts"], fixtures({ "m.test.ts": `emitAlertEvent(o, "x.y", {});` }));
		expect(c.modules).toEqual([]);
		expect(c.alerts).toEqual([]);
	});

	it("fails the gap check when one catalog entry or one label is removed (mutation)", () => {
		const c = takeIdentityEmitCensus(["ee/src/x/a.ts"], fixtures(files));
		expect(gapsOf(c, CATALOG_KEYS, hasFeedLabel)).toEqual({ alertsWithoutEntry: [], activityWithoutLabel: [] });

		const withoutBypass = new Set([...CATALOG_KEYS].filter((k) => k !== "system.sso.owner_bypass"));
		expect(gapsOf(c, withoutBypass, hasFeedLabel).alertsWithoutEntry.map((a) => a.key)).toEqual([
			"system.sso.owner_bypass",
		]);

		const withoutGap = (action: string, type: string) => action !== "audit_stream.gap" && hasFeedLabel(action, type);
		expect(gapsOf(c, CATALOG_KEYS, withoutGap).activityWithoutLabel.map((w) => w.action)).toEqual([
			"audit_stream.gap",
		]);
	});
});

describe("the identity features' alert events and activity actions", () => {
	const census = takeIdentityEmitCensus(boundaryModules(), diskLoader);

	it("reads every module in the boundary, and finds the writes it was built for", () => {
		// A boundary that resolves to nothing, or a census that names nothing, must not pass as clean.
		const unread = [
			...BOUNDARY_DIRS.filter((dir) => !census.modules.some((m) => m.startsWith(`${dir}/`))),
			...BOUNDARY_FILES.filter((file) => !census.modules.includes(file)),
		];
		expect(unread).toEqual([]);
		const keys = new Set(census.alerts.map((a) => a.key));
		const expectedKeys = [
			"system.sso.owner_bypass",
			"system.sso.enforcement_on",
			"system.sso.enforcement_off",
			"system.audit_stream.state_changed",
		];
		expect(expectedKeys.filter((k) => !keys.has(k))).toEqual([]);
		const actions = new Set(census.activity.map((w) => w.action));
		const expectedActions = [
			"sso_owner_bypass",
			"sso_enforcement_on",
			"sso_enforcement_off",
			"sso_group_claim_missing",
			"audit_stream.state_changed",
			"audit_stream.gap",
		];
		expect(expectedActions.filter((a) => !actions.has(a))).toEqual([]);
	});

	it("names every argument, and no write goes around the recorders", () => {
		expect(census.unresolved).toEqual([]);
		expect(census.rawWrites).toEqual([]);
		// The one forwarder: the group-mapping plugin hands core's recordActivity to its claim listener.
		expect(census.forwarders.map((s) => s.replace(/:\d+$/, ""))).toEqual(["ee/src/group-mapping/index.ts"]);
	});

	it("the stream recorder still writes the resource type the census assumes for it", () => {
		const store = diskLoader("ee/src/audit-stream/store.ts") ?? "";
		expect(store).toMatch(/insert into authz_activity_log[\s\S]*?'audit_stream_destination'/);
	});

	it("gives every alert event a catalog entry and every activity action a feed label", () => {
		expect(gapsOf(census, CATALOG_KEYS, hasFeedLabel)).toEqual({ alertsWithoutEntry: [], activityWithoutLabel: [] });
	});

	it("renders each labelled action as a sentence, not the raw action", () => {
		const raw = census.activity.flatMap((w) => {
			const e = describeEvent(
				{
					id: "1",
					actorId: "u-1",
					actorName: "Ada",
					actorEmail: "ada@x.io",
					actorImage: null,
					actorUsername: null,
					action: w.action,
					resourceType: w.resourceType,
					resourceId: null,
					resourceName: "thing",
					decision: true,
					reason: null,
					ts: "2026-12-05T10:00:00.000Z",
				},
				{ resolveName: () => null },
			);
			// The fallbacks print the action, and the type, with `_` as spaces.
			const rawLead = e.lead === w.action.replace(/_/g, " ");
			const rawNoun = w.resourceType.includes("_") && (e.target ?? "").includes(w.resourceType.replace(/_/g, " "));
			return rawLead || rawNoun ? [`${w.site} ${w.action}@${w.resourceType}: ${e.lead} ${e.target ?? ""}`] : [];
		});
		expect(raw).toEqual([]);
	});
});
