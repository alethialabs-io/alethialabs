// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// The release rule's reader (GP-D2-05), cell by cell: the stage defaults, an explicit rule, every
// unreadable case (A-76), what ships with no person (R-25), who may request a change (A-67), and the
// DB read. The stage defaults are also derived from today's deploy table (`applyRequirement`), so the
// default cannot drift away from today's behaviour without this file failing.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { applyRequirement, DEFAULT_AGENT_POLICY } from "@/lib/approvals/policy";
import {
	getReleaseRule,
	mayShipWithoutPerson,
	ON_PUSH_SHIPS,
	RELEASE_CHANGES,
	type ReleaseRuleReading,
	releaseRuleChangeRefusal,
	releaseRuleFor,
	stageDefaultReleaseRule,
	UNREADABLE_RELEASE_RULE,
} from "@/lib/approvals/release-rule";
import { CREDENTIAL_KINDS } from "@/lib/authz/types";
import { projectEnvironments } from "@/lib/db/schema";
import { environmentStage } from "@/lib/db/schema/enums";
import { RELEASE_RULES } from "@/lib/db/schema/project-environments";
import { fakeExecutor, untouchableTx } from "./fake-executor";

const STAGES = environmentStage.enumValues;
const SET_AT = new Date("2027-01-01T10:00:00Z");

describe("releaseRuleFor — the stage default (release_rule NULL)", () => {
	it.each([
		["production", "person", []],
		["development", "on_push", ["image", "environment_variables"]],
		["staging", "on_push", ["image", "environment_variables"]],
	] as const)("%s defaults to %s", (stage, rule, ships) => {
		for (const stored of [null, undefined]) {
			expect(releaseRuleFor({ stage, release_rule: stored })).toEqual({
				rule,
				source: "stage_default",
				shipsWithoutPerson: ships,
				setBy: null,
				setAt: null,
			});
		}
	});

	it("names a default for every stage the enum has, so a new stage cannot fall through untested", () => {
		for (const stage of STAGES) expect(stageDefaultReleaseRule(stage)).not.toBeNull();
	});

	it("a stage default ignores a stray set_by / set_at (the CHECKs keep them NULL)", () => {
		const reading = releaseRuleFor({ stage: "staging", release_rule: null, release_rule_set_by: "u1", release_rule_set_at: SET_AT });
		expect(reading.setBy).toBeNull();
		expect(reading.setAt).toBeNull();
	});
});

describe("the stage default equals today's behaviour (policy.ts, applyRequirement)", () => {
	/** True when today some credential may deploy to `stage` with no person: an `automatic` cell. */
	function deploysWithoutPersonToday(stage: (typeof STAGES)[number]): boolean {
		return CREDENTIAL_KINDS.some((credential) =>
			[false, true].some(
				(tokenAutoApprovesEnvironment) =>
					applyRequirement({ credential, operation: "deploy", stage, policy: DEFAULT_AGENT_POLICY, tokenAutoApprovesEnvironment })
						.kind === "automatic",
			),
		);
	}

	it.each(STAGES)("%s: the default lets a version ship with no person exactly when today's table does", (stage) => {
		const reading = releaseRuleFor({ stage, release_rule: null });
		expect(reading.rule === "on_push").toBe(deploysWithoutPersonToday(stage));
	});

	it("production: no credential deploys without a person today, and the default is person", () => {
		expect(deploysWithoutPersonToday("production")).toBe(false);
		expect(releaseRuleFor({ stage: "production", release_rule: null }).rule).toBe("person");
	});
});

describe("releaseRuleFor — an explicit rule", () => {
	it.each(STAGES.flatMap((stage) => RELEASE_RULES.map((rule) => [stage, rule] as const)))(
		"%s with %s stored reads as set",
		(stage, rule) => {
			expect(
				releaseRuleFor({ stage, release_rule: rule, release_rule_set_by: "owner-1", release_rule_set_at: SET_AT }),
			).toEqual({
				rule,
				source: "set",
				shipsWithoutPerson: rule === "on_push" ? ON_PUSH_SHIPS : [],
				setBy: "owner-1",
				setAt: SET_AT,
			});
		},
	);

	it("keeps an erased setter as null, and the time", () => {
		const reading = releaseRuleFor({ stage: "production", release_rule: "on_push", release_rule_set_by: null, release_rule_set_at: SET_AT });
		expect(reading).toMatchObject({ rule: "on_push", source: "set", setBy: null, setAt: SET_AT });
	});
});

describe("releaseRuleFor — unknown or legacy values read as the strictest rule (A-76)", () => {
	it.each(["auto", "", "PERSON", "On_Push", "on-push", "on_push ", "none", "agent"])("stored %j reads as person", (stored) => {
		for (const stage of STAGES) {
			expect(releaseRuleFor({ stage, release_rule: stored, release_rule_set_by: "u", release_rule_set_at: SET_AT })).toEqual(
				UNREADABLE_RELEASE_RULE,
			);
		}
	});

	it.each([null, undefined, "", "preview", "Production", "prod", "sandbox"])("stage %j reads as person, whatever is stored", (stage) => {
		for (const stored of [null, "on_push", "person"]) {
			expect(releaseRuleFor({ stage, release_rule: stored })).toEqual(UNREADABLE_RELEASE_RULE);
		}
	});

	it("the unreadable reading lets nothing ship without a person", () => {
		expect(UNREADABLE_RELEASE_RULE).toEqual({ rule: "person", source: "unreadable", shipsWithoutPerson: [], setBy: null, setAt: null });
	});
});

