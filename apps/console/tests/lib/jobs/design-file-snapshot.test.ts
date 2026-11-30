// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// The DESIGN_FILE job's snapshot (#6877, maintainer ruling option (c)): the console freezes the
// design file's reads at enqueue. Pinned here:
//   - the reads are the CLI routes' own read cores, walked page by page to the end, keyed per
//     environment by id — the address packages/core/designfile reads them by;
//   - a project the actor may not view yields no snapshot, as the route answers 404;
//   - up to 256 KB the payload rides inline; above it the payload is written to the object store
//     under its own sha256 and the snapshot holds only { ref, sha256, size };
//   - a request whose fields do not fit its mode is refused before anything is read.

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Actor } from "@/lib/authz/types";
import { encodeCursor, type PageInfo, type PageOpts } from "@/lib/cli/paging";
import type { DesignFileRequest } from "@/lib/jobs/design-file-snapshot";
import type { StorageBackend } from "@/lib/storage";
import {
	DESIGN_FILE_BUNDLE_BUCKET,
	DESIGN_FILE_BUNDLE_MAX_BYTES,
	DESIGN_FILE_INLINE_MAX_BYTES,
	DesignFileBundleTooLargeError,
	designFileBundleForClaim,
	putDesignFileBundle,
	sha256Hex,
} from "@/lib/storage/design-file-bundle";

const PROJECT_ID = "11111111-1111-4111-8111-111111111111";
const ENV_PROD = "22222222-2222-4222-8222-222222222222";
const ENV_STAGING = "33333333-3333-4333-8333-333333333333";

const resolveCliProjectAuthorized = vi.fn();
vi.mock("@/lib/cli/project-access", () => ({
	resolveCliProjectAuthorized: (...args: unknown[]) => resolveCliProjectAuthorized(...args),
}));
vi.mock("@/lib/db", () => ({ getServiceDb: () => ({}) }));
vi.mock("@/lib/queries/cli-config", () => ({
	getCliConfig: () =>
		Promise.resolve({
			id: PROJECT_ID,
			project_name: "web",
			region: "eu-west-1",
			iac_version: "1.9.0",
			cloud_identity_id: "ci-1",
			cloud_provider: "aws",
			cluster_endpoint: "https://not-a-design-file-input",
		}),
}));
// The wire step is the CLI's own (`parseCliWire`, lib/cli/respond.ts); its contracts have their own
// tests. Here it passes the read through, so the fixtures below need only the fields asserted on.
vi.mock("@/lib/cli/respond", () => ({
	parseCliWire: (_schema: unknown, payload: unknown) => ({ success: true, data: payload }),
}));
vi.mock("@/lib/cli/provider-config-keys", () => ({
	providerConfigKeys: () => ({ aws: { databases: ["rds_instance_class"] } }),
}));

const listCliEnvironmentsPage = vi.fn();
const listCliAddonsPage = vi.fn();
const listCliByoChartsPage = vi.fn();
const readCliIacSource = vi.fn();
vi.mock("@/lib/cli/project-reads", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/cli/project-reads")>()),
	cliConfigurationSummaries: () => Promise.resolve([{ id: PROJECT_ID, project_name: "web" }]),
	cliCloudIdentities: () => Promise.resolve([{ id: "ci-1", provider: "aws", label: "AWS (1)" }]),
	listCliEnvironmentsPage: (...args: unknown[]) => listCliEnvironmentsPage(...args),
	listCliAddonsPage: (...args: unknown[]) => listCliAddonsPage(...args),
	listCliByoChartsPage: (...args: unknown[]) => listCliByoChartsPage(...args),
	readCliIacSource: (...args: unknown[]) => readCliIacSource(...args),
}));
const listProjectComponents = vi.fn();
vi.mock("@/lib/cli/project-components", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/cli/project-components")>()),
	listProjectComponents: (...args: unknown[]) => listProjectComponents(...args),
}));

const { buildDesignFileSnapshot, packDesignFileSnapshot, readDesignFileInputs, DesignFileRequestError } =
	await import("@/lib/jobs/design-file-snapshot");

/** An actor of org-1. */
const actor: Actor = { userId: "user-1", orgId: "org-1", credential: "session" };

