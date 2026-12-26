// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The tenancy fixtures of the router's `connectors.*` procedures. One file per router namespace, so a
// lane adding a read edits only its own feature's file (#8859); ../registry.ts composes them, and
// rpc-tenancy.shared.ts runs every fixture through both entry points in both editions.

import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { hashPairingCode } from "@/lib/connectors/pairing-server";
import { connectorPairings, gitInstallationRepos, gitInstallations, profiles } from "@/lib/db/schema";
import { type Org, type TenancyFeature, boardListsIdentity, field, hasElement, identityOf } from "../kit";

/** #8719's markers, written by `seed` below: each org's installation repository, by its row id. */
const repoOf: Record<Org, string> = { x: "", y: "" };

/** Connector auto-pairing's markers, written by `seed` below: a pairing the CALLER U minted in each org. */
const pairingOf: Record<Org, string> = { x: "", y: "" };

/** Whether `seed` had to create U's profile row (connector_pairings.user_id references profiles). */
let createdCallerProfile = false;

/** The rows of a keyset page output, or undefined. */
function rowsOf(out: unknown): unknown {
	return typeof out === "object" && out !== null && "rows" in out ? Reflect.get(out, "rows") : undefined;
}

/** The `connectors.*` procedures' fixtures. */
export const feature: TenancyFeature = {
	namespace: "connectors",
	fixtures: {
		// #6124: the connectors board lists the cloud accounts homed in the address's org — the ones it
		// shares, and the caller's own personal ones created there (never one homed in another org).
		// Each org's seeded identity is the marker.
		"connectors.board": {
			kind: "org-scoped",
			input: {},
			markers: (out, s) => ({ x: boardListsIdentity(out, s.identityX), y: boardListsIdentity(out, s.identityY) }),
		},
		// The connections list (the Connectors page's table) composes its rows from the same board read,
		// so it lists exactly the cloud accounts the board does: each org's seeded identity, as its
		// `cloud:<identity>` row, is the marker.
		"connectors.connections": {
			kind: "org-scoped",
			input: {},
			markers: (out, s) => ({
				x: hasElement(rowsOf(out), "id", `cloud:${s.identityX}`),
				y: hasElement(rowsOf(out), "id", `cloud:${s.identityY}`),
			}),
		},
		// #8719: the repositories the addressed org's active GitHub App installation can see. Each org
		// has one installation with one repository; that repository's row is the marker.
		// The create screen's region picker for one cloud account: by the identity's id, which the answer
		// names; another org's identity is refused before any row is read.
		"connectors.regionAvailability": {
			kind: "by-id",
			input: (s, org) => ({ identityId: identityOf(s, org) }),
			reveals: (out, s, org) => field(out, "identityId") === identityOf(s, org),
		},
		// Connector auto-pairing: one pairing by its id. RLS is org AND user, so at an address on Y the
		// caller reads Y's pairing (theirs, minted there) and never X's; in the community edition the
		// actor is the personal scope and reads neither. An unreadable pairing answers null.
		"connectors.pairing": {
			kind: "by-id",
			input: (_s, org) => ({ pairingId: pairingOf[org] }),
			reveals: (out, _s, org) => field(out, "pairingId") === pairingOf[org],
		},
		"connectors.githubAppRepositories": {
			kind: "org-scoped",
			input: {},
			markers: (out) => ({ x: hasElement(rowsOf(out), "id", repoOf.x), y: hasElement(rowsOf(out), "id", repoOf.y) }),
		},
	},
	// #8719's markers: an active installation of the hosted App per org, each seeing one repository.
	async seed({ db, orgs, users }) {
		const made = await db.insert(profiles).values({ id: users.u }).onConflictDoNothing().returning({ id: profiles.id });
		createdCallerProfile = made.length > 0;
		for (const org of ["x", "y"] as const) {
			const [inst] = await db
				.insert(gitInstallations)
				.values({
					installation_id: `8719${Date.now()}${Math.floor(Math.random() * 1e6)}`,
					account_id: "8719",
					account_login: `it-8719-${org}`,
					account_type: "organization",
					repository_selection: "selected",
					org_id: orgs[org],
					installed_by: users.w,
					status: "active",
				})
				.returning({ id: gitInstallations.id });
			const [repo] = await db
				.insert(gitInstallationRepos)
				.values({
					git_installation_id: inst.id,
					provider_repo_id: randomUUID(),
					full_name: `it-8719-${org}/shop`,
					default_branch: "main",
					private: true,
				})
				.returning({ id: gitInstallationRepos.id });
			repoOf[org] = repo.id;
			const [pairing] = await db
				.insert(connectorPairings)
				.values({
					org_id: orgs[org],
					user_id: users.u,
					provider: "aws",
					code_hash: hashPairingCode(randomUUID()),
					expires_at: new Date(Date.now() + 60 * 60_000),
				})
				.returning({ id: connectorPairings.id });
			pairingOf[org] = pairing.id;
		}
	},
	// Repositories cascade with their installation.
	async cleanup({ db, orgs, users }) {
		await db.delete(gitInstallations).where(inArray(gitInstallations.org_id, [orgs.x, orgs.y]));
		await db.delete(connectorPairings).where(inArray(connectorPairings.org_id, [orgs.x, orgs.y]));
		if (createdCallerProfile) await db.delete(profiles).where(eq(profiles.id, users.u));
	},
};
