// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// Integration (GIT-G2): the webhook delivery claim and the tenant lookups against real Postgres.
// The unit tests fake the table; this file is what shows the unique key and the conditional
// re-claim do what lib/git/webhooks/deliveries.ts says:
//   1. one delivery id is claimed once, even by two concurrent claimers;
//   2. a `processed` or `ignored` delivery is never claimed again; a `failed` one, or one stuck
//      `received` past the stale window, is;
//   3. an installation resolves only for the App that owns it, and a repository only through the
//      installation that holds it — another org's repository is not found through org A's installation.

import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { getServiceDb } from "@/lib/db";
import { gitInstallationRepos, gitInstallations, gitWebhookDeliveries } from "@/lib/db/schema";
import type { VerifiedWebhookDelivery } from "@/lib/git/provider/git-provider";
import {
	claimDelivery,
	findInstallation,
	findInstallationRepository,
	recordDeliveryOutcome,
	STALE_CLAIM_MS,
} from "@/lib/git/webhooks/deliveries";
import { describeIfDb } from "./db";

const ORG_A = randomUUID();
const ORG_B = randomUUID();
const installationIds: string[] = [];
const deliveryIds: string[] = [];

/** A verified delivery with a fresh delivery id. */
function delivery(installationId: string | null = null): VerifiedWebhookDelivery {
	const deliveryId = randomUUID();
	deliveryIds.push(deliveryId);
	return { provider: "github", deliveryId, event: "pull_request", action: "opened", installationId, payload: {} };
}

/** Seeds an active hosted-App installation bound to `org`; returns its row id and host id. */
async function seedInstallation(org: string): Promise<{ id: string; installationId: string }> {
	const installationId = `${Date.now()}${Math.floor(Math.random() * 1e6)}`;
	const [row] = await getServiceDb()
		.insert(gitInstallations)
		.values({
			installation_id: installationId,
			account_id: "1",
			account_login: "acme",
			account_type: "organization",
			repository_selection: "selected",
			org_id: org,
			installed_by: org,
			status: "active",
		})
		.returning({ id: gitInstallations.id });
	installationIds.push(row.id);
	return { id: row.id, installationId };
}

/** Seeds repository `providerRepoId` of installation `inst`. */
async function seedRepo(inst: string, providerRepoId: string): Promise<void> {
	await getServiceDb()
		.insert(gitInstallationRepos)
		.values({ git_installation_id: inst, provider_repo_id: providerRepoId, full_name: "acme/app", default_branch: "main", private: true });
}

describeIfDb("git webhook deliveries (GIT-G2)", () => {
	let a: { id: string; installationId: string };
	let b: { id: string; installationId: string };
	const repoA = `${Date.now()}1`;
	const repoB = `${Date.now()}2`;

	beforeAll(async () => {
		a = await seedInstallation(ORG_A);
		b = await seedInstallation(ORG_B);
		await seedRepo(a.id, repoA);
		await seedRepo(b.id, repoB);
	});

	afterAll(async () => {
		const db = getServiceDb();
		if (deliveryIds.length > 0) await db.delete(gitWebhookDeliveries).where(inArray(gitWebhookDeliveries.delivery_id, deliveryIds));
		if (installationIds.length > 0) await db.delete(gitInstallations).where(inArray(gitInstallations.id, installationIds));
	});

	it("claims one delivery id once, even under two concurrent claimers", async () => {
		const d = delivery();
		const results = await Promise.all([claimDelivery(d, null), claimDelivery(d, null)]);
		expect(results.filter((r) => r.claimed)).toHaveLength(1);
		const third = await claimDelivery(d, null);
		expect(third.claimed).toBe(false);
	});

	it("never re-claims a processed or ignored delivery", async () => {
		for (const outcome of ["processed", "ignored"] as const) {
			const d = delivery();
			const first = await claimDelivery(d, null);
			if (!first.claimed) throw new Error("the first claim must succeed");
			await recordDeliveryOutcome(first.id, outcome, null);
			expect(await claimDelivery(d, null)).toEqual({ claimed: false, outcome });
		}
	});

	it("re-claims a failed delivery, once", async () => {
		const d = delivery();
		const first = await claimDelivery(d, null);
		if (!first.claimed) throw new Error("the first claim must succeed");
		await recordDeliveryOutcome(first.id, "failed", null);
		const results = await Promise.all([claimDelivery(d, null), claimDelivery(d, null)]);
		expect(results.filter((r) => r.claimed)).toEqual([{ claimed: true, id: first.id }]);
	});

	it("re-claims a delivery stuck received past the stale window, and not before", async () => {
		const d = delivery();
		const t0 = new Date();
		const first = await claimDelivery(d, null, t0);
		if (!first.claimed) throw new Error("the first claim must succeed");
		expect((await claimDelivery(d, null, new Date(t0.getTime() + STALE_CLAIM_MS - 1000))).claimed).toBe(false);
		expect((await claimDelivery(d, null, new Date(t0.getTime() + STALE_CLAIM_MS + 1000))).claimed).toBe(true);
	});

	it("records the outcome with the installation and org it resolved to", async () => {
		const d = delivery(a.installationId);
		const claim = await claimDelivery(d, null);
		if (!claim.claimed) throw new Error("the claim must succeed");
		await recordDeliveryOutcome(claim.id, "processed", { gitInstallationId: a.id, orgId: ORG_A, status: "active" });
		const [row] = await getServiceDb().select().from(gitWebhookDeliveries).where(eq(gitWebhookDeliveries.id, claim.id));
		expect(row).toMatchObject({ outcome: "processed", git_installation_id: a.id, org_id: ORG_A, installation_id: a.installationId });
		expect(row.processed_at).not.toBeNull();
	});

	it("resolves an installation only for the App that owns it", async () => {
		expect(await findInstallation(null, a.installationId)).toEqual({ gitInstallationId: a.id, orgId: ORG_A, status: "active" });
		expect(await findInstallation(randomUUID(), a.installationId)).toBeNull();
		expect(await findInstallation(null, "1")).toBeNull();
	});

	it("finds a repository only through the installation that holds it", async () => {
		expect(await findInstallationRepository(a.id, repoA)).toMatchObject({ providerRepoId: repoA });
		// Org B's repository, asked for through org A's installation: not found, so nothing is dispatched.
		expect(await findInstallationRepository(a.id, repoB)).toBeNull();
		await getServiceDb()
			.update(gitInstallationRepos)
			.set({ removed_at: new Date() })
			.where(eq(gitInstallationRepos.provider_repo_id, repoA));
		expect(await findInstallationRepository(a.id, repoA)).toBeNull();
	});
});
