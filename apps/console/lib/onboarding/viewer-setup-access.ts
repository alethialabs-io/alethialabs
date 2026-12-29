// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

// What the person LOOKING at the setup guide may do about its steps (first-run design 2026-12-29,
// setup guide Δ1). The steps themselves are org facts (lib/onboarding/first-run.ts) and stay counted
// whoever looks; this is only whether the step's button would work for this viewer, so a step their
// role cannot do says so instead of offering a button that ends in a refusal.
//
// Each answer is the question the action's own server path asks, not a copy of it:
//   · connect a cloud account — `manage_connectors` on `connector` (app/server/actions/connectors.ts)
//   · connect a repository     — the same, as app/api/git/github/install/route.ts asks it
//   · invite people            — the organization plugin's `invitation: ["create"]` on the stored
//                                membership role, from an ACTIVE member row (member-guards.ts refuses
//                                a suspended one); the plan's entitlement is the guide's `canInvite`.

import "server-only";

import { and, eq } from "drizzle-orm";
import { getPdp } from "@/lib/authz";
import { membershipMayInvite, toDisplayRole } from "@/lib/authz/org-access-control";
import { roleDisplayName } from "@/lib/authz/registry";
import type { Actor } from "@/lib/authz/types";
import type { Db } from "@/lib/db";
import { member, organization } from "@/lib/db/schema";

/** The setup guide's actions the viewer may take, and the words a refusal names them with. */
export interface ViewerSetupAccess {
	/** The org's name, as the refusal sentence says it. */
	orgName: string;
	/** The viewer's role in the org, in the console's words ("Viewer"); null with no member row. */
	role: string | null;
	may: {
		connectCloud: boolean;
		connectGit: boolean;
		invite: boolean;
	};
}

/** Reads what `actor` may do about the guide's steps in its active org. */
export async function readViewerSetupAccess(db: Db, actor: Actor): Promise<ViewerSetupAccess> {
	const [connectors, row] = await Promise.all([
		getPdp().can(actor, "manage_connectors", { type: "connector" }),
		db
			.select({ name: organization.name, role: member.role, status: member.status })
			.from(organization)
			.leftJoin(member, and(eq(member.organizationId, organization.id), eq(member.userId, actor.userId)))
			.where(eq(organization.id, actor.orgId))
			.limit(1)
			.then((rows) => rows[0] ?? null),
	]);
	const storedRole = row?.role ?? null;
	return {
		orgName: row?.name ?? "",
		role: storedRole === null ? null : roleDisplayName(toDisplayRole(storedRole)),
		may: {
			connectCloud: connectors.allowed,
			connectGit: connectors.allowed,
			invite: storedRole !== null && row?.status === "active" && membershipMayInvite(storedRole),
		},
	};
}
