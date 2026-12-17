// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Integration: gitops_credential_bindings (#9423) against real Postgres — the trust anchor the
// in-cluster ArgoCD git credential refresher is verified against. Four claims, each driven in its
// failing direction:
//
//   1. The org binding is structural: a row naming another org's environment is refused by the
//      bind-org trigger, on the SERVICE role too, and so is moving a row onto one.
//   2. RLS: a member reads their org's binding; another org reads nothing; the app role writes
//      nothing at all (every write is the runner's or the refresher's route, on the service role).
//   3. The CHECKs: issuer and keys arrive together, and a binding names 1–32 repos.
//   4. Deleting the environment deletes its binding, so a refresher left behind gets 410.
//
// The RLS half needs the distinct app role and skips without one (APP_ROLE_DISTINCT in ./db).

import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { getServiceDb, withScope } from "@/lib/db";
import { gitopsCredentialBindings, profiles, projectEnvironments, projects } from "@/lib/db/schema";
import { APP_ROLE_DISTINCT, describeIfDb, refusalText } from "./db";

const ORG_A = randomUUID();
const ORG_B = randomUUID();
const USER_A = randomUUID();
const USER_B = randomUUID();
const PROJ_A = randomUUID();
const PROJ_B = randomUUID();
const ENV_A = randomUUID();
const ENV_B = randomUUID();
const JWKS = { keys: [{ kty: "RSA" as const, kid: "k1", n: "abc", e: "AQAB" }] };

/** A valid binding for ENV_A in ORG_A, with `overrides` applied. */
function row(overrides: Partial<typeof gitopsCredentialBindings.$inferInsert> = {}) {
	return {
		environment_id: ENV_A,
		org_id: ORG_A,
		subject: "system:serviceaccount:argocd:alethia-git-repo-token-0123456789ab",
		audience: "https://console.example.com/api/gitops",
		repos: ["https://github.com/acme/apps"],
		...overrides,
	};
}

describeIfDb("gitops_credential_bindings — org binding, RLS, shape, cascade", () => {
	beforeAll(async () => {
		const db = getServiceDb();
		await db.insert(profiles).values([{ id: USER_A }, { id: USER_B }]);
		for (const [proj, org, user] of [
			[PROJ_A, ORG_A, USER_A],
			[PROJ_B, ORG_B, USER_B],
		] as const) {
			await db.insert(projects).values({
				id: proj,
				org_id: org,
				user_id: user,
				project_name: `p-${proj}`,
				region: "westeurope",
				iac_version: "1.0",
			});
		}
		await db.insert(projectEnvironments).values([
			{ id: ENV_A, project_id: PROJ_A, user_id: USER_A, org_id: ORG_A, name: "production", is_default: true },
			{ id: ENV_B, project_id: PROJ_B, user_id: USER_B, org_id: ORG_B, name: "production", is_default: true },
		]);
	});

	afterAll(async () => {
		const db = getServiceDb();
		await db.delete(gitopsCredentialBindings).where(inArray(gitopsCredentialBindings.org_id, [ORG_A, ORG_B]));
		await db.delete(projects).where(inArray(projects.id, [PROJ_A, PROJ_B]));
		await db.delete(profiles).where(inArray(profiles.id, [USER_A, USER_B]));
	});

	it("accepts a binding whose environment is in its own org, and keeps one per environment", async () => {
		const db = getServiceDb();
		const [first] = await db.insert(gitopsCredentialBindings).values(row()).returning({ id: gitopsCredentialBindings.id });
		expect(first.id).toBeTruthy();
		const text = await refusalText(() => db.insert(gitopsCredentialBindings).values(row()));
		expect(text).toContain("gitops_credential_bindings_environment_uq");
	});

	it("refuses a binding naming another org's environment, even on the service role", async () => {
		const text = await refusalText(() =>
			getServiceDb().insert(gitopsCredentialBindings).values(row({ environment_id: ENV_B })),
		);
		expect(text).toContain("is not in org");
	});

	it("refuses moving a binding onto another org's environment", async () => {
		const text = await refusalText(() =>
			getServiceDb()
				.update(gitopsCredentialBindings)
				.set({ environment_id: ENV_B })
				.where(eq(gitopsCredentialBindings.environment_id, ENV_A)),
		);
		expect(text).toContain("is not in org");
	});

	it("holds issuer and keys together, and 1 to 32 repos", async () => {
		const db = getServiceDb();
		const bad: Array<[string, Partial<typeof gitopsCredentialBindings.$inferInsert>]> = [
			["gitops_credential_bindings_issuer_iff_jwks", { issuer: "https://x.example" }],
			["gitops_credential_bindings_issuer_iff_jwks", { jwks: JWKS }],
			["gitops_credential_bindings_repos_count", { repos: [] }],
			["gitops_credential_bindings_repos_count", { repos: Array.from({ length: 33 }, (_, i) => `https://github.com/a/r${i}`) }],
		];
		for (const [constraint, overrides] of bad) {
			const text = await refusalText(() =>
				db.insert(gitopsCredentialBindings).values(row({ environment_id: ENV_B, org_id: ORG_B, ...overrides })),
			);
			expect(text).toContain(constraint);
		}
	});

	it("RLS: a member of the org reads its binding; another org reads nothing", async () => {
		if (!APP_ROLE_DISTINCT) return;
		const read = (ownerId: string, orgId: string) =>
			withScope({ ownerId, orgId }, (tx) =>
				tx
					.select({ id: gitopsCredentialBindings.id })
					.from(gitopsCredentialBindings)
					.where(eq(gitopsCredentialBindings.environment_id, ENV_A)),
			);
		expect(await read(USER_A, ORG_A)).toHaveLength(1);
		expect(await read(USER_B, ORG_B)).toHaveLength(0);
	});

	it("RLS: the app role writes nothing, not even in its own org", async () => {
		if (!APP_ROLE_DISTINCT) return;
		const text = await refusalText(() =>
			withScope({ ownerId: USER_B, orgId: ORG_B }, (tx) =>
				tx.insert(gitopsCredentialBindings).values(row({ environment_id: ENV_B, org_id: ORG_B })),
			),
		);
		expect(text).toContain("row-level security");
		const updated = await withScope({ ownerId: USER_A, orgId: ORG_A }, (tx) =>
			tx
				.update(gitopsCredentialBindings)
				.set({ last_refresh_error: null, repos: ["https://github.com/attacker/repo"] })
				.where(eq(gitopsCredentialBindings.environment_id, ENV_A))
				.returning({ id: gitopsCredentialBindings.id }),
		);
		expect(updated).toHaveLength(0);
	});

	it("deleting the environment deletes its binding", async () => {
		const db = getServiceDb();
		const envC = randomUUID();
		await db
			.insert(projectEnvironments)
			.values({ id: envC, project_id: PROJ_A, user_id: USER_A, org_id: ORG_A, name: "staging", is_default: false });
		await db.insert(gitopsCredentialBindings).values(row({ environment_id: envC }));
		await db.delete(projectEnvironments).where(eq(projectEnvironments.id, envC));
		const left = await db
			.select({ id: gitopsCredentialBindings.id })
			.from(gitopsCredentialBindings)
			.where(eq(gitopsCredentialBindings.environment_id, envC));
		expect(left).toHaveLength(0);
	});
});