/** A page with no next cursor. */
const lastPage: PageInfo = { mode: "exact", limit: 200, total: 1, next_cursor: null };

/** An in-memory object store that records what was written. */
function memoryStore(): StorageBackend & { objects: Map<string, Uint8Array> } {
	const objects = new Map<string, Uint8Array>();
	return {
		objects,
		put: (bucket, key, body) => {
			objects.set(`${bucket}/${key}`, body);
			return Promise.resolve();
		},
		get: (bucket, key) => Promise.resolve(objects.get(`${bucket}/${key}`) ?? null),
		del: (bucket, key) => {
			objects.delete(`${bucket}/${key}`);
			return Promise.resolve();
		},
	};
}

beforeEach(() => {
	vi.clearAllMocks();
	resolveCliProjectAuthorized.mockResolvedValue({ id: PROJECT_ID, project_name: "web" });
	// Two environments, served across two pages, so the walk must follow the cursor.
	const secondPage = encodeCursor(
		{ orgId: "org-1", list: "project-environments" },
		{ createdAt: "2026-11-30T00:00:00.000000Z", id: ENV_PROD },
	);
	listCliEnvironmentsPage.mockImplementation((_scope: unknown, opts: PageOpts) =>
		Promise.resolve(
			opts.after === null
				? {
						environments: [{ id: ENV_PROD, name: "prod", is_default: true }],
						page: { ...lastPage, next_cursor: secondPage },
					}
				: { environments: [{ id: ENV_STAGING, name: "staging", is_default: false }], page: lastPage },
		),
	);
	listProjectComponents.mockImplementation((scope: { environmentId: string }) =>
		Promise.resolve({
			components: [{ id: `c-${scope.environmentId}`, kind: "databases", name: "orders" }],
			page: lastPage,
		}),
	);
	listCliAddonsPage.mockImplementation((scope: { environmentName: string }) =>
		Promise.resolve({ environment: scope.environmentName, addons: [], page: lastPage }),
	);
	listCliByoChartsPage.mockImplementation((scope: { environmentName: string }) =>
		Promise.resolve({ environment: scope.environmentName, charts: [], page: lastPage }),
	);
	readCliIacSource.mockResolvedValue(null);
});

describe("readDesignFileInputs", () => {
	it("freezes every read the design file makes, per environment by id, following every cursor", async () => {
		const inputs = await readDesignFileInputs(actor, "web");
		expect(inputs).not.toBeNull();
		if (!inputs) return;

		expect(resolveCliProjectAuthorized).toHaveBeenCalledWith(actor, "web", "view");
		expect(inputs.project_id).toBe(PROJECT_ID);
		expect(inputs.environments.map((e) => e.id)).toEqual([ENV_PROD, ENV_STAGING]);
		expect(listCliEnvironmentsPage.mock.calls[1]?.[1]).toMatchObject({
			after: { id: ENV_PROD, createdAt: "2026-11-30T00:00:00.000000Z" },
		});
		expect(Object.keys(inputs.environment_reads).sort()).toEqual([ENV_PROD, ENV_STAGING].sort());
		expect(inputs.environment_reads[ENV_STAGING]?.components).toEqual([
			{ id: `c-${ENV_STAGING}`, kind: "databases", name: "orders" },
		]);
		expect(inputs.environment_reads[ENV_PROD]?.addons).toEqual({ environment: "prod", addons: [] });
		expect(inputs.environment_reads[ENV_PROD]?.iac_source).toBeNull();
		// Each per-environment read is scoped to the project AND the org, by the environment's id.
		expect(listCliAddonsPage).toHaveBeenCalledWith(
			{ orgId: "org-1", projectId: PROJECT_ID, environmentId: ENV_STAGING, environmentName: "staging" },
			expect.anything(),
		);
		// The settings half is exactly the six keys GetProjectSettings decodes; nothing else of the
		// configuration (a cluster endpoint) is frozen.
		expect(inputs.project_settings).toEqual({
			id: PROJECT_ID,
			project_name: "web",
			region: "eu-west-1",
			iac_version: "1.9.0",
			cloud_identity_id: "ci-1",
			cloud_provider: "aws",
		});
		expect(inputs.provider_config_keys).toEqual({ aws: { databases: ["rds_instance_class"] } });
		expect(inputs.cloud_identities).toEqual([{ id: "ci-1", provider: "aws", label: "AWS (1)" }]);
	});

	it("is null for a project the actor may not view, and reads nothing else", async () => {
		resolveCliProjectAuthorized.mockResolvedValue(null);
		expect(await readDesignFileInputs(actor, "web")).toBeNull();
		expect(await buildDesignFileSnapshot(actor, "web", { mode: "render" })).toBeNull();
		expect(listCliEnvironmentsPage).not.toHaveBeenCalled();
	});
});

