// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// SAVED STATE PLUS STAGED ROWS, as the reads a DESIGN_FILE render job renders (spec
// git-app-pr-loop.md §4.3, GIT-G9).
//
// A change pull request carries `alethia.yaml` rendered from the stored design with the staged rows
// (`project_changes`) laid over it. The file is rendered by the runner's DESIGN_FILE `render` job —
// the CLI's own export (packages/core/designfile `BuildExport`), whose allow-list keeps secrets,
// credential references and status out of a committed file. Nothing here renders YAML or decides
// what a file may say: a second TypeScript implementation of the export is what the spec rejects.
//
// What this module does is change the READS the job renders from. The snapshot builder
// (lib/jobs/design-file-snapshot.ts) freezes the CLI reads of the project; each environment's
// components are the CLI component wire (`rowToComponentWire`). A staged row is the canvas form's
// section item — the same column set a component row is written from (`writeComponents`) — so it is
// laid over that wire through `rowToComponentWire` itself: the excluded columns stay excluded, and
// the export reads a staged database exactly as it would read the row the apply would have written.
//
//   CREATE  → the component, added (a named one already present is updated instead).
//   UPDATE  → the staged fields over the stored component's (added when it is gone).
//   DELETE  → the component, left out of the reads. The file then omits it; the sync never removes
//             what a file stopped declaring (decision D5), which the pull request body says.
//
// A staged row of a kind the file has no section for (a service, a source repository) is refused by
// name rather than dropped: a pull request that silently left a change out would read as complete.
//
// DETERMINISM. Rows are applied in a fixed order (environment, kind, name, op), a new component's id
// is derived from what it is, and the export sorts kinds and names itself, so the same stored design
// and the same staged rows render byte-identical files.

import { createHash } from "node:crypto";
import { z } from "zod";
import { stableStringify } from "@/lib/canvas/design-revision";
import { type ComponentWire, isSingletonKind, rowToComponentWire } from "@/lib/cli/project-components";
import type { DesignFileInputs } from "@/lib/jobs/design-file-snapshot";
import { componentWire } from "@/lib/validations/cli-contract";

/** A staged row, as `project_changes` holds it. */
export interface StagedRow {
	environment_id: string | null;
	component_type: string;
	op: "CREATE" | "UPDATE" | "DELETE";
	payload: Readonly<Record<string, unknown>> | null;
}

/**
 * The CLI component kind of each staged component type the design file has a section for. The staged
 * types are the differ's (lib/config-diff.ts); the kinds are the CLI's registry
 * (lib/cli/project-components.ts `KINDS`), which the published component schema is built from.
 */
const KIND_OF_STAGED_TYPE: ReadonlyMap<string, string> = new Map([
	["network", "network"],
	["cluster", "cluster"],
	["dns", "dns"],
	["repositories", "repositories"],
	["database", "databases"],
	["cache", "caches"],
	["queue", "queues"],
	["topic", "topics"],
	["nosql", "nosql_tables"],
	["secret", "secrets"],
	["bucket", "storage_buckets"],
	["registry", "container_registries"],
	["helm_registry", "helm_registries"],
]);

/** Keys of a staged payload that describe the ROW, not the design, and are never taken from it. */
const ROW_KEYS = new Set(["id", "name", "status", "updated_at", "created_at", "project_id", "environment_id", "org_id"]);

/** The status a component the change creates is read with: not yet provisioned. */
const NEW_COMPONENT_STATUS = "PENDING";

/** An environment of the frozen reads, as far as the overlay needs it. */
const environmentSchema = z.object({ id: z.string(), is_default: z.boolean().optional() });

/** How many components the change adds, changes and leaves out of the file. */
interface ChangeCounts {
	created: number;
	updated: number;
	removed: number;
}

/** Why staged rows could not be laid over the stored design. */
type OverlayRefusal =
	/** A staged row's kind has no section in the design file (`kinds` names them). */
	| "unsupported_component"
	/** A staged row targets an environment the reads do not hold. */
	| "unknown_environment"
	/** A staged row of a named kind carries no name. */
	| "invalid_staged_row";

/** The reads with the staged rows laid over them, or why not. */
export type OverlayResult =
	| { ok: true; inputs: DesignFileInputs; counts: ChangeCounts }
	| { ok: false; reason: OverlayRefusal; kinds: string[] };

/** The staged type → kind, or null when the design file has no section for it. */
export function kindOfStagedType(componentType: string): string | null {
	return KIND_OF_STAGED_TYPE.get(componentType) ?? null;
}

/** `payload` without the keys that describe a row rather than a design. */
function designFields(payload: Readonly<Record<string, unknown>> | null): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(payload ?? {})) {
		if (!ROW_KEYS.has(key)) out[key] = value;
	}
	return out;
}

/** A staged row's component name: its payload's `name`, or "" when it has none. */
export function stagedName(row: StagedRow): string {
	const name = row.payload?.name;
	return typeof name === "string" ? name : "";
}

