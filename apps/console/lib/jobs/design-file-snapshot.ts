// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The config_snapshot of a DESIGN_FILE job (#6877, GIT-G4).
//
// The runner's design file job renders a project as `alethia.yaml` (`render`), or plans a candidate
// file against the project (`plan`), with the one implementation the CLI runs:
// `packages/core/designfile`'s `BuildExport` and `ComputePlan`. Those read the project through ten
// CLI reads. The maintainer ruled (option (c), 2026-11-30) that the runner gets no credential and no
// route for them: the console reads them HERE, at enqueue, and freezes them into the snapshot. The
// job therefore sees exactly what existed at enqueue, and a re-enqueue refreshes it.
//
// Every read is the CLI route's own read core (lib/cli/project-reads.ts, lib/cli/project-components.ts,
// the two schema documents), authorized the way the CLI route authorizes it
// (`resolveCliProjectAuthorized`, project `view`), so the snapshot holds the same wire shapes the Go
// types in packages/core/api decode. A second set of queries here would be a second opinion of the
// wire, and the first drift would be a file that plans as a change against the console it came from.
//
// Size: up to DESIGN_FILE_INLINE_MAX_BYTES of serialized inputs ride inline. Above that they are
// written to the object store (lib/storage/design-file-bundle.ts) and the snapshot holds only
// `{ ref, sha256, size }`; the claim hands the bytes to the runner, which checks the hash first.
//
// Nothing enqueues DESIGN_FILE yet — the PR loop (GIT-G5) is the first caller.

import type { Actor } from "@/lib/authz/types";
import { addonCatalogDocument } from "@/lib/cli/addon-catalog";
import { type PageInfo, parsePageOpts } from "@/lib/cli/paging";
import { resolveCliProjectAuthorized } from "@/lib/cli/project-access";
import {
	componentSchemaDocument,
	componentSchemaWire,
	listProjectComponents,
	parseComponentPageOpts,
} from "@/lib/cli/project-components";
import {
	ADDONS_LIST,
	BYO_CHARTS_LIST,
	ENVIRONMENTS_LIST,
	cliCloudIdentities,
	cliConfigurationSummaries,
	listCliAddonsPage,
	listCliByoChartsPage,
	listCliEnvironmentsPage,
	readCliIacSource,
} from "@/lib/cli/project-reads";
import { providerConfigKeys } from "@/lib/cli/provider-config-keys";
import { parseCliWire } from "@/lib/cli/respond";
import { getServiceDb } from "@/lib/db";
import { getCliConfig } from "@/lib/queries/cli-config";
import type { StorageBackend } from "@/lib/storage";
import {
	cliAddonCatalogResponse,
	cliAddonsResponse,
	cliByoChartsResponse,
	cliCloudIdentitiesResponse,
	cliComponentsResponse,
	cliEnvironmentsResponse,
	cliIacSourceResponse,
} from "@/lib/validations/cli-contract";
import type { z } from "zod";
import {
	DESIGN_FILE_INLINE_MAX_BYTES,
	type DesignFileBundleRef,
	putDesignFileBundle,
} from "@/lib/storage/design-file-bundle";

/** The snapshot format version. The runner refuses any other. Mirrors Go `designFileSnapshotVersion`. */
const DESIGN_FILE_SNAPSHOT_VERSION = 1;

/** The top-level config_snapshot key a DESIGN_FILE job's snapshot lives under. */
const DESIGN_FILE_SNAPSHOT_KEY = "design_file";

/** The page size the builder walks each list with: the routes' own ceiling. */
const WALK_PAGE_SIZE = 200;

/**
 * What the job does. `render` writes the project as `alethia.yaml`; `plan` compares a candidate file
 * with the project. `sync` (the one writer, GIT-G6) is not offered: it writes, and a snapshot of reads
 * cannot.
 */
type DesignFileMode = "render" | "plan";

