// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The deployment tables hold the delivery contract's closed vocabularies as CHECK constraints
// generated from the lists in lib/db/schema/deployments.ts. This holds those lists equal to the Go
// vocabulary, through the fixture packages/core/delivery/contract/vocabulary_fixture_test.go writes
// from the Go lists — so a word added to the contract without a migration here fails, and so does a
// word added here that the contract does not have. It also holds each JSONB shape's field names to a
// value Go marshalled, and each CHECK constraint to the list it was generated from.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getTableConfig } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
	DELIVERY_ACTIONS,
	DELIVERY_CHANGE_KINDS,
	DELIVERY_HEALTH_STATES,
	DELIVERY_OPERATION_PHASES,
	DELIVERY_SYNC_STATES,
	DELIVERY_UNIT_KINDS,
	deploymentEvents,
	deploymentRevisions,
	deployments,
} from "@/lib/db/schema";
import type { DeliveryCondition, DeliveryImage } from "@/types/jsonb.types";

const FIXTURE = join(__dirname, "../../../../../packages/core/delivery/contract/testdata/vocabulary.json");

const fixtureSchema = z.object({
	sync: z.array(z.string()),
	health: z.array(z.string()),
	operation: z.array(z.string()),
	unit_kind: z.array(z.string()),
	change: z.array(z.string()),
	action: z.array(z.string()),
	image: z.record(z.string(), z.unknown()),
	condition: z.record(z.string(), z.unknown()),
});
const fixture = fixtureSchema.parse(JSON.parse(readFileSync(FIXTURE, "utf8")));

/** Every key of a shape, optional ones included: TypeScript refuses a missing or an extra key here. */
const IMAGE_KEYS: Required<DeliveryImage> = { container: "", repository: "", tag: "", digest: "" };
const CONDITION_KEYS: Required<DeliveryCondition> = { severity: "warning", message: "", since: "" };

/** The SQL text of one named CHECK constraint on a table. */
function checkSql(table: Parameters<typeof getTableConfig>[0], name: string): string {
	const found = getTableConfig(table).checks.find((c) => c.name === name);
	if (!found) throw new Error(`no check ${name}`);
	const chunks = found.value.queryChunks;
	return chunks.map((c) => (typeof c === "object" && c !== null && "value" in c ? String(c.value) : "")).join("");
}

/** The quoted members of the first `IN (…)` in a CHECK's SQL, in order. */
function inMembers(text: string): string[] {
	const m = /IN \(([^)]*)\)/.exec(text);
	if (!m) throw new Error(`no IN list in ${text}`);
	return [...m[1].matchAll(/'([^']*)'/g)].map((x) => x[1]);
}

describe("the deployment tables' vocabularies are the contract's", () => {
	it.each([
		["sync", DELIVERY_SYNC_STATES, fixture.sync],
		["health", DELIVERY_HEALTH_STATES, fixture.health],
		["operation", DELIVERY_OPERATION_PHASES, fixture.operation],
		["unit kind", DELIVERY_UNIT_KINDS, fixture.unit_kind],
		["change", DELIVERY_CHANGE_KINDS, fixture.change],
		["action", DELIVERY_ACTIONS, fixture.action],
	] as const)("%s equals the Go list, in Go's order", (_name, ts, go) => {
		expect(go.length).toBeGreaterThan(0);
		expect([...ts]).toEqual(go);
	});

	it.each([
		[deployments, "deployments_kind", DELIVERY_UNIT_KINDS],
		[deployments, "deployments_sync", DELIVERY_SYNC_STATES],
		[deployments, "deployments_health", DELIVERY_HEALTH_STATES],
		[deployments, "deployments_operation_phase", DELIVERY_OPERATION_PHASES],
		[deployments, "deployments_operation_action", DELIVERY_ACTIONS],
		[deploymentEvents, "deployment_events_kind", DELIVERY_CHANGE_KINDS],
		[deploymentEvents, "deployment_events_sync", DELIVERY_SYNC_STATES],
		[deploymentEvents, "deployment_events_health", DELIVERY_HEALTH_STATES],
		[deploymentEvents, "deployment_events_action", DELIVERY_ACTIONS],
	] as const)("%#: the CHECK %s holds exactly its list", (table, name, list) => {
		expect(inMembers(checkSql(table, name))).toEqual([...list]);
	});

	it("the JSONB shapes carry the contract's field names", () => {
		expect(Object.keys(IMAGE_KEYS).sort()).toEqual(Object.keys(fixture.image).sort());
		expect(Object.keys(CONDITION_KEYS).sort()).toEqual(Object.keys(fixture.condition).sort());
	});
});

describe("the deployment tables are engine-neutral", () => {
	it("store the engine as data, in no column or table named after one", () => {
		const engineWord = /argo|flux|app_?project|application_?set/i;
		for (const table of [deployments, deploymentRevisions, deploymentEvents]) {
			const config = getTableConfig(table);
			expect(config.name).not.toMatch(engineWord);
			for (const column of config.columns) expect(column.name).not.toMatch(engineWord);
		}
		const engine = getTableConfig(deployments).columns.find((c) => c.name === "engine");
		expect(engine?.getSQLType()).toBe("text");
		expect(engine?.columnType).toBe("PgText");
	});

	it("store no rendered manifest or diff", () => {
		for (const table of [deployments, deploymentRevisions, deploymentEvents]) {
			for (const column of getTableConfig(table).columns) {
				expect(column.name).not.toMatch(/^(manifest|yaml|diff|rendered)$|_yaml$|_diff$/);
			}
		}
	});
});
