// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// THE FIXTURE REGISTRY (#8859). The tenancy fixtures live one file per router namespace under
// ./fixtures, so two lanes adding reads to different features never edit the same lines. This file
// composes them into the one map the suite runs (`FIXTURES`), and runs the features' seed and cleanup
// hooks in a fixed order.
//
// THE ORDER. Features are sorted by their export name in ./fixtures/index.ts (which is their
// namespace, checked below), so seed hooks run in namespace order and cleanups in the reverse of it —
// never in import, file-system or line order. The sort is done here, explicitly: a module namespace
// object's keys are sorted by the language, but a test runner's module transform need not build the
// object that way, so that is not relied on.
//
// THE COMPOSITION REFUSES rather than merges silently: a fixture outside its feature's namespace, or a
// namespace two features claim, throws when this module loads, which fails both edition files before
// any test is declared. The suite's own coverage check ("every procedure in the router has a tenancy
// fixture") still runs over the MERGED map, so a missing fixture fails exactly as before.

import { readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as features from "./fixtures";
import type { Fixture, SeedWorld, TenancyFeature } from "./kit";

/** Every feature, in registry order: sorted by its export name in ./fixtures/index.ts. */
export const TENANCY_FEATURES: readonly TenancyFeature[] = Object.entries(features)
	.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
	.map(([, module]) => module.feature);

/** The file name a feature of `namespace` lives in: the namespace in kebab case (`ssoGroupMapping` → `sso-group-mapping.ts`). */
export function featureFileName(namespace: string): string {
	return `${namespace.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}.ts`;
}

/**
 * Merges the features' fixtures into one map keyed by procedure path. Throws on a fixture whose path
 * is outside its feature's namespace and on a namespace claimed twice — the two ways two files could
 * otherwise both define one procedure, with one silently winning.
 */
export function composeFixtures(list: readonly TenancyFeature[]): Record<string, Fixture> {
	const merged: Record<string, Fixture> = {};
	const namespaces = new Set<string>();
	for (const feature of list) {
		if (namespaces.has(feature.namespace)) {
			throw new Error(`two fixture files claim the namespace "${feature.namespace}"`);
		}
		namespaces.add(feature.namespace);
		for (const [procedure, fixture] of Object.entries(feature.fixtures)) {
			if (!procedure.startsWith(`${feature.namespace}.`)) {
				throw new Error(
					`${procedure} is in ./fixtures/${featureFileName(feature.namespace)}, which holds only "${feature.namespace}.*": move it to ./fixtures/${featureFileName(procedure.split(".")[0] ?? "")}`,
				);
			}
			merged[procedure] = fixture;
		}
	}
	return merged;
}

/** EVERY procedure's tenancy fixture, keyed by its dotted path: the merge of every feature file. */
export const FIXTURES: Record<string, Fixture> = composeFixtures(TENANCY_FEATURES);

/**
 * What is wrong between ./fixtures and the registry, as one line per problem (none when they agree): a
 * feature file the barrel does not export, a barrel entry with no file, or an export named other than
 * its feature's namespace. A file missing from the barrel would otherwise take its fixtures out of the
 * map in silence — the router check would name the procedures, but not why.
 */
export function registryProblems(): string[] {
	const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures");
	const files = new Set(readdirSync(dir).filter((name) => name.endsWith(".ts") && name !== "index.ts"));
	const problems: string[] = [];
	const listed = new Set<string>();
	for (const [exportName, module] of Object.entries(features)) {
		const file = featureFileName(module.feature.namespace);
		listed.add(file);
		if (exportName !== module.feature.namespace) {
			problems.push(`./fixtures/index.ts exports "${module.feature.namespace}" as "${exportName}"; export it under its namespace`);
		}
		if (!files.has(file)) problems.push(`the namespace "${module.feature.namespace}" must live in ./fixtures/${file}`);
	}
	for (const file of files) {
		if (!listed.has(file)) problems.push(`./fixtures/${file} is not exported by ./fixtures/index.ts`);
	}
	return problems;
}

/** Runs every feature's seed hook, one at a time, in registry order. */
export async function seedFeatures(world: SeedWorld): Promise<void> {
	for (const feature of TENANCY_FEATURES) await feature.seed?.(world);
}

/** Runs every feature's cleanup hook, one at a time, in REVERSE registry order. */
export async function cleanupFeatures(world: SeedWorld): Promise<void> {
	for (const feature of [...TENANCY_FEATURES].reverse()) await feature.cleanup?.(world);
}