/** A candidate design file and the values files it names, by the relative path it names them with. */
interface DesignFileCandidate {
	/** The `alethia.yaml` text, as committed. */
	readonly content: string;
	/** Each `values_file:` the candidate references, path → text. */
	readonly values_files?: Readonly<Record<string, string>>;
}

/** What the enqueuer asks the job to do. */
export interface DesignFileRequest {
	readonly mode: DesignFileMode;
	/** `render` only: one environment to write, by id; absent with `all` false writes the default. */
	readonly environment_id?: string;
	/** `render` only: write every environment. */
	readonly all?: boolean;
	/** `plan` only: the file to plan. */
	readonly candidate?: DesignFileCandidate;
}

/** The reads of one environment, keyed in the snapshot by the environment's id. */
interface DesignFileEnvironmentReads {
	readonly components: unknown[];
	readonly addons: { readonly environment: string; readonly addons: unknown[] };
	readonly byo_charts: { readonly environment: string; readonly charts: unknown[] };
	readonly iac_source: unknown;
}

/** The project settings half of a design file: what `GetProjectSettings` decodes. */
interface DesignFileProjectSettings {
	readonly id: string;
	readonly project_name: string;
	readonly region: string;
	readonly iac_version: string;
	readonly cloud_identity_id: string | null;
	readonly cloud_provider: string | null;
}

/**
 * The frozen reads. Each field holds the response body (or the walked list) of the CLI read the
 * runner's reader answers from — packages/core/designfile's ExportReader and PlanReader, plus the
 * provider_config allow-list the CLI embeds as a generated file.
 */
export interface DesignFileInputs {
	readonly project_id: string;
	readonly configurations: unknown[];
	readonly project_settings: DesignFileProjectSettings;
	readonly cloud_identities: unknown[];
	readonly component_schema: unknown;
	readonly addon_catalog: unknown;
	readonly provider_config_keys: Readonly<Record<string, Readonly<Record<string, string[]>>>>;
	readonly environments: Array<{ readonly id: string }>;
	readonly environment_reads: Readonly<Record<string, DesignFileEnvironmentReads>>;
}

/** What the inline value or the bundle holds: the reads, and the candidate when there is one. */
interface DesignFilePayload {
	readonly inputs: DesignFileInputs;
	readonly candidate?: DesignFileCandidate;
}

/** The `design_file` value of a DESIGN_FILE job's config_snapshot. Exactly one of payload / bundle. */
export interface DesignFileSnapshot {
	readonly version: typeof DESIGN_FILE_SNAPSHOT_VERSION;
	readonly mode: DesignFileMode;
	readonly project_id: string;
	readonly environment_id?: string;
	readonly all?: boolean;
	/** The payload, inline, when it serializes to at most DESIGN_FILE_INLINE_MAX_BYTES. */
	readonly payload?: unknown;
	/** Where the payload is, when it is larger. */
	readonly bundle?: DesignFileBundleRef;
}

/** A request the builder refuses, named. */
export class DesignFileRequestError extends Error {
	/** Builds the refusal. */
	constructor(message: string) {
		super(message);
		this.name = "DesignFileRequestError";
	}
}

/**
 * Walks every page of one CLI list. `fetchPage` reads one page from `cursor` (null for the first);
 * the walk ends at a null `next_cursor`, as the CLI's `api.AllPages` ends.
 */
async function walkPages<T>(
	fetchPage: (cursor: string | null) => Promise<{ readonly items: readonly T[]; readonly page: PageInfo }>,
): Promise<T[]> {
	const out: T[] = [];
	let cursor: string | null = null;
	do {
		const { items, page } = await fetchPage(cursor);
		out.push(...items);
		cursor = page.next_cursor;
	} while (cursor !== null);
	return out;
}

/** The URL parameters of one page request, as the route parses them. */
function pageParams(cursor: string | null): URLSearchParams {
	const params = new URLSearchParams({ limit: String(WALK_PAGE_SIZE) });
	if (cursor !== null) params.set("cursor", cursor);
	return params;
}

