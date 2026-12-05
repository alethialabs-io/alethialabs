// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Integration (#8688): what the GitHub App installation triggers in lib/db/programmables.sql NOTIFY
// for git_installations, git_installation_repos and git_install_requests, against real Postgres, and
// where the routing sends it.
//
// Same determinism as realtime-notify-connectors.test.ts: after each operation a sentinel NOTIFY is
// committed and awaited, so every notice before it is exactly what the operation emitted and a ZERO
// is a real zero. Each zero below sits next to a control that emits.
//
// What is pinned:
//   · an installation created, suspended or removed emits ONE `connectors` notice with `o` only, and
//     routes to the org key;
//   · a webhook's bookkeeping (updated_at) emits nothing;
//   · a repository sync of many rows in one statement is ONE notice naming the installation, and a
//     re-sync that changes nothing emits nothing;
//   · an install request's own read-time stamp (checked_at) emits nothing — the board stamps it on
//     every read, so a notice there would make the board re-read itself forever — while resolving it
//     emits.

import { randomUUID } from "node:crypto";
import { eq, inArray, sql } from "drizzle-orm";
import postgres from "postgres";
import { afterAll, beforeAll, expect, it } from "vitest";
import { getServiceDb } from "@/lib/db";
import { gitInstallationRepos, gitInstallations, gitInstallRequests } from "@/lib/db/schema";
import { type ChangeNotice, keysFor } from "@/lib/realtime/routing";
import { describeIfDb } from "./db";

const ORG = randomUUID();
const INSTALLER = randomUUID();

interface Notice {
	t: string;
	id: string | null;
	o: string | null;
	u: string | null;
	p: string | null;
	n?: string;
}

const db = () => getServiceDb();
let listener: ReturnType<typeof postgres>;
const heard: Notice[] = [];
const installations: string[] = [];
const requests: string[] = [];

/** Waits for the sentinel `n`, then returns (and forgets) every connectors notice before it. */
async function drainUntil(n: string): Promise<Notice[]> {
	for (let i = 0; i < 200; i++) {
		const at = heard.findIndex((x) => x.t === "_sentinel" && x.n === n);
		if (at >= 0) {
			const before = heard.splice(0, at + 1).slice(0, at);
			return before.filter((x) => x.t === "connectors");
		}
		await new Promise((r) => setTimeout(r, 25));
	}
	throw new Error(`sentinel ${n} never arrived — the LISTEN connection is not hearing alethia_change`);
}

/** Runs `op` (committed), then returns exactly the connectors notices it emitted. */
async function emitted(op: () => Promise<unknown>): Promise<Notice[]> {
	await op();
	const n = randomUUID();
	await db().execute(sql`select pg_notify('alethia_change', ${JSON.stringify({ t: "_sentinel", n })})`);
	return drainUntil(n);
}

/** The routing keys of a heard notice. */
function routed(n: Notice): string[] {
	const notice: ChangeNotice = { kind: "change", t: "connectors", id: n.id, o: n.o, u: n.u, p: n.p };
	return keysFor(notice).map((r) => r.key);
}

/** Inserts an active installation bound to ORG; returns its row id. */
async function insertInstallation(): Promise<string> {
	const [row] = await db()
		.insert(gitInstallations)
		.values({
			installation_id: `it-8688-${randomUUID()}`,
			account_id: "4242",
			account_login: "acme",
			account_type: "organization",
			repository_selection: "selected",
			org_id: ORG,
			installed_by: INSTALLER,
			status: "active",
		})
		.returning({ id: gitInstallations.id });
	installations.push(row.id);
	return row.id;
}

/** The repository rows of a sync of `count` repositories under `installation`. */
function repos(installation: string, count: number) {
	return Array.from({ length: count }, (_, i) => ({
		git_installation_id: installation,
		provider_repo_id: String(1000 + i),
		full_name: `acme/repo-${i}`,
		default_branch: "main",
		private: true,
	}));
}

