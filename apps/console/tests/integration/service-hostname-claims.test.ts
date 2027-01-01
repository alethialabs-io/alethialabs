// SPDX-FileCopyrightText: 2027 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Integration (#10685): a public address another environment of the same organization already serves
// is refused at save (assertServiceHostnamesUnclaimed), against real Postgres.
//   (1) a design asking for `<label>.<domain>` that another environment of the org serves is refused,
//       by name and by hostname, domain compared case-insensitively;
//   (2) the same address in ANOTHER organization is never read: the query is filtered on the project's
//       org explicitly, and this suite runs on the service connection, which row-level security does
//       not filter, so the explicit filter is the only thing that can pass it;
//   (3) a private service, a different label or a different domain claims nothing;
//   (4) an address this environment already served before the save is grandfathered.

import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getServiceDb } from "@/lib/db";
import { projectDns, projectEnvironments, projectServices, projects } from "@/lib/db/schema";
import {
	assertServiceHostnamesUnclaimed,
	ServiceHostnameClaimedError,
} from "@/lib/projects/service-exposure";
import type { ServiceExposureDesignSubject } from "@/lib/validations/service-exposure";
import { describeIfDb } from "./db";

const ORG = randomUUID();
const OTHER_ORG = randomUUID();
const USER = randomUUID();
const PROJ = randomUUID();
const PROD = randomUUID();
const STAGING = randomUUID();
const SIBLING = randomUUID();
const SIBLING_ENV = randomUUID();
const FOREIGN = randomUUID();
const FOREIGN_ENV = randomUUID();

const image = { kind: "image" as const, image: "nginx:1.27" };

/** Runs the check for `design` against the STAGING environment, in a transaction, and returns what it threw. */
async function checkStaging(design: ServiceExposureDesignSubject): Promise<unknown> {
	try {
		await getServiceDb().transaction((tx) =>
			assertServiceHostnamesUnclaimed(tx, design, { projectId: PROJ, environmentId: STAGING }),
		);
		return null;
	} catch (err) {
		return err;
	}
}

describeIfDb("assertServiceHostnamesUnclaimed — one organization's public addresses", () => {
	beforeAll(async () => {
		const db = getServiceDb();
		await db.insert(projects).values([
			{ id: PROJ, org_id: ORG, user_id: USER, project_name: `p-${PROJ}`, region: "eu-central-1", iac_version: "1.0" },
			{ id: SIBLING, org_id: ORG, user_id: USER, project_name: `p-${SIBLING}`, region: "eu-central-1", iac_version: "1.0" },
			{ id: FOREIGN, org_id: OTHER_ORG, user_id: USER, project_name: `p-${FOREIGN}`, region: "eu-central-1", iac_version: "1.0" },
		]);
		await db.insert(projectEnvironments).values([
			{ id: PROD, project_id: PROJ, user_id: USER, name: "production", is_default: true },
			{ id: STAGING, project_id: PROJ, user_id: USER, name: "staging" },
			{ id: SIBLING_ENV, project_id: SIBLING, user_id: USER, name: "production", is_default: true },
			{ id: FOREIGN_ENV, project_id: FOREIGN, user_id: USER, name: "production", is_default: true },
		]);
		await db.insert(projectDns).values([
			{ project_id: PROJ, environment_id: PROD, enabled: true, domain_name: "Acme.com" },
			{ project_id: PROJ, environment_id: STAGING, enabled: true, domain_name: "acme.com" },
			{ project_id: SIBLING, environment_id: SIBLING_ENV, enabled: true, domain_name: "acme.com" },
			{ project_id: FOREIGN, environment_id: FOREIGN_ENV, enabled: true, domain_name: "acme.com" },
		]);
		await db.insert(projectServices).values([
			// Production of the same project serves web.acme.com and shop.acme.com.
			{ project_id: PROJ, environment_id: PROD, name: "web", source: image, public: true },
			{ project_id: PROJ, environment_id: PROD, name: "storefront", source: image, public: true, hostname: "shop" },
			{ project_id: PROJ, environment_id: PROD, name: "admin", source: image, public: false },
			// Staging already serves legacy.acme.com, and so does the sibling project (a backfilled pair).
			{ project_id: PROJ, environment_id: STAGING, name: "legacy", source: image, public: true },
			{ project_id: SIBLING, environment_id: SIBLING_ENV, name: "legacy", source: image, public: true },
			{ project_id: SIBLING, environment_id: SIBLING_ENV, name: "docs", source: image, public: true },
			// Another organization serves foreign.acme.com: never this org's concern.
			{ project_id: FOREIGN, environment_id: FOREIGN_ENV, name: "foreign", source: image, public: true },
		]);
	});

	afterAll(async () => {
		const db = getServiceDb();
		for (const id of [PROJ, SIBLING, FOREIGN]) await db.delete(projects).where(eq(projects.id, id));
	});

	const dns = { enabled: true, domain_name: "ACME.com." };

	it("refuses an address another environment of the same project serves, by name and by hostname", async () => {
		const byName = await checkStaging({ dns, services: [{ name: "Web", public: true }] });
		expect(byName).toBeInstanceOf(ServiceHostnameClaimedError);
		expect(byName instanceof ServiceHostnameClaimedError && byName.address).toBe("web.acme.com");

		const byHostname = await checkStaging({ dns, services: [{ name: "shop-v2", public: true, hostname: "shop" }] });
		expect(byHostname instanceof ServiceHostnameClaimedError && byHostname.address).toBe("shop.acme.com");
	});

	it("refuses an address another project of the same organization serves", async () => {
		const err = await checkStaging({ dns, services: [{ name: "docs", public: true }] });
		expect(err instanceof ServiceHostnameClaimedError && err.address).toBe("docs.acme.com");
	});

	it("names only the caller's own address, never the environment or project that holds it", async () => {
		const err = await checkStaging({ dns, services: [{ name: "docs", public: true }] });
		const message = err instanceof Error ? err.message : "";
		expect(message).not.toContain(SIBLING);
		expect(message).not.toContain(`p-${SIBLING}`);
		expect(message).not.toContain("production");
	});

	it("never reads another organization's services", async () => {
		expect(await checkStaging({ dns, services: [{ name: "foreign", public: true }] })).toBeNull();
	});

	it("claims nothing for a private service, a free label or another domain", async () => {
		expect(await checkStaging({ dns, services: [{ name: "web", public: false }] })).toBeNull();
		expect(await checkStaging({ dns, services: [{ name: "admin", public: true }] })).toBeNull();
		expect(await checkStaging({ dns, services: [{ name: "api", public: true }] })).toBeNull();
		expect(await checkStaging({ dns: { enabled: true, domain_name: "acme.dev" }, services: [{ name: "web", public: true }] })).toBeNull();
		expect(await checkStaging({ dns: { enabled: false }, services: [{ name: "web", public: true }] })).toBeNull();
	});

	it("grandfathers an address this environment already served before the save", async () => {
		expect(await checkStaging({ dns, services: [{ name: "legacy", public: true }] })).toBeNull();
	});
});

describe("ServiceHostnameClaimedError", () => {
	it("says which service and address, and what to do", () => {
		const err = new ServiceHostnameClaimedError("web.acme.com", "web");
		expect(err.message).toMatch(/^Service "web" \(web\.acme\.com\): Another environment in this organization/);
	});
});
