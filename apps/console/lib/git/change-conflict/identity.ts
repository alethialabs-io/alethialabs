// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// WHICH COMPONENTS a moved `alethia.yaml` changed, and whether a change pull request's staged rows touch
// any of them (spec git-app-pr-loop.md §4.3, GIT-G9b).
//
// A change pull request is rendered from the design synced at one commit. When the design branch
// moves and the project syncs again, the change is either carried onto the new file (it touches only
// components the move left alone) or it is a CONFLICT: the move and the change both changed one
// component, and rendering the staged rows over the new design would silently overwrite what the
// move brought in.
//
// The comparison is by COMPONENT IDENTITY — (environment name, kind, name; no name for a singleton
// kind), the identity the file itself keys components by (packages/core/designfile manifest.go
// `Components`) — never by a text diff: a reformatted file, a moved comment or a reordered list
// changes no component, and a one-line edit inside one entry changes exactly that one.
//
// What this does NOT do: decide whether a file is valid, render one, or read anything but the
// `environments[].components` mapping. A file that does not parse as that shape is read as "every
// staged component conflicts", so an unreadable move can never be overwritten.

import { createHash } from "node:crypto";
import { parse } from "yaml";
import { z } from "zod";
import { stableStringify } from "@/lib/canvas/design-revision";
import { isSingletonKind } from "@/lib/cli/project-components";
import { kindOfStagedType, type StagedRow, stagedName } from "@/lib/git/change-pr/overlay";

/** An environment of the project, as far as identities need it. */
export interface EnvironmentName {
	id: string;
	name: string;
	is_default: boolean;
}

/** The part of a design file read here: each environment's name and its `components` mapping. */
const fileSchema = z.object({
	environments: z
		.array(z.object({ name: z.string(), components: z.record(z.string(), z.unknown()).nullish() }))
		.nullish(),
});

/** One list entry of a multi kind: a mapping carrying a string `name`. */
const namedEntrySchema = z.record(z.string(), z.unknown()).refine((e) => typeof e.name === "string");

/** A component's label, which is also its identity: `<environment>/<kind>` or `<environment>/<kind>/<name>`. */
function label(environment: string, kind: string, name: string): string {
	return name === "" ? `${environment}/${kind}` : `${environment}/${kind}/${name}`;
}

/** `entry` without its `name`, which is part of the identity rather than the content. */
function withoutName(entry: Readonly<Record<string, unknown>>): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(entry)) if (key !== "name") out[key] = value;
	return out;
}

/**
 * Every component `content` declares, identity → a fingerprint of its fields; an empty map for an
 * absent file (`null`), and null when the content is not a design file this can read.
 */
export function fileComponents(content: string | null): Map<string, string> | null {
	const out = new Map<string, string>();
	if (content === null) return out;
	let doc: unknown;
	try {
		doc = parse(content);
	} catch {
		return null;
	}
	const parsed = fileSchema.safeParse(doc ?? {});
	if (!parsed.success) return null;
	for (const env of parsed.data.environments ?? []) {
		for (const [kind, value] of Object.entries(env.components ?? {})) {
			if (value === null || value === undefined) continue;
			if (Array.isArray(value)) {
				for (const item of value) {
					const entry = namedEntrySchema.safeParse(item);
					if (!entry.success) return null;
					out.set(label(env.name, kind, String(entry.data.name)), stableStringify(withoutName(entry.data)));
				}
			} else {
				out.set(label(env.name, kind, ""), stableStringify(value));
			}
		}
	}
	return out;
}

/**
 * The identities of the components that differ between `before` and `after` — added, removed or with
 * any field changed — or null when either file cannot be read.
 */
export function changedComponents(before: string | null, after: string | null): Set<string> | null {
	const a = fileComponents(before);
	const b = fileComponents(after);
	if (!a || !b) return null;
	const changed = new Set<string>();
	for (const key of new Set([...a.keys(), ...b.keys()])) {
		if (a.get(key) !== b.get(key)) changed.add(key);
	}
	return changed;
}

/**
 * The component a staged row changes, as a file identity, or null when the row's kind has no section
 * in the file or its environment is unknown (the render refuses those by name on its own).
 */
export function stagedComponent(row: StagedRow, environments: readonly EnvironmentName[]): string | null {
	const env =
		row.environment_id === null
			? (environments.find((e) => e.is_default) ?? environments[0])
			: environments.find((e) => e.id === row.environment_id);
	const kind = kindOfStagedType(row.component_type);
	if (!env || kind === null) return null;
	return label(env.name, kind, isSingletonKind(kind) ? "" : stagedName(row));
}

/** A staged row's own identity — environment id as staged, type, name — which survives renaming an environment. */
export function stagedRowKey(row: StagedRow): string {
	return `${row.environment_id ?? ""}|${row.component_type}|${stagedName(row)}`;
}

/**
 * The digest of the staged rows whose {@link stagedRowKey} is in `keys`: changes exactly when one of
 * those rows is re-staged, discarded or joined by another. 32 hex characters.
 */
export function conflictRowsDigest(rows: readonly StagedRow[], keys: readonly string[]): string {
	const wanted = new Set(keys);
	const picked = rows
		.filter((r) => wanted.has(stagedRowKey(r)))
		.map((r) => stableStringify({ key: stagedRowKey(r), op: r.op, payload: r.payload }))
		.sort();
	return createHash("sha256").update(stableStringify(picked)).digest("hex").slice(0, 32);
}

/** The components a change and a move both changed, and the staged rows that carry them. */
export interface ComponentConflicts {
	/** The components, as file identities, sorted. */
	components: string[];
	/** The staged-row identities of the rows that change them, sorted. */
	rowKeys: string[];
}

/**
 * The components the staged `rows` change that the move from file `before` to file `after` also
 * changed. When either file cannot be read, every staged component counts as a conflict.
 */
export function componentConflicts(
	rows: readonly StagedRow[],
	environments: readonly EnvironmentName[],
	before: string | null,
	after: string | null,
): ComponentConflicts {
	const moved = changedComponents(before, after);
	const components = new Set<string>();
	const rowKeys = new Set<string>();
	for (const row of rows) {
		const component = stagedComponent(row, environments);
		if (component === null) continue;
		if (moved === null || moved.has(component)) {
			components.add(component);
			rowKeys.add(stagedRowKey(row));
		}
	}
	return { components: [...components].sort(), rowKeys: [...rowKeys].sort() };
}