describeIfDb("GitHub App installation change triggers — what reaches alethia_change", () => {
	beforeAll(async () => {
		listener = postgres(process.env.ALETHIA_DATABASE_URL ?? "", { max: 1 });
		await listener.listen("alethia_change", (payload) => heard.push(JSON.parse(payload)));
	});

	afterAll(async () => {
		await listener?.end({ timeout: 1 });
		if (requests.length > 0) await db().delete(gitInstallRequests).where(inArray(gitInstallRequests.id, requests));
		if (installations.length > 0) {
			await db().delete(gitInstallations).where(inArray(gitInstallations.id, installations));
		}
	});

	it("an installation created emits the org arm only, and routes to the org", async () => {
		let id = "";
		const notices = await emitted(async () => {
			id = await insertInstallation();
		});
		expect(notices).toEqual([{ t: "connectors", id, o: ORG, u: null, p: null }]);
		expect(routed(notices[0])).toEqual([`o:${ORG}`]);
	});

	it("suspended, unsuspended and removed each emit one; a webhook's bookkeeping emits nothing", async () => {
		const id = await insertInstallation();
		await emitted(async () => {});
		const set = (fields: Partial<typeof gitInstallations.$inferInsert>) => () =>
			db().update(gitInstallations).set(fields).where(eq(gitInstallations.id, id));
		expect(await emitted(set({ updated_at: new Date() }))).toEqual([]);
		const one = [{ t: "connectors", id, o: ORG, u: null, p: null }];
		expect(await emitted(set({ status: "suspended", updated_at: new Date() }))).toEqual(one);
		expect(await emitted(set({ status: "active", updated_at: new Date() }))).toEqual(one);
		expect(await emitted(set({ repository_selection: "all" }))).toEqual(one);
		expect(await emitted(set({ status: "removed", updated_at: new Date() }))).toEqual(one);
		expect(await emitted(() => db().delete(gitInstallations).where(eq(gitInstallations.id, id)))).toEqual(one);
	});

	it("a sync of many repositories is ONE notice naming the installation; an unchanged re-sync is none", async () => {
		const installation = await insertInstallation();
		await emitted(async () => {});
		const synced = await emitted(() => db().insert(gitInstallationRepos).values(repos(installation, 25)));
		expect(synced).toEqual([{ t: "connectors", id: installation, o: ORG, u: null, p: null }]);
		expect(routed(synced[0])).toEqual([`o:${ORG}`]);

		const resync = () =>
			db()
				.insert(gitInstallationRepos)
				.values(repos(installation, 25))
				.onConflictDoUpdate({
					target: [gitInstallationRepos.git_installation_id, gitInstallationRepos.provider_repo_id],
					set: { full_name: sql`excluded.full_name`, removed_at: null, updated_at: new Date() },
				});
		expect(await emitted(resync)).toEqual([]);

		// The control: the account deselected some repositories.
		expect(
			await emitted(() =>
				db()
					.update(gitInstallationRepos)
					.set({ removed_at: new Date(), updated_at: new Date() })
					.where(eq(gitInstallationRepos.git_installation_id, installation)),
			),
		).toEqual([{ t: "connectors", id: installation, o: ORG, u: null, p: null }]);
	});

	it("an install request: recorded and resolved emit; the board's checked_at stamp does not", async () => {
		let id = "";
		const recorded = await emitted(async () => {
			const [row] = await db()
				.insert(gitInstallRequests)
				.values({
					org_id: ORG,
					requested_by: INSTALLER,
					account_login: "acme",
					expires_at: new Date(Date.now() + 86_400_000),
				})
				.returning({ id: gitInstallRequests.id });
			id = row.id;
			requests.push(id);
		});
		expect(recorded).toEqual([{ t: "connectors", id, o: ORG, u: null, p: null }]);
		expect(
			await emitted(() =>
				db()
					.update(gitInstallRequests)
					.set({ checked_at: new Date(), updated_at: new Date() })
					.where(eq(gitInstallRequests.id, id)),
			),
		).toEqual([]);
		const now = new Date();
		expect(
			await emitted(() =>
				db()
					.update(gitInstallRequests)
					.set({ resolved_at: now, resolution: "installed", updated_at: now })
					.where(eq(gitInstallRequests.id, id)),
			),
		).toEqual([{ t: "connectors", id, o: ORG, u: null, p: null }]);
	});
});