describe("mayShipWithoutPerson — on_push covers the image and its environment variables only (R-25)", () => {
	const onPush = releaseRuleFor({ stage: "staging", release_rule: null });
	const person = releaseRuleFor({ stage: "production", release_rule: null });

	it("on_push ships an image, environment variables, or both", () => {
		expect(mayShipWithoutPerson(onPush, ["image"])).toBe(true);
		expect(mayShipWithoutPerson(onPush, ["environment_variables"])).toBe(true);
		expect(mayShipWithoutPerson(onPush, ["image", "environment_variables"])).toBe(true);
	});

	it("a change to cloud resources waits for a person under every rule, alone or with an image", () => {
		for (const reading of [onPush, person, UNREADABLE_RELEASE_RULE]) {
			expect(mayShipWithoutPerson(reading, ["cloud_resources"])).toBe(false);
			expect(mayShipWithoutPerson(reading, ["image", "cloud_resources"])).toBe(false);
		}
	});

	it("person ships nothing without a person", () => {
		for (const change of RELEASE_CHANGES) expect(mayShipWithoutPerson(person, [change])).toBe(false);
	});

	it("an empty change list or an unknown change kind waits for a person", () => {
		expect(mayShipWithoutPerson(onPush, [])).toBe(false);
		expect(mayShipWithoutPerson(onPush, ["secrets"])).toBe(false);
		expect(mayShipWithoutPerson(onPush, ["image", "node_size"])).toBe(false);
	});

	it("no reading the reader can produce lists cloud_resources", () => {
		const readings: ReleaseRuleReading[] = [
			...STAGES.flatMap((stage) => [null, ...RELEASE_RULES].map((release_rule) => releaseRuleFor({ stage, release_rule, release_rule_set_at: SET_AT }))),
			UNREADABLE_RELEASE_RULE,
		];
		for (const reading of readings) expect(reading.shipsWithoutPerson).not.toContain("cloud_resources");
	});
});

describe("releaseRuleChangeRefusal — only an owner, in the console, through an approval (A-67)", () => {
	const SURFACES = ["console", "cli", "mcp", "api", "runner", ""];
	const ROLES = ["owner", "admin", "operator", "viewer", null, "Owner"];

	it("allows exactly one shape: an owner's own console session", () => {
		for (const credential of [...CREDENTIAL_KINDS, "unknown"]) {
			for (const surface of SURFACES) {
				for (const onBehalfOfAgent of [undefined, false, true]) {
					for (const role of ROLES) {
						const refusal = releaseRuleChangeRefusal({ credential, surface, onBehalfOfAgent, role });
						const person = credential === "session" && surface === "console" && onBehalfOfAgent !== true;
						const expected = !person ? "release_rule_person_only" : role === "owner" ? null : "release_rule_owner_only";
						const cell = { credential, surface, onBehalfOfAgent, role };
						expect({ cell, refusal }).toEqual({ cell, refusal: expected });
					}
				}
			}
		}
	});

	it("refuses an agent or a token as person-only even when it holds the owner role", () => {
		for (const credential of ["agent_oauth", "agent_in_app", "service_token", "cli_session"]) {
			expect(releaseRuleChangeRefusal({ credential, surface: "console", role: "owner" })).toBe("release_rule_person_only");
		}
		expect(releaseRuleChangeRefusal({ credential: "session", surface: "console", role: "owner", onBehalfOfAgent: true })).toBe(
			"release_rule_person_only",
		);
	});
});

describe("getReleaseRule — the DB read", () => {
	it("reads the row's rule", async () => {
		const fake = fakeExecutor(
			new Map([[projectEnvironments, [[{ stage: "production", release_rule: "on_push", release_rule_set_by: "o1", release_rule_set_at: SET_AT }]]]]),
		);
		expect(await getReleaseRule(fake.db, "env-1")).toEqual({
			rule: "on_push",
			source: "set",
			shipsWithoutPerson: ON_PUSH_SHIPS,
			setBy: "o1",
			setAt: SET_AT,
		});
		expect(fake.selects.get(projectEnvironments)).toBe(1);
	});

	it("reads a stage default", async () => {
		const fake = fakeExecutor(new Map([[projectEnvironments, [[{ stage: "development", release_rule: null, release_rule_set_by: null, release_rule_set_at: null }]]]]));
		expect((await getReleaseRule(fake.db, "env-1")).rule).toBe("on_push");
	});

	it("a missing row (not found, or hidden by RLS) reads as person", async () => {
		expect(await getReleaseRule(fakeExecutor().db, "env-404")).toEqual(UNREADABLE_RELEASE_RULE);
	});

	it("a read that fails reads as person", async () => {
		// Every touch of this executor throws, as a dropped connection would.
		expect(await getReleaseRule(untouchableTx(), "env-1")).toEqual(UNREADABLE_RELEASE_RULE);
	});
});

describe("the stored shape", () => {
	const migration = readFileSync(join(__dirname, "../../../lib/db/migrations/0236_happy_siren.sql"), "utf8");

	it("the migration's CHECK lists exactly RELEASE_RULES", () => {
		const match = /release_rule IN \(([^)]*)\)/.exec(migration);
		expect(match?.[1]?.split(",").map((v) => v.trim().replace(/'/g, ""))).toEqual([...RELEASE_RULES]);
	});

	it("is additive: every new column is nullable, so no existing row is rewritten or changed", () => {
		const adds = migration.match(/ADD COLUMN [^;]*/g) ?? [];
		expect(adds).toHaveLength(3);
		for (const add of adds) {
			expect(add).not.toMatch(/NOT NULL/);
			expect(add).not.toMatch(/DEFAULT/);
		}
	});

	it("an existing row (all three NULL) reads as its stage's default", () => {
		for (const stage of STAGES) {
			expect(releaseRuleFor({ stage, release_rule: null, release_rule_set_by: null, release_rule_set_at: null }).source).toBe(
				"stage_default",
			);
		}
	});
});
