// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Integration: binding a GitHub App installation to an org (lib/git/github-app/binding.ts) and the
// token door's database half (lib/git/github-app/repo-token.ts), against real Postgres.
//
// GIT-G1's acceptance criterion "binding a second org to one installation is refused" is decided by
// the database — the unique index across orgs, under row security that hides the other org's row —
// so it is asserted here, through the same app-role path the callback writes on. The unit half is
// tests/lib/git/github-app/install-callback.test.ts.

import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { afterAll, expect, it } from "vitest";
import { getServiceDb } from "@/lib/db";
import { gitInstallationRepos, gitInstallations } from "@/lib/db/schema";
import type { GitHubInstallation, GitHubInstallationRepository } from "@/lib/git/github-app/app-client";
import { bindInstallation } from "@/lib/git/github-app/binding";
import { readActiveInstallationRepos } from "@/lib/git/github-app/connector-state";
import { mintTokenForBoundRepo } from "@/lib/git/github-app/repo-token";
import { alethiaUserForGitHubUser } from "@/lib/git/github-app/user-link";
import { stampRepositoryPushed } from "@/lib/git/rescan/store";
import { APP_ROLE_DISTINCT, describeIfDb } from "./db";

// Community tenancy: orgId === userId (personal org).
const ORG_A = randomUUID();
const ORG_B = randomUUID();
const bound: string[] = [];

/** A fresh installation id, unique per run. */
function newInstallationId(): string {
	return `${Date.now()}${Math.floor(Math.random() * 1e6)}`;
}

/** An installation as GitHub would describe it. */
function installation(installationId: string, suspended = false): GitHubInstallation {
	return {
		installationId,
		account: { id: "7", login: "acme", type: "organization" },
		repositorySelection: "selected",
		permissions: { contents: "write", metadata: "read" },
		suspended,
	};
}

/** A repository the installation lists. */
function repo(id: string): GitHubInstallationRepository {
	return { repositoryId: id, fullName: `acme/r${id}`, defaultBranch: "main", private: true };
}

/** The installation's repositories, by provider id. */
async function reposOf(gitInstallationId: string) {
	const rows = await getServiceDb()
		.select()
		.from(gitInstallationRepos)
		.where(eq(gitInstallationRepos.git_installation_id, gitInstallationId));
	return new Map(rows.map((r) => [r.provider_repo_id, r]));
}

/** A fetch that must not be reached: the database refuses first. */
async function unreachable(): Promise<Response> {
	throw new Error("GitHub must not be asked");
}