/**
 * `payload` as the CLI route would have sent it: through its wire contract, key-stripped. A
 * violation is a server bug, refused here as the route refuses it with a 500.
 */
function wire<S extends z.ZodType>(schema: S, payload: unknown, what: string): z.infer<S> {
	const parsed = parseCliWire(schema, payload);
	if (!parsed.success) {
		throw new Error(`design file snapshot: the ${what} read does not match its CLI wire contract`);
	}
	return parsed.data;
}

/**
 * Parses a page request through the same parser the route uses, so a cursor this walk hands back is
 * read exactly as the route would read it. A refusal here is a bug in the walk, not user input.
 */
function parsedOrThrow<T>(
	result: { readonly ok: true; readonly opts: T } | { readonly ok: false; readonly error: string },
): T {
	if (!result.ok) throw new Error(`design file snapshot: ${result.error}`);
	return result.opts;
}

/**
 * Reads, as `actor`, everything the design file job reads for `projectId`. Null when the project does
 * not exist in the actor's org or the actor may not view it — the CLI route's not-found.
 */
export async function readDesignFileInputs(
	actor: Actor,
	projectId: string,
): Promise<DesignFileInputs | null> {
	const project = await resolveCliProjectAuthorized(actor, projectId, "view");
	if (!project) return null;
	const orgId = actor.orgId;
	const scope = { orgId, projectId: project.id };

	const config = await getCliConfig(getServiceDb(), { orgId, projectName: project.project_name });
	if (!config) return null;

	const environments = await walkPages(async (cursor) => {
		const opts = parsedOrThrow(
			parsePageOpts(pageParams(cursor), { orgId, list: ENVIRONMENTS_LIST }),
		);
		const res = wire(cliEnvironmentsResponse, await listCliEnvironmentsPage(scope, opts), "environments");
		return { items: res.environments, page: res.page };
	});

	const environmentReads: Record<string, DesignFileEnvironmentReads> = {};
	for (const env of environments) {
		const envScope = { ...scope, environmentId: env.id, environmentName: env.name };
		const componentScope = { orgId, projectId: project.id, environmentId: env.id };
		const components = await walkPages(async (cursor) => {
			const opts = parsedOrThrow(parseComponentPageOpts(pageParams(cursor), componentScope));
			const res = wire(
				cliComponentsResponse,
				await listProjectComponents(componentScope, opts),
				"components",
			);
			return { items: res.components, page: res.page };
		});
		const addons = await walkPages(async (cursor) => {
			const opts = parsedOrThrow(parsePageOpts(pageParams(cursor), { orgId, list: ADDONS_LIST }));
			const res = wire(cliAddonsResponse, await listCliAddonsPage(envScope, opts), "add-ons");
			return { items: res.addons, page: res.page };
		});
		const charts = await walkPages(async (cursor) => {
			const opts = parsedOrThrow(
				parsePageOpts(pageParams(cursor), { orgId, list: BYO_CHARTS_LIST }),
			);
			const res = wire(
				cliByoChartsResponse,
				await listCliByoChartsPage(envScope, opts),
				"BYO charts",
			);
			return { items: res.charts, page: res.page };
		});
		environmentReads[env.id] = {
			components,
			addons: { environment: env.name, addons },
			byo_charts: { environment: env.name, charts },
			iac_source: wire(
				cliIacSourceResponse,
				{ source: await readCliIacSource(envScope) },
				"BYO IaC",
			).source,
		};
	}

	return {
		project_id: project.id,
		// The configurations route sends its rows without a contract schema; normalized through JSON
		// here as there, so a `Date` is its ISO string.
		configurations: jsonValues(await cliConfigurationSummaries(orgId, [project.id])),
		project_settings: {
			id: config.id,
			project_name: config.project_name,
			region: config.region,
			iac_version: config.iac_version,
			cloud_identity_id: config.cloud_identity_id,
			cloud_provider: config.cloud_provider,
		},
		cloud_identities: wire(
			cliCloudIdentitiesResponse,
			{ cloud_identities: await cliCloudIdentities(actor) },
			"cloud identities",
		).cloud_identities,
		component_schema: wire(componentSchemaWire, componentSchemaDocument(), "component schema"),
		addon_catalog: wire(cliAddonCatalogResponse, addonCatalogDocument(), "add-on catalog"),
		provider_config_keys: providerConfigKeys(),
		environments,
		environment_reads: environmentReads,
	};
}