/** A fixed, total order of staged rows: environment, type, name, op, then the payload itself. */
function compareRows(a: StagedRow, b: StagedRow): number {
	const keyOf = (r: StagedRow) => [r.environment_id ?? "", r.component_type, stagedName(r), r.op, stableStringify(r.payload)];
	const ka = keyOf(a);
	const kb = keyOf(b);
	for (let i = 0; i < ka.length; i++) {
		if (ka[i] < kb[i]) return -1;
		if (ka[i] > kb[i]) return 1;
	}
	return 0;
}

/**
 * The digest of a staged state rendered onto synced commit `baseSha`: 32 hex characters, the same for
 * the same rows in any order.
 */
export function stagedDigest(baseSha: string, rows: readonly StagedRow[]): string {
	const canonical = stableStringify({
		base: baseSha,
		rows: rows.map((r) => ({ env: r.environment_id, type: r.component_type, op: r.op, payload: r.payload })),
	});
	return createHash("sha256").update(canonical).digest("hex").slice(0, 32);
}

/** A stable id for a component the change creates, derived from where it is and what it is. */
function newComponentId(environmentId: string, kind: string, name: string): string {
	const hex = createHash("sha256").update(`${environmentId}\0${kind}\0${name}`).digest("hex");
	return `staged-${hex.slice(0, 24)}`;
}

/** The stored component `existing` as the row `rowToComponentWire` reads, so it can be re-read with changes. */
function asRow(existing: ComponentWire): Record<string, unknown> {
	return {
		...existing.config,
		cloud_identity_id: existing.cloud_identity_id,
		id: existing.id,
		name: existing.name,
		status: existing.status,
		updated_at: existing.updated_at,
	};
}

/** `existing` with `fields` laid over it, read back through the CLI wire mapping. */
function updated(kind: string, existing: ComponentWire, fields: Record<string, unknown>): ComponentWire {
	const row = asRow(existing);
	return rowToComponentWire(kind, {
		...row,
		...fields,
		id: row.id,
		name: row.name,
		status: row.status,
		updated_at: row.updated_at,
	});
}

/** A new component of `kind` named `name` (empty for a singleton) in `environmentId`, from `fields`. */
function created(environmentId: string, kind: string, name: string, fields: Record<string, unknown>): ComponentWire {
	return rowToComponentWire(kind, {
		...fields,
		id: newComponentId(environmentId, kind, name),
		...(name ? { name } : {}),
		status: NEW_COMPONENT_STATUS,
		updated_at: null,
	});
}

/** True when wire component `c` is the `kind` component named `name` (any one, for a singleton). */
function matches(c: ComponentWire, kind: string, name: string): boolean {
	if (c.kind !== kind) return false;
	return isSingletonKind(kind) || c.name === name;
}

/**
 * The frozen reads `inputs` with `rows` laid over each environment's components. Pure: the same
 * inputs and rows always give the same result. A row with no environment is project-level and lands
 * on the default environment, as the canvas's default does.
 */
export function overlayStagedChanges(inputs: DesignFileInputs, rows: readonly StagedRow[]): OverlayResult {
	const unsupported = [...new Set(rows.map((r) => r.component_type).filter((t) => kindOfStagedType(t) === null))].sort();
	if (unsupported.length > 0) return { ok: false, reason: "unsupported_component", kinds: unsupported };

	const environments = z.array(environmentSchema).parse(inputs.environments);
	const defaultEnv = environments.find((e) => e.is_default) ?? environments[0];
	const known = new Set(environments.map((e) => e.id));

	const byEnv = new Map<string, StagedRow[]>();
	for (const row of [...rows].sort(compareRows)) {
		const envId = row.environment_id ?? defaultEnv?.id;
		if (envId === undefined || !known.has(envId)) return { ok: false, reason: "unknown_environment", kinds: [] };
		const list = byEnv.get(envId) ?? [];
		list.push(row);
		byEnv.set(envId, list);
	}

	const counts: ChangeCounts = { created: 0, updated: 0, removed: 0 };
	const environmentReads = { ...inputs.environment_reads };
	for (const [envId, envRows] of byEnv) {
		const reads = environmentReads[envId];
		if (!reads) return { ok: false, reason: "unknown_environment", kinds: [] };
		let components = z.array(componentWire).parse(reads.components);
		for (const row of envRows) {
			const kind = kindOfStagedType(row.component_type);
			if (kind === null) return { ok: false, reason: "unsupported_component", kinds: [row.component_type] };
			const singleton = isSingletonKind(kind);
			const name = singleton ? "" : stagedName(row);
			if (!singleton && name === "") return { ok: false, reason: "invalid_staged_row", kinds: [row.component_type] };
			const index = components.findIndex((c) => matches(c, kind, name));
			if (row.op === "DELETE") {
				if (index >= 0) {
					components = components.filter((_, i) => i !== index);
					counts.removed += 1;
				}
				continue;
			}
			const fields = designFields(row.payload);
			const existing = index >= 0 ? components[index] : undefined;
			if (existing) {
				components = components.map((c, i) => (i === index ? updated(kind, existing, fields) : c));
				counts.updated += 1;
			} else {
				components = [...components, created(envId, kind, name, fields)];
				counts.created += 1;
			}
		}
		environmentReads[envId] = { ...reads, components };
	}
	return { ok: true, inputs: { ...inputs, environment_reads: environmentReads }, counts };
}
