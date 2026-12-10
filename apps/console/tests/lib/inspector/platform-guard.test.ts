// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only
// @vitest-environment node

// Every platform mutation refuses an inspector (#9136) — and so does every other platform route that
// is not one of the inspector's read views.
//
// THE LIST IS DERIVED, NOT WRITTEN. The test walks app/api/internal/platform/ for every route.ts,
// reads which HTTP methods each one exports, imports it, and calls every handler as the staff app
// would for an inspector: the right bearer, a forwarded identity that verifies to an email holding a
// grant, a JSON body, and route params. A route added tomorrow is in the list the moment it exists;
// one that forgets the platform gate fails here.
//
// The database is wired to THROW: a handler that reached it before refusing would fail this test
// rather than pass it, so a 403 here also means nothing was read or written first.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const INSPECTOR = "maria.ivanova@nra.example";

const state = vi.hoisted(() => ({ email: "maria.ivanova@nra.example", inspector: true }));

vi.mock("@/lib/auth/staff-access", () => ({ verifiedStaffEmail: vi.fn(async () => state.email) }));
vi.mock("@/lib/db", () => ({
	getServiceDb: () => {
		throw new Error("the database was reached before the inspector was refused");
	},
}));
vi.mock("@/lib/inspector/grants", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/inspector/grants")>()),
	hasEverHeldGrant: vi.fn(async () => state.inspector),
	grantsForEmail: vi.fn(async () => {
		throw new Error("an inspector read view's admission was reached from a non-view route");
	}),
}));

import { INSPECTOR_READ_ONLY, refuseInspector } from "@/lib/inspector/guard";

const PLATFORM = resolve(__dirname, "../../../app/api/internal/platform");
const METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"] as const;
const METHOD_NAMES = new Set<string>(METHODS);
const MUTATIONS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/** Every route.ts under `dir`. */
function routeFiles(dir: string): string[] {
	const out: string[] = [];
	for (const name of readdirSync(dir)) {
		const path = join(dir, name);
		if (statSync(path).isDirectory()) out.push(...routeFiles(path));
		else if (name === "route.ts") out.push(path);
	}
	return out;
}

/** The HTTP methods a route module's SOURCE exports, by any of the forms Next accepts. */
function exportedMethods(source: string): string[] {
	const found = new Set<string>();
	for (const m of source.matchAll(/export\s+(?:async\s+)?function\s+([A-Z]+)\b/g)) found.add(m[1] ?? "");
	for (const m of source.matchAll(/export\s+const\s+([A-Z]+)\b/g)) found.add(m[1] ?? "");
	for (const m of source.matchAll(/export\s*\{([^}]*)\}/g)) {
		for (const part of (m[1] ?? "").split(",")) {
			const name = part.split(/\s+as\s+/).pop()?.trim() ?? "";
			found.add(name);
		}
	}
	return [...found].filter((n) => METHOD_NAMES.has(n));
}

/** Whether a route is one of the inspector's read views (its own gate admits an inspector with an open grant). */
function isInspectorReadView(rel: string, method: string): boolean {
	return rel.startsWith("inspector/") && !rel.startsWith("inspector/grants/") && method === "GET";
}

/** A Next route handler, as far as this test calls one. */
type Handler = (req: Request, ctx: { params: Promise<unknown> }) => Promise<Response>;

/** Whether `v` is callable as a route handler. */
function isHandler(v: unknown): v is Handler {
	return typeof v === "function";
}

const ANY_PARAM = new Proxy({}, { get: (_t, key) => (key === "then" ? undefined : "00000000-0000-4000-8000-000000000000") });

const routes = routeFiles(PLATFORM).flatMap((file) => {
	const rel = relative(PLATFORM, file).split("\\").join("/");
	return exportedMethods(readFileSync(file, "utf8")).map((method) => ({ file, rel, method }));
});
const gated = routes.filter((r) => !isInspectorReadView(r.rel, r.method));
const mutations = gated.filter((r) => MUTATIONS.has(r.method));