/** `rows` normalized through JSON, as `NextResponse.json` sends them. */
function jsonValues(rows: readonly unknown[]): unknown[] {
	const out: unknown = JSON.parse(JSON.stringify(rows));
	return Array.isArray(out) ? out : [];
}

/** Refuses a request whose fields do not fit its mode. */
function checkRequest(request: DesignFileRequest): void {
	if (request.mode === "plan" && request.candidate === undefined) {
		throw new DesignFileRequestError("a plan design file job needs the candidate file to plan");
	}
	if (request.mode === "render" && request.candidate !== undefined) {
		throw new DesignFileRequestError("a render design file job takes no candidate file");
	}
	if (request.mode === "plan" && (request.all !== undefined || request.environment_id !== undefined)) {
		throw new DesignFileRequestError(
			"a plan design file job plans the environments its file declares; it takes no environment selection",
		);
	}
}

/**
 * Packs a request and its inputs into the snapshot's `design_file` value: the payload inline when it
 * serializes to at most DESIGN_FILE_INLINE_MAX_BYTES, otherwise written to the object store and
 * referenced by `{ ref, sha256, size }`.
 *
 * The inline payload is the parsed serialization, not the input object, so what is stored inline is
 * byte-for-byte what a bundle would have held (a `Date` is its ISO string in both).
 */
export async function packDesignFileSnapshot(
	request: DesignFileRequest,
	inputs: DesignFileInputs,
	store?: StorageBackend,
): Promise<{ readonly [DESIGN_FILE_SNAPSHOT_KEY]: DesignFileSnapshot }> {
	checkRequest(request);
	const payload: DesignFilePayload =
		request.candidate === undefined ? { inputs } : { inputs, candidate: request.candidate };
	const serialized = JSON.stringify(payload);
	const bytes = new TextEncoder().encode(serialized);

	const head: Omit<DesignFileSnapshot, "payload" | "bundle"> = {
		version: DESIGN_FILE_SNAPSHOT_VERSION,
		mode: request.mode,
		project_id: inputs.project_id,
		...(request.environment_id === undefined ? {} : { environment_id: request.environment_id }),
		...(request.all === undefined ? {} : { all: request.all }),
	};
	if (bytes.byteLength <= DESIGN_FILE_INLINE_MAX_BYTES) {
		const inline: unknown = JSON.parse(serialized);
		return { [DESIGN_FILE_SNAPSHOT_KEY]: { ...head, payload: inline } };
	}
	const bundle = await putDesignFileBundle(bytes, store);
	return { [DESIGN_FILE_SNAPSHOT_KEY]: { ...head, bundle } };
}

/**
 * The config_snapshot of a DESIGN_FILE job for `projectId`, read as `actor`. Null when the project is
 * not one the actor may view. The caller signs and enqueues it as it does any other snapshot.
 */
export async function buildDesignFileSnapshot(
	actor: Actor,
	projectId: string,
	request: DesignFileRequest,
	store?: StorageBackend,
): Promise<{ readonly [DESIGN_FILE_SNAPSHOT_KEY]: DesignFileSnapshot } | null> {
	checkRequest(request);
	const inputs = await readDesignFileInputs(actor, projectId);
	if (!inputs) return null;
	return packDesignFileSnapshot(request, inputs, store);
}