describeIfDb("binding a GitHub App installation to one org (GIT-G1)", () => {
	afterAll(async () => {
		if (bound.length > 0) await getServiceDb().delete(gitInstallations).where(inArray(gitInstallations.id, bound));
	});

	it.skipIf(!APP_ROLE_DISTINCT)("binds, refreshes, and keeps the repository list in step", async () => {
		const id = newInstallationId();
		const first = await bindInstallation({
			actor: { userId: ORG_A, orgId: ORG_A },
			registrationId: null,
			installation: installation(id),
			repositories: [repo("1"), repo("2")],
		});
		expect(first).toMatchObject({ ok: true, created: true });
		if (!first.ok) return;
		bound.push(first.gitInstallationId);

		const [row] = await getServiceDb().select().from(gitInstallations).where(eq(gitInstallations.id, first.gitInstallationId));
		expect(row?.org_id).toBe(ORG_A);
		expect(row?.installed_by).toBe(ORG_A);
		expect(row?.status).toBe("active");
		let repos = await reposOf(first.gitInstallationId);
		expect([...repos.keys()].sort()).toEqual(["1", "2"]);
		expect(repos.get("1")?.org_id).toBe(ORG_A);

		// Re-running the callback for this org updates in place: repo 2 is gone, 3 is new.
		const second = await bindInstallation({
			actor: { userId: ORG_A, orgId: ORG_A },
			registrationId: null,
			installation: installation(id, true),
			repositories: [repo("1"), repo("3")],
		});
		expect(second).toEqual({ ok: true, gitInstallationId: first.gitInstallationId, created: false });
		repos = await reposOf(first.gitInstallationId);
		expect(repos.get("1")?.removed_at).toBeNull();
		expect(repos.get("2")?.removed_at).not.toBeNull();
		expect(repos.get("3")?.removed_at).toBeNull();
		const [after] = await getServiceDb().select().from(gitInstallations).where(eq(gitInstallations.id, first.gitInstallationId));
		expect(after?.status).toBe("suspended");

		// A repository that comes back is revived, not duplicated.
		await bindInstallation({
			actor: { userId: ORG_A, orgId: ORG_A },
			registrationId: null,
			installation: installation(id),
			repositories: [repo("2")],
		});
		repos = await reposOf(first.gitInstallationId);
		expect(repos.size).toBe(3);
		expect(repos.get("2")?.removed_at).toBeNull();
		expect(repos.get("1")?.removed_at).not.toBeNull();
	});

	it.skipIf(!APP_ROLE_DISTINCT)("refuses binding an installation to a second org, and leaves the first binding alone", async () => {
		const id = newInstallationId();
		const first = await bindInstallation({
			actor: { userId: ORG_A, orgId: ORG_A },
			registrationId: null,
			installation: installation(id),
			repositories: [repo("10")],
		});
		expect(first.ok).toBe(true);
		if (!first.ok) return;
		bound.push(first.gitInstallationId);

		const second = await bindInstallation({
			actor: { userId: ORG_B, orgId: ORG_B },
			registrationId: null,
			installation: installation(id),
			repositories: [repo("11")],
		});
		expect(second).toEqual({ ok: false, reason: "bound_to_another_org" });

		const rows = await getServiceDb().select().from(gitInstallations).where(eq(gitInstallations.installation_id, id));
		expect(rows).toHaveLength(1);
		expect(rows[0]?.org_id).toBe(ORG_A);
		expect([...(await reposOf(first.gitInstallationId)).keys()]).toEqual(["10"]);
	});

	it.skipIf(!APP_ROLE_DISTINCT)("mints nothing for another org, a removed repository or an inactive installation", async () => {
		const id = newInstallationId();
		const res = await bindInstallation({
			actor: { userId: ORG_A, orgId: ORG_A },
			registrationId: null,
			installation: installation(id),
			repositories: [repo("20"), repo("21")],
		});
		if (!res.ok) throw new Error("bind failed");
		bound.push(res.gitInstallationId);
		await bindInstallation({
			actor: { userId: ORG_A, orgId: ORG_A },
			registrationId: null,
			installation: installation(id),
			repositories: [repo("20")],
		});
		const ref = (repositoryId: string) => ({ installationId: id, repositoryId, owner: "acme", name: `r${repositoryId}` });

		expect(await mintTokenForBoundRepo({ orgId: ORG_B, repo: ref("20"), contents: "read" }, unreachable)).toMatchObject({
			ok: false,
			reason: "not_found",
		});
		expect(await mintTokenForBoundRepo({ orgId: ORG_A, repo: ref("21"), contents: "read" }, unreachable)).toMatchObject({
			ok: false,
			reason: "not_found",
		});
		expect(await mintTokenForBoundRepo({ orgId: ORG_A, repo: ref("99"), contents: "read" }, unreachable)).toMatchObject({
			ok: false,
			reason: "not_found",
		});

		await getServiceDb().update(gitInstallations).set({ status: "suspended" }).where(eq(gitInstallations.id, res.gitInstallationId));
		expect(await mintTokenForBoundRepo({ orgId: ORG_A, repo: ref("20"), contents: "read" }, unreachable)).toMatchObject({
			ok: false,
			reason: "permission_denied",
		});
	});

	it.skipIf(!APP_ROLE_DISTINCT)("lists the most recently pushed first, and a push stamp is never moved back", async () => {
		const id = newInstallationId();
		const org = randomUUID();
		const at = (day: number) => new Date(Date.UTC(2026, 11, day));
		const listed = (pushed: Date) => [
			{ ...repo("31"), pushedAt: pushed },
			{ ...repo("32"), pushedAt: at(10) },
			repo("33"),
		];
		const bind = (pushed: Date) =>
			bindInstallation({ actor: { userId: org, orgId: org }, registrationId: null, installation: installation(id), repositories: listed(pushed) });
		const first = await bind(at(5));
		if (!first.ok) throw new Error("expected a binding");
		bound.push(first.gitInstallationId);
		const names = async () => (await readActiveInstallationRepos({ userId: org, orgId: org })).map((r) => r.full_name);
		expect(await names()).toEqual(["acme/r32", "acme/r31", "acme/r33"]);

		// A push stamps r31 past r32; a later listing that still says the older time does not undo it.
		const r31 = (await reposOf(first.gitInstallationId)).get("31");
		if (!r31) throw new Error("expected r31");
		await stampRepositoryPushed(r31.id, at(20));
		await bind(at(5));
		expect(await names()).toEqual(["acme/r31", "acme/r32", "acme/r33"]);
		expect((await reposOf(first.gitInstallationId)).get("31")?.pushed_at?.toISOString()).toBe(at(20).toISOString());
	});

	it("maps an unlinked or malformed GitHub user id to nobody", async () => {
		expect(await alethiaUserForGitHubUser(String(Date.now()))).toBeNull();
		expect(await alethiaUserForGitHubUser("not-an-id")).toBeNull();
	});
});