const originalSecret = process.env.PLATFORM_PROVISION_SECRET;
const originalAdmins = process.env.PLATFORM_ADMIN_EMAILS;
beforeEach(() => {
	process.env.PLATFORM_PROVISION_SECRET = "s3cret";
	process.env.PLATFORM_ADMIN_EMAILS = "dana@alethialabs.io";
	state.email = INSPECTOR;
	state.inspector = true;
});
afterEach(() => {
	process.env.PLATFORM_PROVISION_SECRET = originalSecret;
	process.env.PLATFORM_ADMIN_EMAILS = originalAdmins;
});

describe("the derived route list", () => {
	it("finds the platform's mutations, including ones that never had a staff identity", () => {
		const names = mutations.map((r) => `${r.method} ${r.rel}`);
		expect(names.length).toBeGreaterThanOrEqual(18);
		for (const known of [
			"POST set-plan/route.ts",
			"POST provision-org/route.ts",
			"POST link-paddle-customer/route.ts",
			"PATCH enterprise/leads/[leadId]/route.ts",
			"POST gifts/route.ts",
			"POST privacy/cases/[reference]/[step]/route.ts",
			"POST inspector/grants/route.ts",
			"POST inspector/grants/[grantId]/revoke/route.ts",
		]) {
			expect(names).toContain(known);
		}
	});
});

describe("an inspector is refused every platform mutation", () => {
	it.each(mutations.map((r) => [`${r.method} ${r.rel}`, r] as const))("%s → 403 inspector_read_only", async (_name, route) => {
		const mod: { [key: string]: unknown } = await import(route.file);
		const handler = mod[route.method];
		if (!isHandler(handler)) throw new Error(`${route.rel} declares ${route.method} but does not export a function`);
		const req = new Request(`http://localhost/api/internal/platform/${route.rel}`, {
			method: route.method,
			headers: { authorization: "Bearer s3cret", "content-type": "application/json" },
			body: JSON.stringify({}),
		});
		const res = await handler(req, { params: Promise.resolve(ANY_PARAM) });
		expect(res.status).toBe(403);
		expect(await res.json()).toMatchObject({ error: INSPECTOR_READ_ONLY });
	});
});

describe("an inspector is refused every other platform read too", () => {
	const reads = gated.filter((r) => !MUTATIONS.has(r.method));

	it("covers the reads outside the inspector's own views", () => {
		expect(reads.length).toBeGreaterThan(0);
	});

	it.each(reads.map((r) => [`${r.method} ${r.rel}`, r] as const))("%s → 403 inspector_read_only", async (_name, route) => {
		const mod: { [key: string]: unknown } = await import(route.file);
		const handler = mod[route.method];
		if (!isHandler(handler)) throw new Error(`${route.rel} declares ${route.method} but does not export a function`);
		const req = new Request(`http://localhost/api/internal/platform/${route.rel}`, {
			method: route.method,
			headers: { authorization: "Bearer s3cret" },
		});
		const res = await handler(req, { params: Promise.resolve(ANY_PARAM) });
		expect(res.status).toBe(403);
		expect(await res.json()).toMatchObject({ error: INSPECTOR_READ_ONLY });
	});
});

describe("the confinement gate's other branches", () => {
	const req = () => new Request("http://localhost/x", { method: "POST" });

	it("admits a staff member who never held a grant", async () => {
		state.inspector = false;
		expect(await refuseInspector(req())).toBeNull();
	});

	it("admits a platform admin, even one an inspector grant was recorded for", async () => {
		state.email = "dana@alethialabs.io";
		expect(await refuseInspector(req())).toBeNull();
	});

	it("refuses with 503 when the grants cannot be read", async () => {
		const grants = await import("@/lib/inspector/grants");
		vi.mocked(grants.hasEverHeldGrant).mockRejectedValueOnce(new Error("connection refused"));
		const res = await refuseInspector(req());
		expect(res?.status).toBe(503);
	});
});