describe("packDesignFileSnapshot", () => {
	it("carries a small payload inline and writes nothing to the store", async () => {
		const store = memoryStore();
		const inputs = await readDesignFileInputs(actor, "web");
		if (!inputs) throw new Error("no inputs");
		const { design_file } = await packDesignFileSnapshot({ mode: "render", all: true }, inputs, store);

		expect(design_file).toMatchObject({ version: 1, mode: "render", project_id: PROJECT_ID, all: true });
		expect(design_file.bundle).toBeUndefined();
		expect(design_file.payload).toEqual(JSON.parse(JSON.stringify({ inputs })));
		expect(store.objects.size).toBe(0);
	});

	it("writes a large payload to the store under its sha256 and references it", async () => {
		const store = memoryStore();
		const inputs = await readDesignFileInputs(actor, "web");
		if (!inputs) throw new Error("no inputs");
		const content = `project: web\n# ${"x".repeat(DESIGN_FILE_INLINE_MAX_BYTES)}\n`;
		const { design_file } = await packDesignFileSnapshot(
			{ mode: "plan", candidate: { content } },
			inputs,
			store,
		);

		expect(design_file.payload).toBeUndefined();
		const bundle = design_file.bundle;
		if (!bundle) throw new Error("no bundle");
		const stored = store.objects.get(`${DESIGN_FILE_BUNDLE_BUCKET}/${bundle.ref}`);
		if (!stored) throw new Error("the bundle was not written");
		expect(bundle.ref).toBe(`bundles/${bundle.sha256}.json`);
		expect(sha256Hex(stored)).toBe(bundle.sha256);
		expect(bundle.size).toBe(stored.byteLength);
		expect(JSON.parse(new TextDecoder().decode(stored))).toEqual(
			JSON.parse(JSON.stringify({ inputs, candidate: { content } })),
		);

		// The claim hands the runner exactly these bytes.
		const handed = await designFileBundleForClaim({ design_file }, store);
		expect(handed).toBe(Buffer.from(stored).toString("base64"));
	});

	it("refuses a request whose fields do not fit its mode, before reading anything", async () => {
		const refused: DesignFileRequest[] = [
			{ mode: "plan" },
			{ mode: "render", candidate: { content: "project: web\n" } },
			{ mode: "plan", all: true, candidate: { content: "project: web\n" } },
		];
		for (const request of refused) {
			await expect(buildDesignFileSnapshot(actor, "web", request)).rejects.toBeInstanceOf(
				DesignFileRequestError,
			);
		}
		expect(resolveCliProjectAuthorized).not.toHaveBeenCalled();
	});
});

describe("design file bundles", () => {
	it("refuses a bundle over the limit, naming its size", async () => {
		const store = memoryStore();
		await expect(
			putDesignFileBundle(new Uint8Array(DESIGN_FILE_BUNDLE_MAX_BYTES + 1), store),
		).rejects.toBeInstanceOf(DesignFileBundleTooLargeError);
		expect(store.objects.size).toBe(0);
	});

	it("hands the claim nothing for an inline snapshot, and fails for a bundle the store lost", async () => {
		const store = memoryStore();
		expect(await designFileBundleForClaim({ design_file: { payload: {} } }, store)).toBeNull();
		await expect(
			designFileBundleForClaim(
				{ design_file: { bundle: { ref: "bundles/gone.json", sha256: "gone" } } },
				store,
			),
		).rejects.toThrow("not in the object store");
	});
});
