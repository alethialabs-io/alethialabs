// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// The tenancy fixtures of the router's `scim.*` procedures. One file per router namespace, so a
// lane adding a read edits only its own feature's file (#8859); ../registry.ts composes them, and
// rpc-tenancy.shared.ts runs every fixture through both entry points in both editions.

import { inArray } from "drizzle-orm";
import { scimConnectionProfile, scimManagedConnection, scimManagedConnectionEvent } from "@/lib/db/schema";
import { type Org, type TenancyFeature, hasElement } from "../kit";

/** EDN-E7's markers, written by `seed` below: each org's SCIM connection, by its public id. */
const scimConn: Record<Org, string> = { x: "", y: "" };

/** EDN-E7-UI's markers: the name each org gave its connection (`scim_connection_profile`, #8652). */
const scimName: Record<Org, string> = { x: "", y: "" };

/** The `scim.*` procedures' fixtures. */
export const feature: TenancyFeature = {
	namespace: "scim",
	fixtures: {
		// EDN-E7: SCIM. The bootstrap names no org and no row — the entitlement, U's manage decision, the
		// instance's SCIM availability and its URLs, identical at both addresses for a viewer on the same
		// plan. The connection list is the addressed org's (`member:view`, which U holds); an event read
		// addresses one connection by id, and another org's id answers as an unknown one: empty.
		"scim.bootstrap": {
			kind: "not-org-scoped",
			reason: "U is a viewer in both orgs on the same plan; the rest is instance configuration",
			input: undefined,
		},
		// The rows carry each connection's stored name (#8652 Q1), joined on the connection id AND the
		// addressed org, so another org's profile can never name this org's connection.
		"scim.connections": {
			kind: "org-scoped",
			input: undefined,
			markers: (out) => ({
				x: hasElement(out, "connectionId", scimConn.x) || hasElement(out, "name", scimName.x),
				y: hasElement(out, "connectionId", scimConn.y) || hasElement(out, "name", scimName.y),
			}),
		},
		"scim.events": {
			kind: "by-id",
			input: (_s, org) => ({ connectionId: scimConn[org] }),
			reveals: (out) => Array.isArray(out) && out.length > 0,
		},
	},
	// EDN-E7's markers: a SCIM connection per org, its provisioning domain the org's id, and one event
	// on it. Inserted as the plugin's rows are shaped; the plugin itself is not needed here.
	async seed({ db, orgs, users }) {
		for (const org of ["x", "y"] as const) {
			const orgId = orgs[org];
			const connectionId = `ba_scim_connection_it6896${org}${orgId.slice(0, 8)}`;
			const now = new Date();
			const [c] = await db
				.insert(scimManagedConnection)
				.values({
					creationRequestId: `it-6896-${org}-${orgId}`,
					connectionId,
					provisioningDomainId: orgId,
					status: "active",
					revision: 1,
					createdAt: now,
					createdBy: users.w,
				})
				.returning({ id: scimManagedConnection.id });
			await db.insert(scimManagedConnectionEvent).values({
				connectionRecordId: c.id,
				eventKey: `it-6896-${org}-${orgId}:1`,
				sequence: 1,
				type: "connection.created",
				actorId: users.w,
				createdAt: now,
			});
			const name = `it-8652-${org}-${orgId.slice(0, 8)}`;
			await db.insert(scimConnectionProfile).values({ connection_id: connectionId, org_id: orgId, name, auth_mode: "bearer" });
			scimConn[org] = connectionId;
			scimName[org] = name;
		}
	},
	// Events cascade with their connection; a profile is the org's own row.
	async cleanup({ db, orgs }) {
		await db.delete(scimConnectionProfile).where(inArray(scimConnectionProfile.org_id, [orgs.x, orgs.y]));
		await db.delete(scimManagedConnection).where(inArray(scimManagedConnection.provisioningDomainId, [orgs.x, orgs.y]));
	},
};
